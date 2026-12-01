const TRIAGE_PLAYBOOK = {
  "1101": {
    name: "Worker Threw Exception",
    likely_causes: [
      "Unhandled Promise rejection or TypeError on an undefined env binding",
      "Calling response.json() on a non-JSON upstream error page"
    ],
    first_command: "npx wrangler tail --status error --format=pretty",
    fix: "Wrap upstream fetch/JSON parsing in try/catch, validate bindings in wrangler.jsonc / wrangler.toml, and return structured 5xx JSON with CF-Ray."
  },
  "1102": {
    name: "Worker Exceeded Resource Limits (CPU / Memory)",
    likely_causes: [
      "Buffering large payloads in isolate memory via await response.text() or arrayBuffer()",
      "Catastrophic regex backtracking or unbounded synchronous loops"
    ],
    first_command: "npx wrangler tail --status error",
    fix: "Stream bodies with response.body / TransformStream and offload heavy async work to Cloudflare Queues or Workflows."
  },
  "522": {
    name: "Connection Timed Out (Edge to Origin)",
    likely_causes: [
      "Origin firewall or security group dropping Cloudflare IP ranges",
      "Overloaded origin TCP backlog or keep-alive exhaustion"
    ],
    first_command: "curl -svo /dev/null --resolve example.com:443:<ORIGIN_IP> https://example.com",
    fix: "Allowlist Cloudflare IPv4/IPv6 ranges at the origin firewall and check TCP SYN/ACK drops with mtr."
  },
  "524": {
    name: "A Timeout Occurred (Origin > 100s Default Read Limit)",
    likely_causes: [
      "Long-running database query or synchronous backend process exceeding the 100s default read timeout",
      "Origin accepted the TCP connection but stalled before returning HTTP response headers"
    ],
    first_command: "curl -svo /dev/null -w \"ttfb=%{time_starttransfer}s\\n\" --resolve example.com:443:<ORIGIN_IP> https://example.com",
    fix: "Decouple long-running jobs into async polling, Queues, or Durable Objects rather than blocking the HTTP request."
  },
  "525": {
    name: "SSL Handshake Failed",
    likely_causes: [
      "Origin not listening on port 443 or missing TLS configuration under Full / Full (Strict) mode",
      "SNI mismatch or incompatible TLS protocol/cipher suite on origin"
    ],
    first_command: "openssl s_client -connect <ORIGIN_IP>:443 -servername example.com </dev/null",
    fix: "Install a Cloudflare Origin CA certificate on port 443 and verify SNI plus TLS 1.2/1.3 support."
  },
  "526": {
    name: "Invalid SSL Certificate",
    likely_causes: [
      "Expired, self-signed, or untrusted origin certificate under Full (Strict) mode",
      "Certificate SAN/CN does not match the requested hostname"
    ],
    first_command: "openssl s_client -connect <ORIGIN_IP>:443 -servername example.com </dev/null",
    fix: "Replace with a valid public CA or Cloudflare Origin CA certificate covering the exact hostname."
  }
};

function jsonResponse(data, status = 200, extraHeaders = {}, method = "GET") {
  const headers = {
    "content-type": "application/json; charset=utf-8",
    "x-powered-by": "cloudflare-workers-edge-triage",
    ...extraHeaders
  };
  return new Response(method === "HEAD" ? null : JSON.stringify(data, null, 2), {
    status,
    headers
  });
}

