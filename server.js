'use strict';

/**
 * AYAN XD MINI BOT — Pairing Panel backend.
 *
 * Pick a server, enter a WhatsApp number, get an 8-digit pairing code.
 * Same Baileys version and auth pattern as the bot itself:
 *   - Baileys 7.0.0-rc14 (upgraded from 6.7.24 in v1.2.1): WhatsApp's
 *     latest update moved the pairing protocol past 6.7.x — codes issued
 *     by 6.7.24 were rejected by WhatsApp with 'Couldn't link device'
 *     on every number and every host, even though the socket stayed
 *     alive. 7.x identifies as a current WhatsApp client.
 *   - sessions live in sessions/<phone>/ (useMultiFileAuthState)
 *   - pairing code requested ~1.5s after the socket starts
 *   - pairing codes are NEVER logged and NEVER written to disk
 *   - when the user enters the code on their phone and the connection
 *     opens, this panel ends its socket so the real bot can take over
 *     the session without two sockets fighting over the same creds.
 *
 * Multi-deployment: this deployment can offer the OTHER deployments in
 * its picker as generic "Server 2", "Server 3" (etc.) and PROXY pair /
 * status / health calls to them server-side. The browser only ever talks
 * to this origin and only ever sees generic labels — upstream URLs live
 * ONLY in env vars here, never in any client-served file.
 * With no upstreams configured the panel behaves exactly as before:
 * a standalone two-entry picker served from this deployment.
 *
 * Endpoints (all same-origin from the browser's point of view):
 *   GET  /api/health               -> { ok: true, ... } (add ?server=<id> to check an upstream)
 *   GET  /api/servers              -> [{ id, name, local }] — generic labels only, NO urls
 *   POST /api/pair  {number, server?} -> { ok: true, code, number } (8-digit code)
 *   GET  /api/status/:number?server=<id> -> { ok: true, number, status, pairedAt }
 *   GET  /api/bot-status?server=<id> -> { ok, bot, runnerUp, sessions, pairedCount }
 *     Whether the bot runner + bot are up on this deployment, and which
 *     numbers the bot has live/connected. Reads data/bot-status.json
 *     (written by the bot) and data/bot-runner.json (written by the
 *     bot runner) — see bot-runner.js. Without the runner, bot is
 *     'offline' and the panel only pairs numbers.
 *
 * Env vars:
 *   PORT              — listen port (default 3000)
 *   SESSION_DIR       — where Baileys auth folders live (default ./sessions)
 *   LOCAL_SERVER_ID   — this deployment's id in the picker (default server1)
 *   LOCAL_SERVER_NAME — this deployment's label (default "Server 1")
 *   UPSTREAMS_JSON    — JSON array of the OTHER deployments, e.g.
 *                       [{"id":"server2","name":"Server 2","url":"https://..."}]
 *                       URLs here are server-side only and are NEVER
 *                       sent to the browser.
 *   LOG_LEVEL         — pino level (default info)
 *   HTTPS_PROXY / HTTP_PROXY — honoured for WhatsApp connections, same as the bot.
 *
 * No tokens, passwords or .env files are used or read anywhere here.
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const express = require('express');
const pino = require('pino');
const {
    default: makeWASocket,
    useMultiFileAuthState,
    fetchLatestBaileysVersion,
    DisconnectReason
} = require('@whiskeysockets/baileys');

const VERSION = '1.2.1';
const PORT = parseInt(process.env.PORT || '3000', 10);
const SESSION_DIR = process.env.SESSION_DIR || path.join(__dirname, 'sessions');
const DATA_DIR = path.join(__dirname, 'data');
const REGISTRY_PATH = path.join(DATA_DIR, 'pairings.json');
const PAIR_TIMEOUT_MS = 120000;   // 2 min for the code to arrive
const PAIR_MAX_PER_HOUR = 10;     // 10 codes per hour per number — new users often need several tries
const SOCKET_MAX_LIFE_MS = 5 * 60 * 1000; // socket lives max 5 min after code issued
const PAIRED_SOCKET_GRACE_MS = 3000;      // after 'open', wait 3s then end socket
const PROXY_PAIR_TIMEOUT_MS = 150000;     // proxying a pair can take as long as a local one
const PROXY_FAST_TIMEOUT_MS = 10000;      // status / health proxy calls

const LOCAL_SERVER_ID = (process.env.LOCAL_SERVER_ID || 'server1').trim() || 'server1';
const LOCAL_SERVER_NAME = (process.env.LOCAL_SERVER_NAME || 'Server 1').trim() || 'Server 1';

const log = pino({ level: process.env.LOG_LEVEL || 'info' });

// ── Proxy (same pattern as the bot: egress proxies need it) ─────────────
function getProxyAgent() {
    const proxyUrl = process.env.HTTPS_PROXY || process.env.https_proxy ||
        process.env.HTTP_PROXY || process.env.http_proxy || '';
    if (!proxyUrl) return null;
    try {
        const { HttpsProxyAgent } = require('https-proxy-agent');
        return new HttpsProxyAgent(proxyUrl);
    } catch (e) {
        log.warn('https-proxy-agent unavailable, continuing without proxy: ' + e.message);
        return null;
    }
}

// ── Upstream deployments (server-side only — NEVER sent to the browser) ─
function parseUpstreams() {
    const list = [];
    if (process.env.SERVERS_JSON) {
        // Old var: it used to put backend URLs in the client-visible picker.
        // Ignored now — upstream URLs live in UPSTREAMS_JSON only.
        log.warn('SERVERS_JSON is deprecated and ignored — use UPSTREAMS_JSON (server-side only).');
    }
    if (!process.env.UPSTREAMS_JSON) return list;
    let parsed;
    try {
        parsed = JSON.parse(process.env.UPSTREAMS_JSON);
    } catch (e) {
        log.warn('UPSTREAMS_JSON is not valid JSON, ignoring: ' + e.message);
        return list;
    }
    if (!Array.isArray(parsed)) {
        log.warn('UPSTREAMS_JSON must be a JSON array, ignoring.');
        return list;
    }
    const seen = new Set([LOCAL_SERVER_ID]);
    for (const u of parsed) {
        if (!u || typeof u.id !== 'string' || !u.id.trim()) { log.warn('UPSTREAMS_JSON entry without an id, skipping.'); continue; }
        const id = u.id.trim();
        if (seen.has(id)) { log.warn('UPSTREAMS_JSON duplicate id "' + id + '", skipping.'); continue; }
        if (typeof u.url !== 'string' || !/^https?:\/\//.test(u.url.trim())) { log.warn('UPSTREAMS_JSON entry "' + id + '" has no http(s) url, skipping.'); continue; }
        seen.add(id);
        list.push({
            id,
            name: (typeof u.name === 'string' && u.name.trim()) ? u.name.trim() : id,
            url: u.url.trim().replace(/\/+$/, '')
        });
    }
    return list;
}

const UPSTREAMS = parseUpstreams();
if (UPSTREAMS.length) {
    log.info({ local: LOCAL_SERVER_ID, upstreams: UPSTREAMS.map(u => u.id) }, 'multi-deployment mode');
}

// With no upstreams configured, keep the old two-entry picker: the
// second generic entry is an alias of this deployment (the old behaviour
// of an empty url, i.e. same origin).
function defaultExtraServer() {
    const id = LOCAL_SERVER_ID === 'server2' ? 'server1' : 'server2';
    return { id, name: id === 'server1' ? 'Server 1' : 'Server 2', local: true };
}

// Generic, client-safe server list: ids + labels only, sorted so the
// picker order is identical on every deployment. No URLs, ever.
function getServers() {
    const list = [{ id: LOCAL_SERVER_ID, name: LOCAL_SERVER_NAME, local: true }];
    if (UPSTREAMS.length === 0) list.push(defaultExtraServer());
    for (const u of UPSTREAMS) list.push({ id: u.id, name: u.name, local: false });
    list.sort((a, b) => a.id.localeCompare(b.id));
    return list;
}

// 'local' | upstream object | null (unknown id)
function resolveServer(id) {
    if (!id || id === LOCAL_SERVER_ID) return 'local';
    const upstream = UPSTREAMS.find(u => u.id === id);
    if (upstream) return upstream;
    if (UPSTREAMS.length === 0 && id === defaultExtraServer().id) return 'local';
    return null;
}

// ── Server-to-server proxy (JSON in, JSON out) ──────────────────────────
// Used only for upstream backends; the browser never talks to them
// directly. The proxied body never carries the `server` field, so the
// upstream always handles the request locally (no proxy loops).
function proxyJson(upstream, method, reqPath, body, timeoutMs) {
    return new Promise((resolve, reject) => {
        let u;
        try {
            u = new URL(upstream.url + reqPath);
        } catch (e) {
            return reject(e);
        }
        const lib = u.protocol === 'https:' ? https : http;
        const payload = body ? JSON.stringify(body) : null;
        const req = lib.request(u, {
            method,
            agent: getProxyAgent(),
            headers: {
                'Accept': 'application/json',
                'Content-Type': 'application/json',
                'Content-Length': payload ? Buffer.byteLength(payload) : 0
            }
        }, (res) => {
            let data = '';
            res.on('data', (c) => { data += c; });
            res.on('end', () => {
                let json = null;
                try { json = JSON.parse(data); } catch (_) { /* non-JSON upstream reply */ }
                resolve({ status: res.statusCode, json });
            });
        });
        req.setTimeout(timeoutMs, () => req.destroy(new Error('Upstream timed out')));
        req.on('error', reject);
        if (payload) req.write(payload);
        req.end();
    });
}

