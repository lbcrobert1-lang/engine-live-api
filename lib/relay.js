'use strict';

const config = require('./config');
const log = require('./logger');
const state = require('./state');

async function call(path) {
  const res = await fetch(`${config.relayUrl}${path}`, {
    headers: { 'x-relay-key': config.relaySecret, accept: 'application/json' },
    signal: AbortSignal.timeout(15000),
  });
  state.inc(`relay.${res.status}`);
  if (!res.ok) return { ok: false, status: res.status, reason: `HTTP_${res.status}` };
  return { ok: true, body: await res.json() };
}

async function snapshot() {
  if (!config.relayUrl) return { ok: false, reason: 'unconfigured' };
  try {
    const r = await call('/snapshot');
    if (!r.ok) return r;
    if (!Array.isArray(r.body.data) || !r.body.data.length) return { ok: false, reason: 'empty' };
    return { ok: true, data: r.body.data, via: r.body.via || 'worker' };
  } catch (e) {
    log.warn('relay.failed', { error: e.message });
    return { ok: false, reason: `EXC:${e.message}` };
  }
}

module.exports = { snapshot, enabled: () => Boolean(config.relayUrl && config.relaySecret) };