'use strict';

const config = require('./config');
const log = require('./logger');

const pool = config.proxyPool.map((url, i) => ({
  id: `egress-${i + 1}`,
  url,
  fails: 0,
  cooldownUntil: 0,
  lastUsed: 0,
}));

let active = 0;

function available() {
  return pool.filter((p) => p.cooldownUntil < Date.now());
}

function current() {
  if (!pool.length) return null;
  const live = available();
  if (!live.length) {
    const soonest = pool.reduce((a, b) => (a.cooldownUntil < b.cooldownUntil ? a : b));
    return soonest;
  }
  if (!live.includes(pool[active])) active = pool.indexOf(live[0]);
  return pool[active];
}

function report(success) {
  const p = current();
  if (!p) return;
  p.lastUsed = Date.now();
  if (success) {
    p.fails = 0;
    return;
  }
  p.fails += 1;
  if (p.fails >= config.ipFailThreshold) {
    p.cooldownUntil = Date.now() + config.ipCooldownMs;
    p.fails = 0;
    log.warn('egress.cooled', { id: p.id, cooldownMs: config.ipCooldownMs });
  }
}

function rotate() {
  if (pool.length < 2) return false;
  for (let i = 1; i <= pool.length; i++) {
    const idx = (active + i) % pool.length;
    if (pool[idx].cooldownUntil < Date.now()) {
      active = idx;
      log.warn('egress.rotated', { id: pool[idx].id });
      return true;
    }
  }
  return false;
}

function redact(url) {
  try {
    const u = new URL(url);
    if (u.password) u.password = '***';
    return u.toString();
  } catch {
    return 'invalid';
  }
}

function describe() {
  const p = current();
  return p ? { id: p.id, url: redact(p.url), pool: pool.length, live: available().length } : { id: 'direct', pool: 0, live: 0 };
}

function browserProxy() {
  const p = current();
  if (!p) return undefined;
  try {
    const u = new URL(p.url);
    return {
      server: `${u.protocol}//${u.hostname}:${u.port || 80}`,
      username: decodeURIComponent(u.username || ''),
      password: decodeURIComponent(u.password || ''),
    };
  } catch {
    return undefined;
  }
}

module.exports = { current, report, rotate, describe, browserProxy, has: () => pool.length > 0 };