function methodNotAllowed(allowed, ray, method = "GET") {
  return jsonResponse(
    { error: "METHOD_NOT_ALLOWED", allowed_methods: allowed, cf_ray: ray },
    405,
    { allow: allowed.join(", "), "x-cf-ray": ray, "cache-control": "no-store" },
    method
  );
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const cf = request.cf || {};
    const ray = request.headers.get("cf-ray") || "local-dev";
    const method = request.method.toUpperCase();

    // 1. Live Edge & TLS Diagnostics (Home Route)
    // Date.now() is omitted for pure-CPU timing because Workers freeze wall-clock
    // time between I/O events (Spectre mitigation).
    if (path === "/") {
      if (method !== "GET" && method !== "HEAD") {
        return methodNotAllowed(["GET", "HEAD"], ray, method);
      }
      return jsonResponse(
        {
          service: "Cloudflare Developer Platform Edge Triage Worker",
          author: "Pevenash",
          timestamp_utc: new Date().toISOString(),
          edge_telemetry: {
            cf_ray: ray,
            colo_pop: cf.colo ?? "unknown",
            country: cf.country ?? "unknown",
            city: cf.city ?? "unknown",
            asn: cf.asn ?? "unknown",
            http_protocol: cf.httpProtocol ?? "unknown",
            tls_version: cf.tlsVersion ?? "unknown",
            tls_cipher: cf.tlsCipher ?? "unknown"
          },
          available_endpoints: [
            "GET|HEAD /health (Edge response header verification)",
            "GET|HEAD /sim/1101?confirm=true (Controlled Error 1101 reproduction for wrangler tail)",
            "GET|HEAD /sim/handled-502 (Resilient upstream error/timeout wrapper with CF-Ray)",
            "OPTIONS|GET|HEAD|POST|PUT /sim/cors (CORS preflight diagnostic check for R2/Workers APIs)",
            "GET /ai-triage?error=525 (Hardened Workers AI triage; deterministic fallback without binding)"
          ]
        },
        200,
        { "x-cf-ray": ray, "cache-control": "no-store" },
        method
      );
    }

    // 2. Response Header Verification Route
    if (path === "/health") {
      if (method !== "GET" && method !== "HEAD") {
        return methodNotAllowed(["GET", "HEAD"], ray, method);
      }
      return jsonResponse(
        { status: "ok", colo: cf.colo ?? "unknown", cf_ray: ray },
        200,
        { "cache-control": "public, max-age=60", "x-cf-ray": ray },
        method
      );
    }

    // 3. Controlled Error 1101 Repro (guarded so crawlers/previewers don't trip a 500)
    if (path === "/sim/1101") {
      if (method !== "GET" && method !== "HEAD") {
        return methodNotAllowed(["GET", "HEAD"], ray, method);
      }
      if (url.searchParams.get("confirm") === "true") {
        throw new Error(`Simulated unhandled Worker exception for wrangler tail repro (CF-Ray: ${ray})`);
      }
      return jsonResponse(
        {
          note: "Append ?confirm=true to intentionally trigger an uncaught Cloudflare Error 1101 exception.",
          cf_ray: ray
        },
        200,
        { "x-cf-ray": ray, "cache-control": "no-store" },
        method
      );
    }

    // 4. Resilient Upstream Error Handling (Preventing Error 1101s in Production)
    if (path === "/sim/handled-502") {
      if (method !== "GET" && method !== "HEAD") {
        return methodNotAllowed(["GET", "HEAD"], ray, method);
      }

      const start = Date.now();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 1500);

      try {
        // RFC 2606 guaranteed non-existent domain to test deterministic upstream failure
        const res = await fetch("https://example.invalid/origin-check", {
          signal: controller.signal
        });
        const elapsedMs = Date.now() - start;

        // Cancel unused upstream response streams to avoid stalling connection reuse
        if (res.body && !res.body.locked) {
          const cancelPromise = res.body.cancel().catch(() => {});
          if (ctx && typeof ctx.waitUntil === "function") {
            ctx.waitUntil(cancelPromise);
          }
        }

        if (!res.ok) {
          return jsonResponse(
            {
              error: "UPSTREAM_HTTP_ERROR",
              message: "Caught non-2xx upstream response gracefully instead of throwing Error 1101.",
              upstream_status: res.status,
              elapsed_ms: elapsedMs,
              cf_ray: ray,
              colo: cf.colo ?? "unknown"
            },
            502,
            {
              "x-cf-ray": ray,
              "cache-control": "no-store",
              "server-timing": `upstream-check;dur=${elapsedMs}`
            },
            method
          );
        }

        return jsonResponse(
          { upstream_status: res.status, elapsed_ms: elapsedMs, cf_ray: ray },
          200,
          {
            "x-cf-ray": ray,
            "cache-control": "no-store",
            "server-timing": `upstream-check;dur=${elapsedMs}`
          },
          method
        );
      } catch (err) {
        const elapsedMs = Date.now() - start;
        return jsonResponse(
          {
            error: "UPSTREAM_UNREACHABLE",
            message: "Caught upstream network/timeout failure gracefully instead of throwing Error 1101.",
            detail: err && err.name ? err.name : "FetchError",
            elapsed_ms: elapsedMs,
            cf_ray: ray,
            colo: cf.colo ?? "unknown"
          },
          502,
          {
            "x-cf-ray": ray,
            "cache-control": "no-store",
            "server-timing": `upstream-check;dur=${elapsedMs}`
          },
          method
        );
      } finally {
        clearTimeout(timer);
      }
    }

    // 5. CORS Preflight Diagnostic Route (Common R2 / Workers API Ticket)
    if (path === "/sim/cors") {
      const allowed = ["GET", "HEAD", "POST", "PUT", "OPTIONS"];
      if (!allowed.includes(method)) {
        return methodNotAllowed(allowed, ray, method);
      }

      const corsHeaders = {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET, HEAD, POST, PUT, OPTIONS",
        "access-control-allow-headers": "Content-Type, Authorization",
        "access-control-max-age": "86400",
        "cache-control": "no-store",
        "x-cf-ray": ray
      };
      if (method === "OPTIONS") {
        return new Response(null, { status: 204, headers: corsHeaders });
      }
      return jsonResponse({ cors_check: "passed", method, cf_ray: ray }, 200, corsHeaders, method);
    }

    // 6. Hardened Workers AI Error Triage Route (GET-only to protect free-tier Neurons)
    if (path === "/ai-triage") {
      if (method !== "GET") {
        return methodNotAllowed(["GET"], ray, method);
      }

      const code = (url.searchParams.get("error") || "1101").trim();

      // Strict numeric allowlist blocks prompt injection into Workers AI
      if (!/^\d{3,4}$/.test(code)) {
        return jsonResponse(
          {
            error: "INVALID_ERROR_CODE",
            message: "Query parameter 'error' must be a 3- or 4-digit numeric Cloudflare error code (e.g., 1101, 522, 525).",
            cf_ray: ray
          },
          400,
          { "x-cf-ray": ray, "cache-control": "no-store" }
        );
      }

      const baseline = TRIAGE_PLAYBOOK[code] || null;

      if (env && env.AI) {
        const start = Date.now();
        try {
          const aiResult = await env.AI.run("@cf/meta/llama-3.3-70b-instruct-fp8-fast", {
            max_tokens: 220,
            messages: [
              {
                role: "system",
                content: "You are a Cloudflare Developer Platform Technical Support Engineer. Reply in 3 concise bullet points: Root Cause, CLI Verification Command, and Fix. If the code is not a recognized HTTP or Cloudflare error code, state that it is unrecognized instead of guessing."
              },
              { role: "user", content: `Triage Cloudflare error code ${code}.` }
            ]
          });
          const elapsedMs = Date.now() - start;
          return jsonResponse(
            {
              mode: "workers_ai_live",
              error_code: code,
              elapsed_ms: elapsedMs,
              cf_ray: ray,
              ai_triage: aiResult?.response ?? aiResult,
              playbook_reference: baseline
            },
            200,
            {
              "x-cf-ray": ray,
              "cache-control": "no-store",
              "server-timing": `workers-ai;dur=${elapsedMs}`
            }
          );
        } catch (err) {
          const elapsedMs = Date.now() - start;
          return jsonResponse(
            {
              mode: "fallback_after_ai_error",
              error_code: code,
              elapsed_ms: elapsedMs,
              cf_ray: ray,
              detail: err && err.message ? err.message : String(err),
              playbook_reference: baseline
            },
            200,
            { "x-cf-ray": ray, "cache-control": "no-store" }
          );
        }
      }

      return jsonResponse(
        {
          mode: "deterministic_playbook",
          tip: "Bind Workers AI as variable 'AI' in Dashboard -> Settings -> Bindings to enable live edge LLM triage.",
          error_code: code,
          cf_ray: ray,
          playbook_reference: baseline || "Supported deterministic codes: 1101, 1102, 522, 524, 525, 526"
        },
        200,
        { "x-cf-ray": ray, "cache-control": "no-store" }
      );
    }

    return jsonResponse(
      { error: "Not Found", path, cf_ray: ray },
      404,
      { "x-cf-ray": ray, "cache-control": "no-store" },
      method
    );
  }
};
