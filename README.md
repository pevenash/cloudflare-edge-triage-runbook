# Cloudflare Developer Platform — Edge & Workers Triage Runbook

**Author:** Pevenash (B.CS Cybersecurity | AI Data Operations & Enterprise IT Support)  
**Live Diagnostic Worker:** `[https://edge-triage-worker.tpevenash.workers.dev](https://edge-triage-worker.tpevenash.workers.dev)`  
**Scope:** Rapid fault isolation across Cloudflare Edge, Workers / Workers AI, DNS, TLS, and Origin connectivity.

---

## 1. 60-Second First-Response Isolation (Edge vs. Worker vs. Origin)

Before modifying configuration, isolate which hop is failing using four CLI checks:

| Layer | Diagnostic Command | What to Inspect |
| :--- | :--- | :--- |
| **HTTP / Edge** | `curl -svo /dev/null [https://example.com/path](https://example.com/path)` | Confirm `server: cloudflare`, `cf-ray` (PoP code), `cf-cache-status` (on proxied custom zones), HTTP/2 or HTTP/3 negotiation, and status code. |
| **DNS / Proxy** | `dig +trace example.com` & `dig A example.com @1.1.1.1` | Verify authoritative Cloudflare nameservers, proxied (orange-cloud) vs. DNS-only (gray-cloud) records, and CNAME flattening. |
| **TLS / Origin** | `openssl s_client -connect <ORIGIN_IP>:443 -servername example.com </dev/null` | Validate origin cert chain, SAN/SNI match, expiration, `Verify return code`, and TLS 1.2/1.3 compatibility under `Full (Strict)`. |
| **Workers Runtime** | `npx wrangler tail --format=pretty` | Capture live unhandled exceptions, `console.error` traces, subrequest failures, and `outcome` (`ok`, `exception`, `exceededCpu`, `exceededMemory`). |

**Direct Origin Bypass Check** *(proves whether an error originates at Cloudflare or the customer's origin)*:

```bash
curl -svo /dev/null --resolve example.com:443:<ORIGIN_IP> https://example.com
```

---

## 2. High-Frequency Developer Platform Failure Playbook

| Symptom / Error | Primary Root Causes | Verification Command / Signal | Resolution Pattern |
| :--- | :--- | :--- | :--- |
| **Error 1101** *(Worker Threw Exception)* | Unhandled promise rejection; missing/undefined `env` binding (KV/D1/R2/AI); calling `.json()` on an HTML error page. | `npx wrangler tail --status error` (inspect stack trace + `outcome: "exception"`). | Wrap upstream fetches in `try/catch` with `AbortController` timeout; check `res.ok` before `.json()`; cancel unused bodies; return structured `502` JSON with `CF-Ray` (demo: `/sim/handled-502`). |
| **Error 1102** *(CPU / Memory Limit Exceeded)* | Buffering multi-MB payloads in isolate memory; heavy synchronous regex/JSON parsing; unbounded loops. | Workers Analytics CPU spikes + `outcome: "exceededCpu"` or `"exceededMemory"`. | Stream bodies via `response.body` / `TransformStream`; offload async batch workloads to **Cloudflare Queues** or **Workflows**. |
| **Error 522 / 524** *(Origin Connect Timeout / >100s Default Read Timeout)* | Origin firewall dropping Cloudflare IP ranges; TCP keep-alive exhaustion (`522`); slow DB query exceeding the 100s default read limit (`524`). | Direct `curl --resolve` test + `mtr -rwzbc 10 <ORIGIN_IP>` for path packet loss. | Allowlist Cloudflare IPv4/IPv6 ranges; tune origin keep-alive; move long tasks to async polling, **Queues**, or **Durable Objects**. |
| **Error 525 / 526** *(SSL Handshake Failed / Invalid Cert)* | Origin not serving TLS on port 443 or SNI mismatch (`525`); expired, self-signed, or mismatched origin cert under `Full (Strict)` (`526`). | `openssl s_client -connect <ORIGIN_IP>:443 -servername example.com </dev/null` handshake failure or `Verify return code != 0`. | Deploy a **Cloudflare Origin CA** (or valid public CA) cert on port 443 covering the exact hostname and confirm TLS 1.2/1.3 + SNI. |
| **R2 / KV / D1 Edge Pitfalls** | R2 browser `PUT` uploads failing CORS preflight; expecting strong read-after-write consistency on KV (~60s global propagation); D1 single-writer contention. | `curl -i -X OPTIONS <url> -H "Origin: [https://app.example.com](https://app.example.com)" -H "Access-Control-Request-Method: PUT"` | Configure explicit R2 bucket CORS rules (`Access-Control-Allow-*`); use **Durable Objects** for strong consistency; use `db.batch()` and indexes on D1. |

---

## 3. Escalation Handoff Packet (Support → Engineering)

When a platform bug is confirmed reproducible outside customer misconfiguration, escalate with a 5-field packet:

1. **Trace Identifiers:** Exact `CF-Ray`, PoP (`colo`), UTC timestamp, Account ID, and Worker script name/version.
2. **Minimal Reproduction:** Single self-contained `curl` command (tokens redacted) or minimal Worker snippet that reproduces the failure.
3. **Runtime Evidence:** Raw `wrangler tail` JSON output or HAR excerpt showing the exact failure boundary.
4. **Expected vs. Actual:** Clear delta between documented Developer Platform behavior and observed output.
5. **Impact & Workaround:** Affected routes/regions, error rate, and any temporary mitigation in place.

---

## 4. Quick Verification Against the Live Demo Worker

```bash
# 1. Inspect live edge telemetry (PoP, TLS cipher, CF-Ray)
curl -s https://edge-triage-worker.tpevenash.workers.dev/

# 2. Verify graceful 502 handling vs. uncaught Error 1101
curl -i https://edge-triage-worker.tpevenash.workers.dev/sim/handled-502

# 3. Verify CORS preflight handling (matching R2/Workers API uploads)
curl -i -X OPTIONS https://edge-triage-worker.tpevenash.workers.dev/sim/cors \
  -H "Origin: https://app.example.com" \
  -H "Access-Control-Request-Method: PUT"

# 4. Query hardened Workers AI triage endpoint (GET-only, numeric error codes only)
curl -s "https://edge-triage-worker.tpevenash.workers.dev/ai-triage?error=525"
```
