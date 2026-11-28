# AI log

Record of agent mistakes caught before they shipped, and the fix that stops them recurring.
Newest first. One entry per incident.

Types: hallucination (invented API/fact) · wrong assumption (environment, requirements) ·
outdated knowledge (versions, deprecated APIs) · bug in generated code · scope creep · guardrail block

Caught by: me · test · CI · spec-reviewer · hook · code review

---

## 2026-11-28: Linux launcher documented as working end to end without testing sign-in or the call
- **Type:** wrong assumption
- **Task:** Add a Linux launcher (`scripts/run.sh`, `npm run local:linux` / `online:linux`) for PR 1.
- **Agent claimed / did:** Documented that local mode signs in on `http://localhost:8001` (with `Secure` cookies allowed on localhost). It checked online mode only with `curl` on `/` and `/api/me` through the tunnel, then opened the PR.
- **Reality:**
  - The native `oauthStart` in the Linux `http` package rejects every `http://` redirect URI. A probe server got 302 for `https://…` and an error for `http://localhost:8001/…`, `http://127.0.0.1:8001/…` and `http://localhost/…`. So local mode can't sign in.
  - Through the tunnel, the `/signal` WebSocket never connected. cloudflared forwards `Sec-Websocket-Key`, and the Linux `http.so` only accepts `Sec-WebSocket-Key` (raw handshake: 101 versus a dropped connection). The call stayed in "joining", the Present button stayed hidden, and the page ended with "Disconnected…".
  - Separately, Cloudflare closes idle WebSockets: the socket closed at 126 s with no traffic, and was still open at 170 s with a ping every 30 s.
- **Caught by:** me, in the first manual browser test of PR 1/PR 2, before merge.
- **Fix:** `scripts/ws-header-proxy.js` sits between cloudflared and the app in online mode. The docs now say local mode can't sign in yet. The client keepalive is in its own PR.
- **Systemic change:** Before documenting or reporting a flow as working, exercise it through the same transport users take: the first OAuth redirect (expect a 302 to the provider) and a `/signal` WebSocket handshake through the tunnel (expect 101 and `self`), not just plain HTTP on `/`. Any step not run this way is listed as unverified in the PR.
- **Lesson:** "The page loads through the tunnel" says nothing about OAuth or WebSockets; test each protocol the feature uses, on the path users take.