function upstreamDownError(target) {
    return target.name + ' is down right now — try another server.';
}

// ── Pairing registry (disk-persisted, survives restarts) ────────────────
function readRegistry() {
    try {
        return JSON.parse(fs.readFileSync(REGISTRY_PATH, 'utf8'));
    } catch (_) {
        return {};
    }
}

function writeRegistry(reg) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = REGISTRY_PATH + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(reg, null, 2));
    fs.renameSync(tmp, REGISTRY_PATH);
}

function setRegistryStatus(phone, status) {
    const reg = readRegistry();
    reg[phone] = Object.assign({}, reg[phone], {
        status,
        updatedAt: new Date().toISOString(),
        pairedAt: status === 'paired' ? new Date().toISOString() : (reg[phone] && reg[phone].pairedAt) || null
    });
    writeRegistry(reg);
}

// ── Bot status (written by the bot + the bot runner) ────────────────────
// data/bot-status.json  — written by the bot process (live socket state)
// data/bot-runner.json  — written by bot-runner.js (supervision state)
// data/sessions.json    — the bot's own registry (numbers it should run)
// All three are best-effort files: missing/stale just means "offline".
const BOT_STATUS_PATH = path.join(DATA_DIR, 'bot-status.json');
const BOT_RUNNER_PATH = path.join(DATA_DIR, 'bot-runner.json');
const BOT_REGISTRY_PATH = path.join(DATA_DIR, 'sessions.json');
const BOT_STATUS_MAX_AGE_MS = 120000; // 2 min — the bot writes every 60s

