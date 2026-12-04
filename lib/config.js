'use strict';

const fs = require('fs');
const path = require('path');

function loadDotEnv() {
  try {
    const file = path.join(process.cwd(), '.env');
    if (!fs.existsSync(file)) return;
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)$/);
      if (!m) continue;
      let v = m[2].trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      if (process.env[m[1]] === undefined) process.env[m[1]] = v;
    }
  } catch { /* ignore */ }
}
loadDotEnv();

function int(name, def, min = 0, max = Number.MAX_SAFE_INTEGER) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return def;
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
}

function bool(name, def) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return def;
  return /^(1|true|yes|on)$/i.test(raw.trim());
}

const trimUrl = (v) => (v || '').trim().replace(/\/+$/, '');
const list = (v) => (v || '').split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);

const UPSTREAM = trimUrl(process.env.UPSTREAM_BASE) || 'https://paktrainlive.com';
const TARGET = trimUrl(process.env.TARGET_HOST);
const TOKEN = (process.env.SYNC_TOKEN || '').trim();

const stateDir = path.resolve(process.env.STATE_DIR || './.state');

const config = Object.freeze({
  upstreamBase: UPSTREAM,
  targetHost: TARGET,
  syncToken: TOKEN,

  pushStreamUrl: (process.env.PUSH_STREAM_URL || '').trim() ||
    (TARGET && TOKEN ? `${TARGET}/api/push_stream.php?token=${encodeURIComponent(TOKEN)}` : ''),
  push7DayUrl: (process.env.PUSH_7DAY_URL || '').trim() ||
    (TARGET && TOKEN ? `${TARGET}/api/push_7day.php?token=${encodeURIComponent(TOKEN)}` : ''),

  relayUrl: trimUrl(process.env.RELAY_URL),
  relaySecret: (process.env.RELAY_SECRET || '').trim(),

  proxyPool: list(process.env.PROXY_URL || process.env.PROXY_POOL || ''),
  ipCooldownMs: int('IP_COOLDOWN_MS', 1800000, 60000, 86400000),
  ipFailThreshold: int('IP_FAIL_THRESHOLD', 3, 1, 10),

  captchaProvider: (process.env.CAPTCHA_PROVIDER || '').trim().toLowerCase(),
  captchaKey: (process.env.CAPTCHA_KEY || '').trim(),
  challengeTimeoutMs: int('CHALLENGE_TIMEOUT_MS', 90000, 20000, 240000),

  port: int('PORT', 7860, 1, 65535),
  pollIntervalMs: int('POLL_INTERVAL_MS', 12000, 3000, 300000),
  jitterMs: int('POLL_JITTER_MS', 1800, 0, 30000),
  streamWindowMs: int('STREAM_WINDOW_MS', 12000, 4000, 40000),
  durationSeconds: int('SYNC_DURATION_SECONDS', 0, 0, 86400 * 30),
  runOnce: process.argv.includes('--once'),

  httpFailureThreshold: int('HTTP_FAILURE_THRESHOLD', 2, 1, 20),
  browserSuccessThreshold: int('BROWSER_SUCCESS_THRESHOLD', 3, 1, 20),
  browserMaxSessionMs: int('BROWSER_MAX_SESSION_MS', 900000, 60000, 3600000),
  browserIdleMs: int('BROWSER_IDLE_MS', 600000, 60000, 3600000),
  browserWarmupMs: int('BROWSER_WARMUP_MS', 4000, 1500, 20000),
  cookieHarvestCooldownMs: int('COOKIE_HARVEST_COOLDOWN_MS', 240000, 30000, 3600000),

  maxHttpAttempts: int('MAX_HTTP_ATTEMPTS', 4, 1, 8),
  connectTimeoutMs: int('CONNECT_TIMEOUT_MS', 8000, 2000, 30000),
  headersTimeoutMs: int('HEADERS_TIMEOUT_MS', 15000, 3000, 60000),
  bodyTimeoutMs: int('BODY_TIMEOUT_MS', 25000, 3000, 120000),
  maxPayloadBytes: int('MAX_PAYLOAD_BYTES', 12 * 1024 * 1024, 262144, 64 * 1024 * 1024),

  userAgent: (process.env.USER_AGENT || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36').trim(),
  cookieSeed: (process.env.CF_COOKIE || '').trim(),
  rejectUnauthorized: bool('TLS_REJECT_UNAUTHORIZED', true),
  tlsImpersonate: bool('TLS_IMPERSONATE', true),

  stateDir,
  cookieFile: path.join(stateDir, 'cookies.json'),
  delaysCacheFile: path.join(stateDir, '7day.json'),
  spoolDir: path.join(stateDir, 'spool'),
  profileDir: path.join(stateDir, 'profile'),

  sevenDayRefreshMs: int('SEVEN_DAY_REFRESH_MS', 1800000, 300000, 86400000),
  sevenDayConcurrency: int('SEVEN_DAY_CONCURRENCY', 3, 1, 8),
  sevenDayTimeoutMs: int('SEVEN_DAY_TIMEOUT_MS', 9000, 2000, 30000),

  hmacSecret: (process.env.PUSH_HMAC_SECRET || '').trim(),
  healthToken: (process.env.HEALTH_TOKEN || '').trim(),
  corsOrigin: (process.env.CORS_ORIGIN || '*').trim(),
  selfPingUrl: trimUrl(process.env.SELF_PING_URL),
  logLevel: (process.env.LOG_LEVEL || 'info').toLowerCase(),
  logPretty: bool('LOG_PRETTY', Boolean(process.stdout.isTTY)),
});

module.exports = config;