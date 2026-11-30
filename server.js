'use strict';

/**
 * AYAN XD MINI BOT — Pairing Panel backend.
 *
 * Pick a server, enter a WhatsApp number, get an 8-digit pairing code.
 * Same Baileys version and auth pattern as the bot itself:
 *   - sessions live in sessions/<phone>/ (useMultiFileAuthState)
 *   - pairing code requested ~1.5s after the socket starts
 *   - pairing codes are NEVER logged and NEVER written to disk
 *   - when the user enters the code on their phone and the connection
 *     opens, this panel ends its socket so the real bot can take over
 *     the session without two sockets fighting over the same creds.
 *
 * Endpoints:
 *   GET  /api/health          -> { ok: true, ... }
 *   GET  /api/servers         -> [{ id, name, url }] (url '' = same origin)
 *   POST /api/pair  {number}  -> { ok: true, code, number } (8-digit code)
 *   GET  /api/status/:number  -> { ok: true, number, status, pairedAt }
 *
 * Env vars:
 *   PORT          — listen port (default 3000)
 *   SESSION_DIR   — where Baileys auth folders live (default ./sessions)
 *   SERVERS_JSON  — JSON array overriding the server picker, e.g.
 *                   [{"id":"server1","name":"Server 1 — Uppcoder Spark","url":"https://..."}]
 *   LOG_LEVEL     — pino level (default info)
 *   HTTPS_PROXY / HTTP_PROXY — honoured for WhatsApp connections, same as the bot.
 *
 * No tokens, passwords or .env files are used or read anywhere here.
 */

const fs = require('fs');
const path = require('path');
const express = require('express');
const pino = require('pino');
const {
    default: makeWASocket,
    useMultiFileAuthState,
    fetchLatestBaileysVersion,
    DisconnectReason
} = require('@whiskeysockets/baileys');

const VERSION = '1.0.0';
const PORT = parseInt(process.env.PORT || '3000', 10);
const SESSION_DIR = process.env.SESSION_DIR || path.join(__dirname, 'sessions');
const DATA_DIR = path.join(__dirname, 'data');
const REGISTRY_PATH = path.join(DATA_DIR, 'pairings.json');
const PAIR_TIMEOUT_MS = 120000;   // 2 min for the code to arrive
const PAIR_MAX_PER_HOUR = 3;      // same rate limit as the bot
const SOCKET_MAX_LIFE_MS = 5 * 60 * 1000; // socket lives max 5 min after code issued
const PAIRED_SOCKET_GRACE_MS = 3000;      // after 'open', wait 3s then end socket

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
    let rec = pairAttempts.get(phone);
    if (!rec || now - rec.windowStart > 3600 * 1000) {
        rec = { count: 0, windowStart: now };
    }
    if (rec.count >= PAIR_MAX_PER_HOUR) return true;
    rec.count += 1;
    pairAttempts.set(phone, rec);
    return false;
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

// ── Server picker ───────────────────────────────────────────────────────
function defaultServers() {
    return [
        { id: 'server1', name: 'Server 1 — Uppcoder Spark', url: '' },
        { id: 'server2', name: 'Server 2 — EUserv', url: '' }
    ];
}

function getServers() {
    if (process.env.SERVERS_JSON) {
        try {
            const parsed = JSON.parse(process.env.SERVERS_JSON);
            if (Array.isArray(parsed) && parsed.length > 0) return parsed;
        } catch (e) {
            log.warn('SERVERS_JSON is not valid JSON, using defaults: ' + e.message);
        }
    }
    return defaultServers();
}

// ── Express app ─────────────────────────────────────────────────────────
const app = express();
app.use(express.json({ limit: '16kb' }));

// CORS on /api so one panel deployment can call the other server's backend.
app.use('/api', (req, res, next) => {
    res.header('Access-Control-Allow-Origin', '*');
    res.header('Access-Control-Allow-Headers', 'Content-Type');
    res.header('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
});

app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/health', (req, res) => {
    res.json({
        ok: true,
        service: 'ayan-xd-pairing-panel',
        version: VERSION,
        uptimeSec: Math.floor(process.uptime()),
        activePairings: activePairings.size,
        pairedCount: Object.values(readRegistry()).filter(r => r.status === 'paired').length
    });
});

app.get('/api/servers', (req, res) => {
    res.json({ ok: true, servers: getServers() });
});

app.get('/api/status/:number', (req, res) => {
    const phone = validNumber(req.params.number);
    if (!phone) return res.status(400).json({ ok: false, error: 'Sahi number daalo (country code ke saath).' });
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
    if (activePairings.has(phone)) {
        return res.status(409).json({ ok: false, error: 'Is number ki pairing pehle se chal rahi hai — code ka wait karo.' });
    }
    const reg = readRegistry()[phone];
    if (reg && reg.status === 'paired' && !fs.existsSync(path.join(SESSION_DIR, phone, 'creds.json'))) {
        // Registry says paired but auth files are gone — allow a fresh pairing.
        setRegistryStatus(phone, 'none');
    }
    if (rateLimited(phone)) {
        return res.status(429).json({ ok: false, error: 'Is number ke liye 1 ghante mein 3 pairing attempts ho chuki hain. Baad mein try karo.' });
    }

    log.info({ phone }, 'pairing requested');
    try {
        const result = await startPairing(phone);
        if (result.alreadyPaired) {
            return res.json({ ok: false, alreadyPaired: true, error: `+${phone} pehle se paired hai.` });
        }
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
    log.info({ port: PORT, sessionDir: SESSION_DIR }, 'AYAN XD pairing panel listening');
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
