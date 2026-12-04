'use strict';

const zlib = require('zlib');
const fs = require('fs');
const path = require('path');
const { request, Agent, ProxyAgent } = require('undici');

const config = require('./config');
const log = require('./logger');
const state = require('./state');
const egress = require('./proxy');
const { chromeConnect } = require('./tls');

const RETRYABLE = new Set([403, 408, 425, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 525, 526, 527, 530]);

class CookieJar {
  constructor(file) {
    this.file = file;
    this.hosts = new Map();
    this.load();
  }

  load() {
    try {
      if (!this.file || !fs.existsSync(this.file)) return;
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      for (const [host, arr] of Object.entries(raw)) {
        const bucket = new Map();
        for (const c of arr) {
          if (!c || !c.name) continue;
          if (c.expires && c.expires < Date.now()) continue;
          bucket.set(c.name, c);
        }
        if (bucket.size) this.hosts.set(host, bucket);
      }
      if (this.hosts.size) log.info('jar.loaded', { hosts: this.hosts.size, cookies: this.size() });
    } catch (e) {
      log.warn('jar.load_failed', { error: e.message });
    }
  }

  save() {
    try {
      const out = {};
      for (const [host, bucket] of this.hosts) out[host] = [...bucket.values()];
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify(out), { mode: 0o600 });
    } catch (e) {
      log.warn('jar.save_failed', { error: e.message });
    }
  }

  absorb(host, setCookie) {
    if (!setCookie) return;
    const arr = Array.isArray(setCookie) ? setCookie : [setCookie];
    let changed = false;
    for (const raw of arr) {
      const parts = String(raw).split(';');
      const pair = (parts.shift() || '').trim();
      const eq = pair.indexOf('=');
      if (eq < 1) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      let expires = null;
      let domain = null;
      let cookiePath = '/';
      let secure = false;
      let httpOnly = false;
      let sameSite = null;
      for (const attr of parts) {
        const i = attr.indexOf('=');
        const key = (i === -1 ? attr : attr.slice(0, i)).trim().toLowerCase();
        const val = i === -1 ? '' : attr.slice(i + 1).trim();
        if (key === 'expires') { const t = Date.parse(val); if (!Number.isNaN(t)) expires = t; }
        else if (key === 'max-age') { const n = parseInt(val, 10); if (Number.isFinite(n)) expires = n <= 0 ? 0 : Date.now() + n * 1000; }
        else if (key === 'domain') domain = val.replace(/^\./, '').toLowerCase();
        else if (key === 'path') cookiePath = val || '/';
        else if (key === 'secure') secure = true;
        else if (key === 'httponly') httpOnly = true;
        else if (key === 'samesite') sameSite = val;
      }
      const target = domain || host;
      let bucket = this.hosts.get(target);
      if (!bucket) { bucket = new Map(); this.hosts.set(target, bucket); }
      if (expires === 0) { bucket.delete(name); changed = true; continue; }
      bucket.set(name, { name, value, expires, secure, httpOnly, sameSite, path: cookiePath });
      changed = true;
    }
    if (changed) this.save();
  }

  absorbAll(arr) {
    for (const c of arr || []) {
      if (!c || !c.name) continue;
      const host = (c.domain || '').replace(/^\./, '').toLowerCase();
      if (!host) continue;
      let bucket = this.hosts.get(host);
      if (!bucket) { bucket = new Map(); this.hosts.set(host, bucket); }
      bucket.set(c.name, {
        name: c.name,
        value: c.value,
        expires: c.expires && c.expires > 0 ? Math.round(c.expires * 1000) : null,
        secure: Boolean(c.secure),
        httpOnly: Boolean(c.httpOnly),
        sameSite: c.sameSite || null,
        path: c.path || '/',
      });
    }
    this.save();
  }

  header(host) {
    const out = [];
    for (const [h, bucket] of this.hosts) {
      if (h !== host && !host.endsWith('.' + h)) continue;
      for (const c of bucket.values()) {
        if (c.expires && c.expires < Date.now()) continue;
        out.push(`${c.name}=${c.value}`);
      }
    }
    return out.join('; ');
  }

  seed(str) {
    if (!str) return;
    const host = new URL(config.upstreamBase).hostname;
    let bucket = this.hosts.get(host);
    if (!bucket) { bucket = new Map(); this.hosts.set(host, bucket); }
    for (const pair of str.split(';')) {
      const eq = pair.indexOf('=');
      if (eq < 1) continue;
      const name = pair.slice(0, eq).trim();
      bucket.set(name, { name, value: pair.slice(eq + 1).trim(), expires: null, secure: true, httpOnly: true, sameSite: 'None', path: '/' });
    }
    this.save();
  }

  clearHost(host) {
    this.hosts.delete(host);
    this.save();
  }

  size() {
    let n = 0;
    for (const b of this.hosts.values()) n += b.size;
    return n;
  }
}

