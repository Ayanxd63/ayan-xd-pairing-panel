# AYAN XD — Pairing Panel

Big, fun pairing site for the **AYAN XD MINI BOT**. Pick a server, enter a
WhatsApp number with country code, get an 8-digit pairing code — and the
moment the code is entered, the bot itself connects on that number. No
separate bot setup, no Telegram needed for pairing.

Same Baileys auth pattern as the bot: sessions live in `sessions/<phone>/`,
codes are never logged, and once the user enters the code and the
connection opens, this panel ends its socket so the bot can take over
the session without two sockets fighting over the same credentials.

## What v1.2.1 adds

- **Baileys 7.0.0-rc14** (from 6.7.24) — the panel now runs the exact
  same Baileys version as the bot. WhatsApp's latest update moved the
  pairing protocol past 6.7.x: codes issued by 6.7.24 were rejected by
  WhatsApp with "Couldn't link device" on every number and every host,
  even though the code was issued and the socket stayed alive. 7.x
  identifies as a current WhatsApp client, so codes are issued by the
  current protocol. Node ≥ 20 is now required (the bot already needed
  it). The socket also retries transient query failures
  (`retryRequestDelayMs: 500`, `maxMsgRetryCount: 5`, same as the bot),
  which helps the occasional "Connection Closed" during pairing.
  There is no stable 7.x release yet — `7.0.0-rc14` is the latest
  available version, and it is the same release candidate the bot runs.
  Live pairing with a real spare number is still the unproven step.

## What v1.2.0 adds

- **Bigger landing page** — hero with live stats (servers online, numbers
  paired, bot status), live server cards for all deployments, a bot
  status section, what-the-bot-can-do, and FAQ. Still dark navy + gold,
  mobile-friendly, fully self-contained (no external CDN/fonts).
- **Bot auto-connect (`bot-runner.js`)** — a small supervisor that runs
  next to the panel on the same host. It watches the panel's pairing
  registry, hands every paired session to the real bot (which runs as
  its child process with the panel's directory as its session root),
  and the page shows "🤖 Bot connected" for real when the bot comes
  online on that number.
- **`GET /api/bot-status`** — whether the bot runner + bot are up on
  this deployment, and which numbers the bot has live/connected
  (`?server=<id>` proxies to another deployment, like health/status).
- **Rate limit is friendlier** — 10 codes/hour per number, and only
  codes that were actually issued count. A failed attempt (no code,
  connection closed) costs the user nothing, so legitimate retries are
  never blocked.

## How "link number → bot connected" works

1. User picks a server, enters a number, gets an 8-digit code.
2. User enters the code in WhatsApp (Linked devices → Link with phone
   number instead) — the panel's socket opens and the panel marks the
   number `paired`, then ends its socket 3s later (handover).
3. The bot runner (polling every 10s) sees the `paired` entry, waits a
   15s grace period so the panel socket is definitely gone, then
   creates an entry in the bot's registry (`data/sessions.json`,
   status `connected`). Nothing is copied — the bot's session dir IS
   the panel's `sessions/` dir.
