'use strict';

const stats = {
  status: 'initializing',
  mode: 'booting',
  startedAt: new Date().toISOString(),
  lastSuccessAt: null,
  lastSuccessSource: null,
  lastAttemptAt: null,
  lastError: null,
  consecutiveHttpFailures: 0,
  totalPushes: 0,
  totalFailures: 0,
  units: 0,
  moving: 0,
  idle: 0,
  cookies: 0,
};

const counters = Object.create(null);
const gauges = Object.create(null);

function inc(name, n = 1) { counters[name] = (counters[name] || 0) + n; }
function gauge(name, v) { gauges[name] = v; }
function snapshot() {
  return { ...stats, uptimeSeconds: Math.round(process.uptime()), counters: { ...counters }, gauges: { ...gauges } };
}

module.exports = { stats, inc, gauge, snapshot };