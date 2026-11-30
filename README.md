# AYAN XD — Pairing Panel

Stylish pairing panel for the **AYAN XD MINI BOT**. Pick a server, enter a
WhatsApp number with country code, get an 8-digit pairing code — the same
flow as JawadTech's pairing site, in AYAN XD dark navy + gold.

Same Baileys version as the bot (`@whiskeysockets/baileys ^6.7.9`) and the
same auth pattern: sessions live in `sessions/<phone>/`, codes are never
logged, and once the user enters the code and the connection opens, this
panel ends its socket so the real bot can take over the session.

## Run locally

```bash
cd pairing-panel
npm install
npm start
# open http://localhost:3000
```

## Env vars

| Var | Default | What it does |
|---|---|---|
| `PORT` | `3000` | Listen port |
| `SESSION_DIR` | `./sessions` | Where Baileys auth folders live (persist this!) |
| `SERVERS_JSON` | — | JSON array overriding the server picker, e.g. `[{"id":"server1","name":"Server 1","url":"https://panel1.example.com"}]`. Empty `url` = same origin. |
| `LOG_LEVEL` | `info` | pino log level |
| `HTTPS_PROXY` / `HTTP_PROXY` | — | Honoured for WhatsApp connections (same as the bot) |

No tokens, passwords or `.env` files are used anywhere in this panel.
`sessions/` and `data/` are gitignored — never commit them (they hold
WhatsApp credentials).

## API

- `GET /api/health` → `{ ok: true, service, version, uptimeSec, activePairings, pairedCount }`
- `GET /api/servers` → `{ ok: true, servers: [{ id, name, url }] }`
- `POST /api/pair` `{ "number": "923001234567" }` → `{ ok: true, number, code }`
  (8-digit code; `400` bad number, `409` pairing already running,
  `429` more than 3 attempts/hour, `502` WhatsApp unreachable)
- `GET /api/status/:number` → `{ ok: true, number, status, pairedAt }`
  (`none` / `waiting` / `paired` / `failed` / `expired`)

## Deploy — First host (Node stack)

1. Push this folder to a GitHub repo (or the panel folder of your bot repo).
2. On the first host: create a **Node** stack from the repo.
3. Start command: `npm start` (runs `node server.js`).
4. Port: The host gives the stack its own HTTPS address — set `PORT` to the
   port the host assigns, or leave `3000` if it forwards to it (check the
   stack's port settings).
5. **Persistence warning:** the free plan is a cloud dev environment,
   not a VPS. Confirm `sessions/` survives restarts/redeploys on your stack;
   if it does not, paired sessions will be lost and numbers must pair again.
   Also note the 500 CPU-seconds/day free limit — an idle bot uses little,
   but heavy pairing traffic can eat it.
6. Point the other deployment at this one: edit `public/config.js` on the
   second host's copy (or set `SERVERS_JSON`) so its picker lists both backends.

## Deploy — Second host (real VPS)

1. Order the free VPS plan, wait for the account verification/review, install
   Debian/Ubuntu from the panel, SSH in.
2. Install Node.js 18+ (NodeSource or `nvm`), git, and PM2:
   `npm install -g pm2`
3. Clone the repo, `cd pairing-panel && npm install`.
4. Run with PM2 so it restarts and survives reboots:
   `PORT=3000 pm2 start server.js --name ayan-pairing && pm2 save && pm2 startup`
   (or use a systemd unit instead of PM2).
5. Open the port in the firewall (`ufw allow 3000/tcp`) and, if you want
   HTTPS, put Caddy/Nginx in front.
6. **Networking warning:** The free VPS plan is **IPv6-only** (no free IPv4).
   The panel's web page works over IPv6, but Baileys must reach WhatsApp —
   outbound IPv4 needs NAT64/DNS64 setup, which is unproven for WhatsApp.
   Test pairing end-to-end before telling users it works. Also renew the
   contract manually every month or the server is deleted.
7. Point the other deployment at this one via `public/config.js` /
   `SERVERS_JSON` as above.

## How the two deployments connect

Each deployment serves the same frontend. The server picker lists both
backends (URLs from `public/config.js` or `SERVERS_JSON`); picking one
sends `/api/*` calls to that backend (CORS is open on `/api`). Default is
same-origin, so a single deployment works standalone with no edits.

## Limits (honest)

- A pairing code only appears if this server can actually reach WhatsApp
  (websocket). No network to WhatsApp = clean JSON error, no code.
- After the code is entered and the connection opens, this panel ends its
  socket. The **real bot** must then load `sessions/<phone>/` to run —
  this panel pairs numbers, it does not run the bot's commands.
- Sessions are files on disk. If the host wipes them (reboot/redeploy on
  some free tiers), the number must pair again.
- WhatsApp may rate-limit or reject pairing from datacenter IPs. If a
  code never arrives, that is WhatsApp/hosting behaviour, not a panel bug.