4. The bot (running as the runner's child) picks the new entry up on
   its 60s heartbeat, starts the socket, and comes online on that
   number. The page polls `/api/bot-status` and flips to
   "🤖 Bot connected! Try .menu in any chat."
5. If the bot crashes, the runner restarts it with backoff. If a
   session is logged out, the bot wipes its auth and the runner drops
   it from the bot registry; the number can pair again fresh.

The bot's existing behaviour is untouched: Telegram pairing, its own
`.pair` flow, plugins and commands all work exactly as before —
panel-paired sessions are simply an additional session source.

## Run locally

```bash
cd pairing-panel
npm install
npm start            # panel on http://localhost:3000
# in a second terminal, with the bot code next to the panel folder:
npm run start:bot    # bot runner (spawns the bot, bridges paired sessions)
# open http://localhost:3000
```

The runner needs the bot project on disk (default: `../AYAN_XD_MINI_BOT`
next to the panel folder). It also needs the bot's dependencies
installed (`npm install` inside the bot folder once) and Node ≥ 20
(the panel and the bot both require it now). The bot works fine
without a Telegram token — panel-paired numbers do not need Telegram.

## Env vars

### Panel (`server.js`)

| Var | Default | What it does |
|---|---|---|
| `PORT` | `3000` | Listen port |
| `SESSION_DIR` | `./sessions` | Where Baileys auth folders live (persist this!) |
| `LOCAL_SERVER_ID` | `server1` | This deployment's id in the picker |
| `LOCAL_SERVER_NAME` | `Server 1` | This deployment's label in the picker |
| `UPSTREAMS_JSON` | — | JSON array of the OTHER deployments, e.g. `[{"id":"server2","name":"Server 2","url":"https://second.example.com"},{"id":"server3","name":"Server 3","url":"https://third.example.com"}]`. **Server-side only** — these URLs are never sent to the browser. |
| `LOG_LEVEL` | `info` | pino log level |
| `HTTPS_PROXY` / `HTTP_PROXY` | — | Honoured for WhatsApp connections (same as the bot) |

### Bot runner (`bot-runner.js`)

| Var | Default | What it does |
|---|---|---|
| `PANEL_DIR` | this file's dir | Panel directory (sessions + data live here) |
| `BOT_DIR` | `../AYAN_XD_MINI_BOT` | Bot project dir (its `index.js` + `node_modules`) |
| `BOT_RUNNER_INTERVAL_MS` | `10000` | How often the runner checks for newly paired sessions |
| `BOT_GRACE_MS` | `15000` | Wait after a number is marked paired before handing it to the bot |
| `LOG_LEVEL` | `info` | `silent` quiets the runner's own logs (bot logs still show) |

No tokens, passwords or `.env` files are used anywhere in this panel.
The bot child loads its own `.env` (Telegram token etc.) from its own
directory, if present. `sessions/` and `data/` are gitignored — never
commit them (they hold WhatsApp credentials).

## API

All calls are same-origin from the browser — the page never talks to any
other backend directly.

- `GET /api/health` → `{ ok: true, service, version, server, uptimeSec, activePairings, pairedCount }`
  (add `?server=<id>` to check another deployment's health through this one)
- `GET /api/servers` → `{ ok: true, servers: [{ id, name, local }] }` —
  generic labels only, **no URLs**
- `POST /api/pair` `{ "number": "923001234567", "server": "server1" }` →
  `{ ok: true, number, code }` (8-digit code; `400` bad number or unknown
  server, `409` pairing already running, `429` more than 10 codes/hour,
  `502` WhatsApp unreachable or the chosen deployment is down)
- `GET /api/status/:number?server=<id>` → `{ ok: true, number, status, pairedAt }`
  (`none` / `waiting` / `paired` / `failed` / `expired`)
- `GET /api/bot-status?server=<id>` → `{ ok: true, bot, runnerUp, botPid, sessions, pairedCount, updatedAt }`
  (`bot`: `online` / `starting` / `offline`; `sessions`: phone →
  `{ status: 'online' | 'connecting' | 'offline' }`)

## Deploy

1. Push this folder to a GitHub repo (or the panel folder of your bot repo).
2. On the host: create a **Node** stack/app from the repo.
3. Start command for the panel: `npm start` (runs `node server.js`).
4. Port: the host gives the app its own HTTPS address — set `PORT` to the
   port the host assigns, or leave `3000` if it forwards to it (check the
   app's port settings).
5. **Bot code on the same host:** put the bot project on the host next to
   the panel (same parent folder, named `AYAN_XD_MINI_BOT`, or set
   `BOT_DIR`), run `npm install` inside it once, then start the runner
   as a second process: `npm run start:bot` (runs `node bot-runner.js`).
   The runner and the panel share the panel's `sessions/` and `data/`
   folders — do not point them at different directories.
6. **Persistence warning:** some free tiers wipe files on reboot/redeploy.
   Confirm `sessions/` survives restarts/redeploys on your app; if it does
   not, paired sessions will be lost and numbers must pair again. Also
   check the free tier's CPU-seconds/day limit — an idle panel uses little,
   but a running bot adds a second always-on process.

## Linking three deployments

Each deployment serves the same frontend. Give each one its own id and
point it at the other two with `UPSTREAMS_JSON` — the picker then offers
all three as generic Server 1 / Server 2 / Server 3, and pair/status/
bot-status calls to the other two are proxied server-side. The browser
never sees any backend URL.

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
(10 codes/hour per number, only issued codes count) is applied on this
deployment **before** proxying, so one number cannot burn attempts on
every deployment at once. If an upstream deployment is down, the API
returns a clean `502` ("…is down right now — try another server") and
the page marks that server's dot red.

**Each deployment needs its own bot runner** — a number paired on one
deployment lives in that deployment's `sessions/`, so the bot must run
on the same deployment (or the session files must be copied over).
The runner is per-host: start one `bot-runner.js` next to each panel.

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
  socket and the bot runner hands the session to the bot. The bot then
  needs up to ~60s (its heartbeat) to come online — the page shows the
  real status, it does not fake it.
- **Baileys 7.0.0-rc14 on both sides now:** the panel and the bot run
  the same version, so there is no version gap left in the handover.
  7.0.0-rc14 is a **release candidate**, not a stable release, and live
  pairing with a real spare number has not been proven yet — verify
  with a real spare number first. If codes are still rejected, the
  cause is on WhatsApp's side (its pairing-code checks), not a version
  mismatch in this project.
- Sessions are files on disk. If the host wipes them (reboot/redeploy on
  some free tiers), the number must pair again.
- WhatsApp may rate-limit or reject pairing from datacenter IPs. If a
  code never arrives, that is WhatsApp/hosting behaviour, not a panel bug.
- A number paired on one deployment lives in that deployment's
  `sessions/` — the bot must run on the same deployment, or the session
  files must be copied over.
- Small hosts are small: a panel + runner + bot is three Node processes.
  On a 0.5 vCPU / 1 GB host it runs, but leave headroom — many
  simultaneous pairings or heavy bot commands (video downloads) can
  strain it. A host that pauses after idle minutes will pause the bot
  too; the bot's WhatsApp traffic may or may not count as activity.
- The free-tier CPU-seconds/day limit (if any) is shared by the panel,
  the runner and the bot together — watch it the first week.