const jar = new CookieJar(config.cookieFile);
jar.seed(config.cookieSeed);

const agents = new Map();

function dispatcherFor(proxyUrl) {
  const key = proxyUrl || 'direct';
  const cached = agents.get(key);
  if (cached) return cached;

  let agent;
  if (proxyUrl) {
    agent = new ProxyAgent({
      uri: proxyUrl,
      requestTls: { timeout: config.connectTimeoutMs },
      proxyTls: { timeout: config.connectTimeoutMs },
    });
  } else {
    agent = new Agent({
      keepAliveTimeout: 45000,
      keepAliveMaxTimeout: 120000,
      connections: 16,
      pipelining: 1,
      headersTimeout: config.headersTimeoutMs,
      bodyTimeout: config.bodyTimeoutMs,
      connect: config.tlsImpersonate ? chromeConnect : { timeout: config.connectTimeoutMs, family: 4, keepAlive: true },
    });
  }
  agents.set(key, agent);
  return agent;
}

function browserHeaders(extra) {
  return {
    'user-agent': config.userAgent,
    accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
    'accept-language': 'en-US,en;q=0.9',
    'accept-encoding': 'gzip, deflate, br',
    'sec-ch-ua': '"Chromium";v="130", "Google Chrome";v="130", "Not?A_Brand";v="99"',
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': '"Windows"',
    'sec-fetch-dest': 'document',
    'sec-fetch-mode': 'navigate',
    'sec-fetch-site': 'same-origin',
    'sec-fetch-user': '?1',
    'upgrade-insecure-requests': '1',
    'cache-control': 'no-cache',
    pragma: 'no-cache',
    referer: config.upstreamBase + '/',
    ...extra,
  };
}