function readJsonFile(file) {
    try {
        const raw = fs.readFileSync(file, 'utf8');
        if (!raw.trim()) return null;
        return JSON.parse(raw);
    } catch (_) {
        return null;
    }
}

function freshEnough(doc, maxAgeMs) {
    if (!doc || !doc.updatedAt) return false;
    const t = Date.parse(doc.updatedAt);
    return !Number.isNaN(t) && (Date.now() - t) <= maxAgeMs;
}

// Merge the three sources into one honest answer:
//   bot: 'online' | 'starting' | 'offline'
//   sessions: phone -> 'online' | 'connecting' | 'offline'
function botStatusLocal() {
    const botDoc = readJsonFile(BOT_STATUS_PATH);
    const runnerDoc = readJsonFile(BOT_RUNNER_PATH);
    const botReg = readJsonFile(BOT_REGISTRY_PATH) || {};
    const botFresh = freshEnough(botDoc, BOT_STATUS_MAX_AGE_MS);
    const runnerFresh = freshEnough(runnerDoc, BOT_STATUS_MAX_AGE_MS);

    const bot = botFresh ? 'online' : (runnerFresh ? 'starting' : 'offline');
    const sessions = {};
    const phones = new Set([
        ...Object.keys(botReg).filter(p => botReg[p] && botReg[p].status === 'connected'),
        ...Object.keys((botDoc && botDoc.sessions) || {})
    ]);
    for (const phone of phones) {
        const live = botDoc && botDoc.sessions && botDoc.sessions[phone];
        if (botFresh && live && live.connected) sessions[phone] = { status: 'online' };
        else if (botFresh && live && live.live) sessions[phone] = { status: 'connecting' };
        else if (runnerFresh) sessions[phone] = { status: 'connecting' };
        else sessions[phone] = { status: 'offline' };
    }
    return {
        ok: true,
        bot,
        runnerUp: runnerFresh && !!(runnerDoc && runnerDoc.up),
        botPid: (botDoc && botDoc.pid) || (runnerDoc && runnerDoc.botPid) || null,
        sessions,
        pairedCount: Object.values(readRegistry()).filter(r => r.status === 'paired').length,
        updatedAt: new Date().toISOString()
    };
}

