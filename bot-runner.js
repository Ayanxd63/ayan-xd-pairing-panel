'use strict';

/**
 * AYAN XD MINI BOT — Bot runner (companion to the pairing panel).
 *
 * The panel only PAIRS numbers — it creates `sessions/<phone>/` and an
 * 8-digit code. This runner makes "link number → bot connected" real:
 * it runs on the SAME host as the panel, watches the panel's pairing
 * registry, and hands every paired session to the real bot.
 *
 * How it works
 * ─────────────
 * 1. The panel pairs a number: `sessions/<phone>/` gets Baileys auth
 *    files and `data/pairings.json` marks the number `paired`.
 *    The panel ends its own pairing socket 3s after the connection
 *    opens, so the session is free to be taken over.
 * 2. This runner (every 10s) sees the `paired` entry, waits a short
 *    grace period (15s, so the panel socket is definitely gone), then
 *    creates an entry in the bot's registry (`data/sessions.json`,
 *    status `connected`). Sessions and data live in the SAME directory
 *    the panel uses, so nothing is copied anywhere.
 * 3. The bot runs as this runner's child process with
 *    `AYAN_XD_ROOT` pointed at the panel directory, so its sessions
 *    dir IS the panel's `sessions/` dir. Its own 60s heartbeat picks
 *    the new `connected` entry up and starts the socket — the bot
 *    comes online on that number and answers commands.
 * 4. The bot writes `data/bot-status.json` (live socket state) and
 *    this runner writes `data/bot-runner.json` (supervision state);
 *    the panel's `GET /api/bot-status` reads both and the page shows
 *    "🤖 Bot connected" for real.
 *
 * The bot's existing behaviour is untouched: Telegram pairing, its own
 * `.pair` flow, plugins and commands all work exactly as before —
 * panel-paired sessions are simply an additional session source.
 * The bot is supervised: if it crashes or exits, the runner restarts
 * it with backoff (5s → 60s). If the bot exits fast 3 times in a row
 * (e.g. another bot process already holds the lock), the runner backs
 * off for 5 minutes before trying again.
 *
 * Env vars:
 *   PANEL_DIR                 — panel directory (default: this file's dir)
 *   BOT_DIR                   — bot project dir (default: ../AYAN_XD_MINI_BOT
 *                               next to the panel dir)
 *   BOT_RUNNER_INTERVAL_MS    — watch interval (default 10000)
 *   BOT_GRACE_MS              — wait after the panel marks a number paired
 *                               before handing it to the bot (default 15000)
 *   LOG_LEVEL                 — `info` (default) or `silent`
 *
 * Run it next to the panel, e.g.:
 *   BOT_DIR=/path/to/AYAN_XD_MINI_BOT node bot-runner.js
 * or with npm:  npm run start:bot
 *
 * No tokens, passwords or .env files are read here. The bot child loads
 * its own .env (Telegram token etc.) from its own directory, if present.
 * The bot works fine without Telegram — panel-paired numbers do not need it.
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const PANEL_DIR = path.resolve(process.env.PANEL_DIR || __dirname);
const BOT_DIR = path.resolve(process.env.BOT_DIR || path.join(PANEL_DIR, '..', 'AYAN_XD_MINI_BOT'));
const INTERVAL_MS = parseInt(process.env.BOT_RUNNER_INTERVAL_MS || '10000', 10) || 10000;
const GRACE_MS = parseInt(process.env.BOT_GRACE_MS || '15000', 10) || 15000;
const QUIET = (process.env.LOG_LEVEL || 'info') === 'silent';

const DATA_DIR = path.join(PANEL_DIR, 'data');
const SESSIONS_DIR = path.join(PANEL_DIR, 'sessions');
const PANEL_REGISTRY = path.join(DATA_DIR, 'pairings.json');
const BOT_REGISTRY = path.join(DATA_DIR, 'sessions.json');
const RUNNER_STATUS = path.join(DATA_DIR, 'bot-runner.json');
const BOT_ENTRY = path.join(BOT_DIR, 'index.js');

const STARTED_AT = new Date().toISOString();
let restarts = 0;
let child = null;
let childPid = null;
let restartTimer = null;
let fastExits = 0;
let lastStartAt = 0;
let botMissingLoggedAt = 0;

function log(msg) {
    if (!QUIET) console.log(`[RUNNER ${new Date().toISOString().slice(11, 19)}] ${msg}`);
}

// ── Tiny atomic JSON helpers (same pattern as the bot's store.js) ──────
function readJSON(file, fallback) {
    try {
        if (!fs.existsSync(file)) return fallback;
        const raw = fs.readFileSync(file, 'utf8');
        if (!raw.trim()) return fallback;
        return JSON.parse(raw);
    } catch (_) {
        return fallback;
    }
}

function writeJSON(file, obj) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp-' + process.pid + '-' + Date.now();
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
    fs.renameSync(tmp, file);
}

function validPhone(raw) {
    const digits = String(raw || '').replace(/[^0-9]/g, '');
    if (digits.length < 7 || digits.length > 15) return null;
    if (digits.startsWith('0')) return null;
    return digits;
}

// Is this session really paired? (creds.json written by Baileys with
// registered=true once the user enters the code on their phone.)
function isRegistered(phone) {
    try {
        const creds = readJSON(path.join(SESSIONS_DIR, phone, 'creds.json'), null);
        return !!(creds && creds.registered === true);
    } catch (_) {
        return false;
    }
}

// ── Bridge: panel-paired sessions -> bot registry ──────────────────────
// Only ever READS the panel registry and WRITES the bot registry.
// The panel's own /api/pair already resets a stale 'paired' entry when
// the auth files are gone, so this runner never touches pairings.json.
function bridge() {
    const panelReg = readJSON(PANEL_REGISTRY, {});
    const botReg = readJSON(BOT_REGISTRY, {});
    let changed = false;

    for (const rawPhone of Object.keys(panelReg)) {
        const phone = validPhone(rawPhone);
        if (!phone) continue;
        const entry = panelReg[rawPhone] || {};
        const botEntry = botReg[phone];

        if (entry.status === 'paired' && isRegistered(phone)) {
            // Grace period: the panel ends its socket 3s after 'open'.
            // Wait a little longer so the two sockets can never fight.
            const pairedAt = entry.pairedAt ? Date.parse(entry.pairedAt) : 0;
            if (pairedAt && Date.now() - pairedAt < GRACE_MS) continue;
            if (!botEntry || botEntry.status !== 'connected') {
                botReg[phone] = {
                    telegramChatId: (botEntry && botEntry.telegramChatId != null)
                        ? String(botEntry.telegramChatId) : null,
                    ownerName: (botEntry && botEntry.ownerName) || '',
                    createdAt: (botEntry && botEntry.createdAt) || new Date().toISOString(),
                    status: 'connected',
                    channelInviteSent: !!(botEntry && botEntry.channelInviteSent),
                    bannerUrl: (botEntry && botEntry.bannerUrl) || ''
                };
                changed = true;
                log(`+${phone} paired on the panel — handed to the bot.`);
            }
        } else if (botEntry && botEntry.status === 'connected' && !isRegistered(phone)) {
            // Auth files are gone (logged out / wiped) — the bot must not
            // keep trying to restore a dead session.
            delete botReg[phone];
            changed = true;
            log(`+${phone} auth gone — removed from the bot.`);
        }
    }

    if (changed) writeJSON(BOT_REGISTRY, botReg);
}

// ── Bot child process (supervised) ──────────────────────────────────────
function spawnBot() {
    if (child || restartTimer) return;
    if (!fs.existsSync(BOT_ENTRY)) {
        // Bot code not deployed on this host yet — keep bridging anyway
        // (entries will be ready when it arrives) and retry later.
        const now = Date.now();
        if (now - botMissingLoggedAt > 60000) {
            botMissingLoggedAt = now;
            log(`Bot code not found at ${BOT_ENTRY} — place the bot project there (or set BOT_DIR) and I will start it.`);
        }
        restartTimer = setTimeout(() => { restartTimer = null; spawnBot(); }, 60000);
        return;
    }
    lastStartAt = Date.now();
    const env = Object.assign({}, process.env, { AYAN_XD_ROOT: PANEL_DIR });
    log(`Starting bot (PID pending) from ${BOT_DIR} ...`);
    child = spawn(process.execPath, [BOT_ENTRY], { cwd: BOT_DIR, env, stdio: ['ignore', 'pipe', 'pipe'] });
    childPid = child.pid;
    child.stdout.on('data', (d) => { if (!QUIET) process.stdout.write('[BOT] ' + d); });
    child.stderr.on('data', (d) => { if (!QUIET) process.stderr.write('[BOT:err] ' + d); });
    child.on('error', (e) => {
        log('Bot spawn error: ' + (e && e.message));
        child = null;
        childPid = null;
        scheduleRestart();
    });
    child.on('exit', (code, signal) => {
        log(`Bot exited (code ${code}, signal ${signal || '-'}) — restarting...`);
        const fast = Date.now() - lastStartAt < 5000;
        fastExits = fast ? fastExits + 1 : 0;
        child = null;
        childPid = null;
        restarts++;
        scheduleRestart();
    });
}

function scheduleRestart() {
    if (restartTimer) return;
    // Three fast exits in a row (e.g. another bot already holds the lock)
    // means retrying every few seconds is pointless — back off 5 minutes.
    let delay;
    if (fastExits >= 3) {
        delay = 5 * 60 * 1000;
        fastExits = 0;
        log('Bot keeps exiting fast — backing off 5 minutes before the next try.');
    } else {
        delay = Math.min(5000 * Math.pow(2, Math.min(restarts, 4)), 60000);
    }
    restartTimer = setTimeout(() => { restartTimer = null; spawnBot(); }, delay);
}

// ── Runner heartbeat (read by the panel's GET /api/bot-status) ──────────
function writeRunnerStatus() {
    try {
        writeJSON(RUNNER_STATUS, {
            up: true,
            pid: process.pid,
            botPid: childPid,
            botAlive: !!child,
            restarts,
            startedAt: STARTED_AT,
            updatedAt: new Date().toISOString()
        });
    } catch (_) { /* best-effort — never crash the runner */ }
}

function tick() {
    try {
        bridge();
    } catch (e) {
        log('Bridge error: ' + (e && e.message));
    }
    writeRunnerStatus();
}

function shutdown(signal) {
    log(`${signal} — shutting down...`);
    if (tickTimer) clearInterval(tickTimer);
    if (restartTimer) clearTimeout(restartTimer);
    try { writeJSON(RUNNER_STATUS, { up: false, pid: process.pid, botPid: null, botAlive: false, restarts, startedAt: STARTED_AT, updatedAt: new Date().toISOString() }); } catch (_) {}
    if (child) {
        try { child.kill('SIGTERM'); } catch (_) {}
        setTimeout(() => process.exit(0), 3000).unref();
        return;
    }
    process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('uncaughtException', (e) => log('Uncaught exception (runner keeps running): ' + (e && e.message)));
process.on('unhandledRejection', (e) => log('Unhandled rejection (ignored): ' + (e && e.message)));

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(SESSIONS_DIR, { recursive: true });
log(`AYAN XD bot runner started — panel: ${PANEL_DIR}, bot: ${BOT_DIR}`);
spawnBot();
tick();
const tickTimer = setInterval(tick, INTERVAL_MS);
