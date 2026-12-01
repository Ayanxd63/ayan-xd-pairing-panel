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
| `LOCAL_SERVER_ID` | `server1` | This deployment's id in the picker |
| `LOCAL_SERVER_NAME` | `Server 1` | This deployment's label in the picker |
| `UPSTREAMS_JSON` | — | JSON array of the OTHER deployments, e.g. `[{"id":"server2","name":"Server 2","url":"https://second.example.com"},{"id":"server3","name":"Server 3","url":"https://third.example.com"}]`. **Server-side only** — these URLs are never sent to the browser. |
| `LOG_LEVEL` | `info` | pino log level |
| `HTTPS_PROXY` / `HTTP_PROXY` | — | Honoured for WhatsApp connections (same as the bot) |

No tokens, passwords or `.env` files are used anywhere in this panel.
`sessions/` and `data/` are gitignored — never commit them (they hold
WhatsApp credentials).

## API

All calls are same-origin from the browser — the page never talks to any
other backend directly.

- `GET /api/health` → `{ ok: true, service, version, server, uptimeSec, activePairings, pairedCount }`
  (add `?server=<id>` to check another deployment's health through this one)
- `GET /api/servers` → `{ ok: true, servers: [{ id, name, local }] }` —
  generic labels only, **no URLs**
- `POST /api/pair` `{ "number": "923001234567", "server": "server1" }` →
  `{ ok: true, number, code }` (8-digit code; `400` bad number or unknown
  server, `409` pairing already running, `429` more than 3 attempts/hour,
  `502` WhatsApp unreachable or the chosen deployment is down)
- `GET /api/status/:number?server=<id>` → `{ ok: true, number, status, pairedAt }`
  (`none` / `waiting` / `paired` / `failed` / `expired`)

## Deploy

1. Push this folder to a GitHub repo (or the panel folder of your bot repo).
2. On the host: create a **Node** stack/app from the repo.
3. Start command: `npm start` (runs `node server.js`).
4. Port: the host gives the app its own HTTPS address — set `PORT` to the
   port the host assigns, or leave `3000` if it forwards to it (check the
   app's port settings).
5. **Persistence warning:** some free tiers wipe files on reboot/redeploy.
   Confirm `sessions/` survives restarts/redeploys on your app; if it does
   not, paired sessions will be lost and numbers must pair again. Also
   check the free tier's CPU-seconds/day limit — an idle panel uses little,
   but heavy pairing traffic can eat it.

## Linking three deployments

Each deployment serves the same frontend. Give each one its own id and
point it at the other two with `UPSTREAMS_JSON` — the picker then offers
all three as generic Server 1 / Server 2 / Server 3, and pair/status
calls to the other two are proxied server-side. The browser never sees
any backend URL.

| Deployment | `LOCAL_SERVER_ID` / `LOCAL_SERVER_NAME` | `UPSTREAMS_JSON` |
|---|---|---|
| First | `server1` / `Server 1` | server2 + server3 URLs |
| Second | `server2` / `Server 2` | server1 + server3 URLs |
| Third | `server3` / `Server 3` | server1 + server2 URLs |

Example for the first deployment (replace the example URLs with the real
addresses of the other two deployments):

```bash
LOCAL_SERVER_ID=server1
LOCAL_SERVER_NAME="Server 1"
UPSTREAMS_JSON='[{"id":"server2","name":"Server 2","url":"https://second.example.com"},{"id":"server3","name":"Server 3","url":"https://third.example.com"}]'
```

With no `UPSTREAMS_JSON` set, a deployment works standalone exactly as
before (picker shows its own two generic entries). Rate limiting
(3 attempts/hour per number) is applied on this deployment **before**
proxying, so one number cannot burn attempts on every deployment at once.
If an upstream deployment is down, the API returns a clean `502`
("…is down right now — try another server") and the page marks that
server's dot red.

## How the deployments connect

Each deployment serves the same frontend. The server picker lists the
backends by generic id (from `GET /api/servers`); picking one sends
`/api/pair` and `/api/status` to this deployment, which handles the local
server directly and proxies the others to their backends. Default is
same-origin, so a single deployment works standalone with no edits.

## Limits (honest)

- A pairing code only appears if the chosen deployment can actually reach
  WhatsApp (websocket). No network to WhatsApp = clean JSON error, no code.
- After the code is entered and the connection opens, this panel ends its
  socket. The **real bot** must then load `sessions/<phone>/` to run —
  this panel pairs numbers, it does not run the bot's commands.
- Sessions are files on disk. If the host wipes them (reboot/redeploy on
  some free tiers), the number must pair again.
- WhatsApp may rate-limit or reject pairing from datacenter IPs. If a
  code never arrives, that is WhatsApp/hosting behaviour, not a panel bug.
- A number paired on one deployment lives in that deployment's
  `sessions/` — the bot must run on the same deployment, or the session
  files must be copied over.
