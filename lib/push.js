'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const config = require('./config');
const log = require('./logger');
const state = require('./state');
const { fetchWithRetry } = require('./http');

const sign = (body, ts) => crypto.createHmac('sha256', config.hmacSecret).update(`${ts}.${body}`).digest('hex');
const spoolPath = (kind) => path.join(config.spoolDir, `${kind}.json`);

function spool(kind, payload) {
  try {
    fs.mkdirSync(config.spoolDir, { recursive: true });
    fs.writeFileSync(spoolPath(kind), JSON.stringify({ kind, at: Date.now(), payload }));
  } catch (e) {
    log.warn('push.spool_failed', { error: e.message });
  }
}

function unspool(kind) {
  try { fs.unlinkSync(spoolPath(kind)); } catch { /* ignore */ }
}

function readSpool(kind) {
  try {
    const parsed = JSON.parse(fs.readFileSync(spoolPath(kind), 'utf8'));
    if (!parsed || !parsed.payload) return null;
    if (Date.now() - parsed.at > 20 * 60 * 1000) return null;
    return parsed.payload;
  } catch {
    return null;
  }
}

async function deliver(kind, payload, url) {
  if (!url) return { skipped: true };

  const body = JSON.stringify(payload);
  const ts = String(Date.now());
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/plain, */*',
    'accept-language': 'en-US,en;q=0.9',
    'accept-encoding': 'gzip, deflate, br',
    'user-agent': config.userAgent,
    origin: config.targetHost,
    referer: config.targetHost + '/',
    'x-sync-token': config.syncToken,
    'x-sync-kind': kind,
    'x-sync-timestamp': ts,
    'cache-control': 'no-cache',
  };
  if (config.hmacSecret) headers['x-sync-signature'] = `sha256=${sign(body, ts)}`;

  const res = await fetchWithRetry(url, { method: 'POST', headers, body, timeoutMs: 15000, maxRedirections: 3, attempts: 4, jar: false });
  if (res.status >= 200 && res.status < 400) {
    state.inc(`push.${kind}.ok`);
    unspool(kind);
    return { ok: true, status: res.status };
  }

  state.inc(`push.${kind}.fail`);
  spool(kind, payload);
  log.warn('push.failed', { kind, status: res.status, error: res.error, body: (res.text || '').slice(0, 120) });
  return { ok: false, status: res.status, error: res.error };
}

async function flushSpool() {
  for (const kind of ['stream', '7day']) {
    const payload = readSpool(kind);
    if (!payload) continue;
    const url = kind === 'stream' ? config.pushStreamUrl : config.push7DayUrl;
    if (url) await deliver(kind, payload, url);
  }
}

function startFlusher() {
  setInterval(() => { flushSpool().catch(() => {}); }, 20000).unref();
}

module.exports = { deliver, flushSpool, startFlusher };