// ── Number validation ────────────────────────────────────────────────────
// Digits only, 7–15 digits, must not start with 0 (country code required).
function validNumber(raw) {
    const digits = String(raw || '').replace(/[^0-9]/g, '');
    if (digits.length < 7 || digits.length > 15) return null;
    if (digits.startsWith('0')) return null;
    return digits;
}

// ── Rate limiting (in-memory, per number) ───────────────────────────────
const pairAttempts = new Map(); // phone -> { count, windowStart }

function rateLimited(phone) {
    const now = Date.now();
    const rec = pairAttempts.get(phone);
    if (!rec || now - rec.windowStart > 3600 * 1000) return false;
    return rec.count >= PAIR_MAX_PER_HOUR;
}

// Count ONLY a code that was actually issued. A failed attempt
// (no code, connection closed, already pairing) costs the user nothing,
// so legitimate retries are never blocked by the limiter.
function recordAttempt(phone) {
    const now = Date.now();
    let rec = pairAttempts.get(phone);
    if (!rec || now - rec.windowStart > 3600 * 1000) {
        rec = { count: 0, windowStart: now };
    }
    rec.count += 1;
    pairAttempts.set(phone, rec);
}

// ── Live pairing sockets ────────────────────────────────────────────────
const activePairings = new Map(); // phone -> { sock, status, codeIssuedAt, endTimer }

function endPairingSocket(phone, reason) {
    const entry = activePairings.get(phone);
    if (!entry) return;
    if (entry.endTimer) clearTimeout(entry.endTimer);
    activePairings.delete(phone);
    try {
        if (entry.sock && entry.sock.end) entry.sock.end();
    } catch (_) { /* already closed */ }
    log.info({ phone, reason }, 'pairing socket ended');
}

async function startPairing(phone) {
    const authPath = path.join(SESSION_DIR, phone);
    fs.mkdirSync(authPath, { recursive: true });

    const { state, saveCreds } = await useMultiFileAuthState(authPath);

    // Already paired on this panel — no new code needed.
    if (state.creds.registered) {
        setRegistryStatus(phone, 'paired');
        return { alreadyPaired: true };
    }

    const proxyAgent = getProxyAgent();
    const { version } = await fetchLatestBaileysVersion(proxyAgent ? { agent: proxyAgent } : {});

    const sock = makeWASocket({
        version,
        auth: state,
        printQRInTerminal: false,
        logger: pino({ level: 'silent' }),
        connectTimeoutMs: 60000,
        defaultQueryTimeoutMs: 60000,
        keepAliveIntervalMs: 25000,
        retryRequestDelayMs: 500,
        maxMsgRetryCount: 5,
        syncFullHistory: false,
        generateHighQualityLinkPreview: false,
        agent: proxyAgent || undefined,
        fetchAgent: proxyAgent || undefined
    });
    sock.ev.on('creds.update', saveCreds);

    // Absolute lifetime: never leave a pairing socket running forever.
    const endTimer = setTimeout(() => {
        const entry = activePairings.get(phone);
        if (entry && entry.status !== 'paired') {
            setRegistryStatus(phone, 'expired');
        }
        endPairingSocket(phone, 'max-life reached');
    }, SOCKET_MAX_LIFE_MS);

    const entry = { sock, status: 'waiting', codeIssuedAt: null, endTimer };
    activePairings.set(phone, entry);

    sock.ev.on('connection.update', (u) => {
        if (activePairings.get(phone) !== entry) return; // stale socket
        if (u.connection === 'open') {
            entry.status = 'paired';
            setRegistryStatus(phone, 'paired');
            log.info({ phone }, 'number paired — connection open');
            // Let the bot take over: end this socket shortly after.
            setTimeout(() => endPairingSocket(phone, 'paired, handed over to bot'), PAIRED_SOCKET_GRACE_MS);
        } else if (u.connection === 'close') {
            const statusCode = u.lastDisconnect && u.lastDisconnect.error && u.lastDisconnect.error.output
                ? u.lastDisconnect.error.output.statusCode : null;
            if (statusCode === DisconnectReason.loggedOut) {
                log.warn({ phone }, 'session logged out — wiping auth');
                try { fs.rmSync(authPath, { recursive: true, force: true }); } catch (_) {}
                const reg = readRegistry();
                delete reg[phone];
                writeRegistry(reg);
                endPairingSocket(phone, 'logged out');
            }
        }
    });

    // Wait for the code (same 1.5s delay the bot uses, then request).
    const code = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            reject(new Error('Pairing code time par nahi mila. Dobara try karo.'));
        }, PAIR_TIMEOUT_MS);
        const requestTimer = setTimeout(async () => {
            try {
                // The code itself is never logged.
                const c = await sock.requestPairingCode(phone);
                clearTimeout(timer);
                resolve(c);
            } catch (e) {
                clearTimeout(timer);
                reject(e);
            }
        }, 1500);
        // If the socket dies before the code arrives, fail fast.
        sock.ev.on('connection.update', (u) => {
            if (u.connection === 'close' && u.lastDisconnect &&
                u.lastDisconnect.error && u.lastDisconnect.error.output &&
                u.lastDisconnect.error.output.statusCode === DisconnectReason.loggedOut) {
                clearTimeout(timer);
                clearTimeout(requestTimer);
                reject(new Error('Session logged out. Dobara pair karo.'));
            }
        });
    });

    entry.codeIssuedAt = Date.now();
    setRegistryStatus(phone, 'waiting');
    return { code };
}