function decode(buf, encoding) {
  if (!buf || !buf.length) return buf;
  try {
    switch (String(encoding || '').toLowerCase()) {
      case 'gzip':
      case 'x-gzip': return zlib.gunzipSync(buf);
      case 'deflate': return zlib.inflateSync(buf);
      case 'br': return zlib.brotliDecompressSync(buf);
      default: return buf;
    }
  } catch {
    return buf;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const backoff = (n) => Math.min(8000, 400 * 2 ** n) + Math.floor(Math.random() * 450);

function parseRetryAfter(v) {
  if (!v) return null;
  const n = parseInt(v, 10);
  if (Number.isFinite(n)) return Math.min(30000, Math.max(500, n * 1000));
  const t = Date.parse(v);
  if (!Number.isNaN(t)) return Math.min(30000, Math.max(500, t - Date.now()));
  return null;
}

function looksLikeChallenge(status, headers, text) {
  if (headers && headers['cf-mitigated']) return true;
  if (status === 403) return true;
  if (status === 503 && headers && headers['cf-ray']) return true;
  if (text && text.length < 80000 && /just a moment|cf_chl_|challenge-platform|attention required|enable javascript and cookies/i.test(text)) return true;
  return false;
}

async function rawRequest(url, opts = {}) {
  const u = new URL(url);
  const controller = new AbortController();
  const timeoutMs = opts.timeoutMs || config.headersTimeoutMs;
  const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs);
  if (opts.signal) opts.signal.addEventListener('abort', () => controller.abort(), { once: true });

  try {
    const headers = { ...(opts.headers || {}) };
    const cookie = opts.jar === false ? '' : jar.header(u.hostname);
    if (cookie) headers.cookie = cookie;

    const res = await request(u, {
      method: opts.method || 'GET',
      headers,
      body: opts.body,
      dispatcher: dispatcherFor(opts.proxyUrl ?? (egress.current() || {}).url),
      maxRedirections: opts.maxRedirections || 0,
      signal: controller.signal,
      headersTimeout: timeoutMs,
      bodyTimeout: timeoutMs,
    });

    if (opts.jar !== false) jar.absorb(u.hostname, res.headers['set-cookie']);

    let buf = Buffer.alloc(0);
    let truncated = false;
    for await (const chunk of res.body) {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length >= config.maxPayloadBytes) { truncated = true; break; }
    }
    state.inc(`http.${res.statusCode}`);
    return { status: res.statusCode, headers: res.headers, text: decode(buf, res.headers['content-encoding']).toString('utf8'), bytes: buf.length, truncated };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchWithRetry(url, opts = {}) {
  const attempts = opts.attempts || config.maxHttpAttempts;
  let last = { status: 0, error: 'no_attempt' };

  for (let i = 0; i < attempts; i++) {
    try {
      const res = await rawRequest(url, opts);
      const challenged = looksLikeChallenge(res.status, res.headers, res.text);
      egress.report(!challenged && res.status < 400);

      if (!RETRYABLE.has(res.status)) return res;
      last = res;
      if (i === attempts - 1) return res;

      if (res.status === 403 || challenged) {
        if (egress.rotate()) {
          jar.clearHost(new URL(url).hostname);
          log.warn('http.rotate_after_challenge', { attempt: i + 1 });
          await sleep(1200 + Math.random() * 1200);
          continue;
        }
      }
      const wait = parseRetryAfter(res.headers['retry-after']) ?? backoff(i);
      log.debug('http.retry', { status: res.status, attempt: i + 1, wait });
      await sleep(wait);
    } catch (err) {
      last = { status: 0, error: err.message };
      state.inc('http.network_error');
      egress.report(false);
      if (i === attempts - 1) break;
      await sleep(backoff(i));
    }
  }
  return last;
}

async function streamRequest(url, opts = {}) {
  const u = new URL(url);
  const controller = new AbortController();
  const timeoutMs = opts.timeoutMs || config.streamWindowMs;
  const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs);
  let text = '';
  let res = null;

  try {
    const headers = { ...(opts.headers || {}) };
    const cookie = jar.header(u.hostname);
    if (cookie) headers.cookie = cookie;

    res = await request(u, {
      method: 'GET',
      headers,
      dispatcher: dispatcherFor((egress.current() || {}).url),
      signal: controller.signal,
      headersTimeout: config.headersTimeoutMs,
      bodyTimeout: timeoutMs,
    });

    jar.absorb(u.hostname, res.headers['set-cookie']);
    const status = res.statusCode;
    state.inc(`stream.${status}`);
    egress.report(status === 200);

    if (status >= 400) {
      try {
        for await (const chunk of res.body) {
          text += chunk;
          if (text.length > 6000) break;
        }
      } catch { /* ignore */ }
      return { status, headers: res.headers, text };
    }

    const decoder = new TextDecoder();
    for await (const chunk of res.body) {
      text += decoder.decode(chunk, { stream: true });
      if (opts.stopWhen && opts.stopWhen(text)) break;
      if (text.length >= config.maxPayloadBytes) break;
    }
    return { status, headers: res.headers, text };
  } finally {
    clearTimeout(timer);
    if (res) { try { res.body.destroy(); } catch { /* ignore */ } }
  }
}

module.exports = { jar, browserHeaders, fetchWithRetry, streamRequest, looksLikeChallenge, sleep, backoff };