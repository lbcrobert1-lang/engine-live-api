'use strict';

const config = require('./lib/config');
const log = require('./lib/logger');
const state = require('./lib/state');
const { jar, sleep } = require('./lib/http');
const egress = require('./lib/proxy');
const upstream = require('./lib/upstream');
const browser = require('./lib/browser');
const push = require('./lib/push');
const health = require('./lib/health');

const positions = new Map();
const startedAt = Date.now();

let mode = 'http';
let httpFails = 0;
let browserSuccesses = 0;
let browserFails = 0;
let browserSessionStart = 0;
let lastHarvest = 0;
let lastDelays = 0;
let shuttingDown = false;

function haversine(aLat, aLon, bLat, bLon) {
  const R = 6371;
  const dLat = ((bLat - aLat) * Math.PI) / 180;
  const dLon = ((bLon - aLon) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((aLat * Math.PI) / 180) * Math.cos((bLat * Math.PI) / 180) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function normalize(list, source) {
  const nowIso = new Date().toISOString();
  const nowMs = Date.now();
  const out = [];

  for (const train of list) {
    if (!train || typeof train !== 'object') continue;
    const lat = Number(train.currentLat);
    const lon = Number(train.currentLon);
    const key = String(train.id || `${train.trainNumber}_${train.departureTime || ''}`);
    let speed = Number(train.speed);

    if (!Number.isFinite(speed) || speed <= 0) {
      const prev = positions.get(key);
      if (prev && Number.isFinite(lat) && Number.isFinite(lon) && prev.lat && prev.lon) {
        const km = haversine(prev.lat, prev.lon, lat, lon);
        const hours = (nowMs - prev.time) / 3600000;
        const v = hours > 0 && km > 0.03 ? Math.round(km / hours) : 0;
        speed = v > 0 && v <= 130 ? v : 0;
      } else {
        speed = 0;
      }
    }

    if (Number.isFinite(lat) && Number.isFinite(lon) && lat && lon) positions.set(key, { lat, lon, time: nowMs });

    out.push({ ...train, speed: Number.isFinite(speed) ? speed : 0, extractedAt: nowIso, source, lastUpdateTime: train.lastUpdateTime || nowIso });
  }

  if (positions.size > 5000) {
    const cutoff = nowMs - 3600000;
    for (const [k, v] of positions) if (v.time < cutoff) positions.delete(k);
  }
  return out;
}

async function handle(raw, source) {
  const normalized = normalize(raw, source);
  if (!normalized.length) return false;

  const moving = normalized.filter((t) => (Number(t.speed) || 0) > 0).length;
  const active = normalized.filter((t) => t.isActive !== false).length;
  const idle = Math.max(0, active - moving);
  const nowIso = new Date().toISOString();

  const payload = {
    success: true,
    provider: 'cloud_relay',
    engine: '4.0.0',
    updatedAt: nowIso,
    totalLive: normalized.length,
    activeTrains: active,
    movingTrains: moving,
    atStationTrains: idle,
    sevenDayDelays: upstream.getDelays(),
    data: normalized,
  };

  const result = await push.deliver('stream', payload, config.pushStreamUrl);

  Object.assign(state.stats, {
    lastSuccessAt: nowIso,
    lastSuccessSource: source,
    status: 'transmitting',
    units: normalized.length,
    moving,
    idle,
    cookies: jar.size(),
    lastError: result.ok || result.skipped ? null : `push ${result.status || result.error}`,
  });
  state.stats.totalPushes += 1;
  if (!result.ok && !result.skipped) state.stats.totalFailures += 1;
  state.gauge('units.live', normalized.length);

  log.info('cycle.ok', {
    source,
    units: normalized.length,
    moving,
    idle,
    egress: egress.describe().id,
    push: result.skipped ? 'skipped' : result.ok ? result.status : `fail:${result.status || result.error}`,
  });
  return true;
}

async function acquireSnapshot() {
  state.stats.lastAttemptAt = new Date().toISOString();

  if (upstream.relay.enabled()) {
    const r = await upstream.relay.snapshot();
    if (r.ok) return { ok: true, data: r.data, source: 'worker_relay' };
    log.warn('relay.miss', { reason: r.reason, status: r.status });
  }

  let res = await upstream.fetchStreamSnapshot();

  if (!res.ok && (res.challenge || res.status === 403 || res.status === 429)) {
    state.inc('challenge.detected');
    if (Date.now() - lastHarvest > config.cookieHarvestCooldownMs) {
      lastHarvest = Date.now();
      log.warn('challenge.detected', { reason: res.reason, status: res.status, egress: egress.describe().id, jar: jar.size() });
      await browser.harvestCookies();
      res = await upstream.fetchStreamSnapshot();
    }
  }

  if (res.ok) return { ok: true, data: res.data, source: 'http_stream' };

  log.warn('stream.miss', { reason: res.reason, status: res.status });

  const ssr = await upstream.fetchSsrSnapshot();
  if (ssr.ok) return { ok: true, data: ssr.data, source: 'http_ssr' };

  return { ok: false, reason: `stream:${res.reason || res.status} ssr:${ssr.reason || ssr.status}`, challenge: res.challenge || ssr.challenge };
}

async function httpCycle() {
  state.stats.mode = 'http';
  const r = await acquireSnapshot();
  if (r.ok) {
    httpFails = 0;
    state.stats.consecutiveHttpFailures = 0;
    return handle(r.data, r.source);
  }
  httpFails += 1;
  state.stats.consecutiveHttpFailures = httpFails;
  state.stats.lastError = r.reason;
  state.inc('cycle.http_fail');
  throw new Error(r.reason);
}

async function browserCycle() {
  state.stats.mode = 'browser';
  if (!browserSessionStart) browserSessionStart = Date.now();
  const r = await browser.streamOnce();
  if (r.ok) {
    browserSuccesses += 1;
    state.inc('cycle.browser_ok');
    return handle(r.data, 'browser_stream');
  }
  state.inc('cycle.browser_fail');
  state.stats.lastError = `browser:${r.reason}`;
  throw new Error(state.stats.lastError);
}

const bounded = () => config.durationSeconds > 0 && (Date.now() - startedAt) / 1000 >= config.durationSeconds;

async function maybeDelays() {
  if (Date.now() - lastDelays < config.sevenDayRefreshMs) return;
  lastDelays = Date.now();
  const r = await upstream.refreshDelays();
  if (r.updated) await push.deliver('7day', { updatedAt: new Date().toISOString(), delays: upstream.getDelays() }, config.push7DayUrl);
}

async function loop() {
  while (!shuttingDown) {
    if (bounded()) return shutdown(0);

    try {
      if (mode === 'http') {
        await httpCycle();
        if (config.runOnce) return shutdown(0);
        await maybeDelays();
      } else {
           } else {
     await browserCycle();
     browserFails = 0;
     if (config.runOnce) return shutdown(0);
     if (browserSuccesses >= config.browserSuccessThreshold || Date.now() - browserSessionStart > config.browserMaxSessionMs) {
       log.info('mode.http_resume', { browserSuccesses });
       mode = 'http';
       httpFails = 0;
       browserSuccesses = 0;
       browserFails = 0;
       browserSessionStart = 0;
       await browser.close();
     }
   }
 } catch (e) {
   if (mode === 'http') {
     if (config.runOnce) return shutdown(1);
     if (httpFails >= config.httpFailureThreshold) {
       log.warn('mode.browser_escalate', { httpFails });
       mode = 'browser';
       browserSuccesses = 0;
       browserFails = 0;
       browserSessionStart = 0;
     } else {
       const wait = Math.min(60000, 2000 * 2 ** Math.min(httpFails, 5)) + Math.floor(Math.random() * 800);
       log.warn('cycle.backoff', { error: e.message, wait });
       await sleep(wait);
       continue;
     }
   } else {
     browserFails += 1;
     if (browserFails >= 3 || (browserSessionStart && Date.now() - browserSessionStart > config.browserMaxSessionMs)) {
       log.warn('mode.http_fallback', { browserFails, error: e.message });
       mode = 'http';
       httpFails = 0;
       browserSuccesses = 0;
       browserFails = 0;
       browserSessionStart = 0;
       await browser.close().catch(() => {});
       await sleep(10000);
       continue;
     }
     await sleep(4000);
     continue;
   }
 }

    await sleep(config.pollIntervalMs + (config.jitterMs ? Math.floor(Math.random() * config.jitterMs) : 0));
  }
}

let server = null;

async function shutdown(code) {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info('shutdown', { code });
  if (server) server.close();
  await browser.close();
  await push.flushSpool().catch(() => {});
  setTimeout(() => process.exit(code), 1200).unref();
  process.exit(code);
}

function boot() {
  process.on('SIGTERM', () => shutdown(0));
  process.on('SIGINT', () => shutdown(0));
  process.on('unhandledRejection', (e) => log.error('unhandled_rejection', { error: e && e.message }));
  process.on('uncaughtException', (e) => log.error('uncaught_exception', { error: e && e.message }));

  server = health.createServer();
  server.listen(config.port, '0.0.0.0', () => log.info('health.listening', { port: config.port }));
  push.startFlusher();
  setInterval(() => browser.reapIdle().catch(() => {}), 60000).unref();

  if (config.selfPingUrl) {
    setInterval(() => { fetch(config.selfPingUrl).catch(() => {}); }, 10 * 60 * 1000).unref();
  }

  log.info('boot', {
    upstream: config.upstreamBase,
    target: config.targetHost || '(unset)',
    relay: config.relayUrl ? 'enabled' : 'off',
    egress: egress.describe(),
    captcha: config.captchaProvider || 'off',
    cookies: jar.size(),
  });

  loop().catch((e) => {
    state.stats.status = 'fatal';
    log.error('fatal', { error: e.message });
    shutdown(1);
  });
}

boot();