// ── Express app ─────────────────────────────────────────────────────────
const app = express();
app.use(express.json({ limit: '16kb' }));

// CORS on /api so an old frontend (or any same-origin page) can still
// reach this backend directly.
app.use('/api', (req, res, next) => {
    res.header('Access-Control-Allow-Origin', '*');
    res.header('Access-Control-Allow-Headers', 'Content-Type');
    res.header('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
});

app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/health', async (req, res) => {
    const serverId = req.query.server;
    if (serverId) {
        const target = resolveServer(serverId);
        if (!target) return res.status(400).json({ ok: false, error: 'Unknown server — pick another one.' });
        if (target !== 'local') {
            try {
                const { status, json } = await proxyJson(target, 'GET', '/api/health', null, PROXY_FAST_TIMEOUT_MS);
                if (!json) return res.status(502).json({ ok: false, error: upstreamDownError(target) });
                return res.status(status).json(json);
            } catch (e) {
                log.warn({ server: serverId, err: e && e.message }, 'health proxy failed');
                return res.status(502).json({ ok: false, error: upstreamDownError(target) });
            }
        }
    }
    res.json({
        ok: true,
        service: 'ayan-xd-pairing-panel',
        version: VERSION,
        server: LOCAL_SERVER_ID,
        uptimeSec: Math.floor(process.uptime()),
        activePairings: activePairings.size,
        pairedCount: Object.values(readRegistry()).filter(r => r.status === 'paired').length
    });
});

app.get('/api/servers', (req, res) => {
    res.json({ ok: true, servers: getServers() });
});

app.get('/api/bot-status', async (req, res) => {
    const serverId = req.query.server;
    if (serverId) {
        const target = resolveServer(serverId);
        if (!target) return res.status(400).json({ ok: false, error: 'Unknown server — pick another one.' });
        if (target !== 'local') {
            try {
                const { status, json } = await proxyJson(target, 'GET', '/api/bot-status', null, PROXY_FAST_TIMEOUT_MS);
                if (!json) return res.status(502).json({ ok: false, error: upstreamDownError(target) });
                return res.status(status).json(json);
            } catch (e) {
                log.warn({ server: serverId, err: e && e.message }, 'bot-status proxy failed');
                return res.status(502).json({ ok: false, error: upstreamDownError(target) });
            }
        }
    }
    res.json(botStatusLocal());
});

app.get('/api/status/:number', async (req, res) => {
    const phone = validNumber(req.params.number);
    if (!phone) return res.status(400).json({ ok: false, error: 'Sahi number daalo (country code ke saath).' });
    const serverId = req.query.server;
    if (serverId) {
        const target = resolveServer(serverId);
        if (!target) return res.status(400).json({ ok: false, error: 'Unknown server — pick another one.' });
        if (target !== 'local') {
            try {
                const { status, json } = await proxyJson(target, 'GET', '/api/status/' + phone, null, PROXY_FAST_TIMEOUT_MS);
                if (!json) return res.status(502).json({ ok: false, error: upstreamDownError(target) });
                return res.status(status).json(json);
            } catch (e) {
                log.warn({ phone, server: serverId, err: e && e.message }, 'status proxy failed');
                return res.status(502).json({ ok: false, error: upstreamDownError(target) });
            }
        }
    }
    const reg = readRegistry()[phone] || {};
    const live = activePairings.get(phone);
    res.json({
        ok: true,
        number: phone,
        status: live ? live.status : (reg.status || 'none'),
        pairedAt: reg.pairedAt || null
    });
});

