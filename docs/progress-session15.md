# Session 15 — 2026-12-22 — curl:97 was AUTH, not the game; first plausible-residential exit

## 1. The failure (user's 22:46 / 22:47 logs, both 3.4.4 and 3.4.6)

- `test --proxy 0` on the NEW provider: `utls/socks5 failed: TLS dial failed:
  curl:97` at +147/150ms on both versions, every respawn.
- curl **97 = CURLE_PROXY** — "the proxy answered with an error". That is a
  PRE-TLS failure: the SOCKS5 stage itself. Identical on 3.4.4 and 3.4.6
  because the transport layer is identical — nothing about the game was
  involved yet.
- Root cause: the proxies.txt entry was `74.81.81.81:10000` — the
  credential-less export format. The gateway requires user:pass (or an
  IP-whitelist entry in the dashboard, which was not on). The first paste of
  the credential was intentionally garbled by the user; the real one is
  `socks5://<user>:<pass>@74.81.81.81:10000` (kept in proxies.txt, masked
  here).
- Of the provider's export formats, these parse natively (parseProxy):
  `protocol://login:password@hostname:port` (recommended, pins socks5),
  `login:password@hostname:port`, `hostname:port:login:password` (protocol
  "auto" → socks5→http fallback). `hostname:port@login:password` is rejected
  by the parser (returns null, line skipped — safe). Bare `hostname:port`
  only works with dashboard IP-whitelist auth ON.

## 2. Provider shape: gateway, one PORT per exit

74.81.81.81 is a single gateway (Softoria LLC, AS401645 — hosting, as gateway
hosts always are). Each PORT exits a unique IP. Consequences:

- proxies.txt must carry ONE LINE PER PORT (all same host, different ports).
- The old `node tools/ip-quality.js` judged the ENTRY host — for gateways that
  verdict is meaningless (it would print "Softoria hosting" and say nothing
  about the exits).

## 3. ip-quality.js v2: `--through` mode

- `node tools/ip-quality.js --through` — dials THROUGH every proxies.txt
  entry (or entries passed as args, any parseProxy format) using the system
  curl (`--proxy socks5h://… --proxy-user …`; auto protocol retries as http),
  asks ip-api what the EXIT looks like, prints the same verdict table.
  Rate-limit-aware (1.6s spacing, cap 20; tool is now dependency-free —
  inlined parseProxy, no lib/ requires).
- `softoria` added to the hosting regex so the gateway itself is labeled
  correctly in direct mode.

## 4. THE RESULT (the reason this session matters)

```
socks5://<user>:<pass>@74.81.81.81:10000 → exit 14.233.223.24
  VN  Hanoi   VNPT   AS45899 VNPT Corp   → no hosting keyword — plausible
  residential/mobile (the only class that spawned a bot so far)
```

**First proxy of the entire project that exits a consumer carrier** (VNPT is
Vietnam's national telecom). Every previous exit was hosting/CDN/proxy-host
class and all were ghosted post-7c; the only IP that ever spawned a bot was
the home residential IP — same class as this exit.

## 5. Error-table mapping

`97: 'proxy rejected the request (missing/bad user:pass? wrong protocol?
upstream refused?)'` added to CURL_ERR in both lib/tls-transport.js and
lib/tls-pipe.js — future curl:97 logs self-explain instead of a bare code.

## 6. Next experiments (priority order)

1. `node server.js test --proxy 0` (local machine, browser on the same server)
   — the first REAL game run behind a plausible-residential exit. Expected:
   leaderboard + world past +8s if the IP-class theory is right.
2. Sample the whole port range BEFORE burning game runs:
   one line per port in proxies.txt, then `node tools/ip-quality.js --through`
   — exits may differ per port (country/carrier); keep the ports whose exits
   are consumer-carrier class, and note each port's exit geo.
3. Geo-matched identity for VN exits (tz Asia/Bangkok +07:00) — the
   session-14 follow-up, now actually relevant since the IP class is finally
   clean. Untested until #1 passes.
4. If any port still throws curl:97 WITH credentials: try the same line with
   `http://` instead of `socks5://` (some gateways are HTTP-only per port).

## 7. TWIST: curl:97 persists WITH valid creds — it is the DESTINATION PORT

The user's 23:13 runs (proxyfix build, credentialed lines, ports 10000 and
10001) still died curl:97 — yet our sandbox tunnel with the same credential
worked. Reproduced and discriminated from the sandbox through
`socks5h://…74.81.81.81:10000`:

| Destination | Verdict |
|---|---|
| ip-api.com:80 | GRANTED (full response — the VNPT exit) |
| portquiz.net:80 / :443 / :8080 | GRANTED |
| gota.io:443 | GRANTED (SOCKS5 request granted) |
| **213-245-254-51-ip.gota.io:1503** | **closed by proxy, curl:97** |
| **portquiz.net:1503** (benign host!) | **closed by proxy, curl:97** |
| portquiz.net:22 | closed by proxy, curl:97 |

⇒ The gateway filters by DESTINATION PORT: web ports only (80/443/8080 ok,
22 and 15xx killed). Not WebSocket (SOCKS is protocol-blind — raw TCP), not
the game IP, not the domain, not our client, not the creds, not the user's
machine. And every gota game server ever captured lives on ports 1501-1508
(277×1503, 175×1504, 65×1502, 45×1506, 19×1501, 7×1505, 2×1508 — no 443
endpoint exists). **This plan cannot reach gota at all, from any exit.**

Fix options, in order:
1. Ask the provider for a plan/gateway with non-web destination ports
   (SOCKS5 "all ports"); some restrict shared plans to web ports only.
2. Otherwise: different provider. The exit class requirement stands
   (VNPT-style consumer carrier, verified via `--through`).
3. A relay hop (bot → proxy → relay:443 → gota:1503) does NOT work — gota
   would see the relay's IP, not the residential exit.

New tool mode (the check that would have caught this in seconds):
`node tools/ip-quality.js --game 213-245-254-51-ip.gota.io:1503` — dials
through every entry (args or proxies.txt) and prints GRANTED / BLOCKED /
no-answer per entry. Verified live: BLOCKED on :1503, GRANTED on :443.