app.post('/api/pair', async (req, res) => {
    const phone = validNumber(req.body && req.body.number);
    if (!phone) {
        return res.status(400).json({
            ok: false,
            error: 'Sahi number daalo — country code ke saath, sirf digits (7–15). Example: 923001234567'
        });
    }
    const serverId = (req.body && req.body.server) || LOCAL_SERVER_ID;
    const target = resolveServer(serverId);
    if (!target) {
        return res.status(400).json({ ok: false, error: 'Unknown server — pick another one.' });
    }

    // Rate limit applies BEFORE proxying too, so one number cannot
    // burn attempts on every deployment at once.
    if (rateLimited(phone)) {
        return res.status(429).json({ ok: false, error: 'Is number ke liye 1 ghante mein 10 pairing codes issue ho chuke hain. Baad mein try karo.' });
    }

    if (target !== 'local') {
        log.info({ phone, server: serverId }, 'pairing proxied to upstream');
        try {
            const { status, json } = await proxyJson(target, 'POST', '/api/pair', { number: phone }, PROXY_PAIR_TIMEOUT_MS);
            if (!json) return res.status(502).json({ ok: false, error: upstreamDownError(target) });
            if (json.ok && json.code) recordAttempt(phone);
            return res.status(status).json(json);
        } catch (e) {
            log.warn({ phone, server: serverId, err: e && e.message }, 'pair proxy failed');
            return res.status(502).json({ ok: false, error: upstreamDownError(target) });
        }
    }

    if (activePairings.has(phone)) {
        return res.status(409).json({ ok: false, error: 'Is number ki pairing pehle se chal rahi hai — code ka wait karo.' });
    }
    const reg = readRegistry()[phone];
    if (reg && reg.status === 'paired' && !fs.existsSync(path.join(SESSION_DIR, phone, 'creds.json'))) {
        // Registry says paired but auth files are gone — allow a fresh pairing.
        setRegistryStatus(phone, 'none');
    }

    log.info({ phone }, 'pairing requested');
    try {
        const result = await startPairing(phone);
        if (result.alreadyPaired) {
            return res.json({ ok: false, alreadyPaired: true, error: `+${phone} pehle se paired hai.` });
        }
        recordAttempt(phone); // only a code that was actually issued counts
        // Code goes ONLY to the requester in this response. Never logged.
        return res.json({ ok: true, number: phone, code: result.code });
    } catch (e) {
        endPairingSocket(phone, 'pairing failed: ' + (e && e.message));
        setRegistryStatus(phone, 'failed');
        log.warn({ phone, err: e && e.message }, 'pairing failed');
        return res.status(502).json({
            ok: false,
            error: 'Pairing nahi ho saki: ' + (e && e.message ? e.message : 'unknown error') +
                ' — WhatsApp se connection nahi bana. Thodi der baad dobara try karo.'
        });
    }
});

// Fallback error handler — one bad request must never crash the server.
app.use((err, req, res, next) => {
    log.error({ err: err && err.message }, 'request error');
    if (res.headersSent) return next(err);
    res.status(500).json({ ok: false, error: 'Server error. Dobara try karo.' });
});

const server = app.listen(PORT, () => {
    fs.mkdirSync(SESSION_DIR, { recursive: true });
    fs.mkdirSync(DATA_DIR, { recursive: true });
    log.info({ port: PORT, sessionDir: SESSION_DIR, localServer: LOCAL_SERVER_ID, upstreams: UPSTREAMS.map(u => u.id) }, 'AYAN XD pairing panel listening');
});

function shutdown(signal) {
    log.info(signal + ' received — shutting down');
    for (const phone of [...activePairings.keys()]) endPairingSocket(phone, 'shutdown');
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('uncaughtException', (e) => log.error({ err: e && e.message, stack: e && e.stack }, 'uncaught exception (server keeps running)'));
process.on('unhandledRejection', (e) => log.error({ err: e && e && e.message }, 'unhandled rejection (server keeps running)'));
