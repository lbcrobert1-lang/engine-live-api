'use strict';

const http = require('http');

const config = require('./config');
const state = require('./state');
const egress = require('./proxy');
const browser = require('./browser');
const { jar } = require('./http');

function allowed(url) {
  return !config.healthToken || url.searchParams.get('token') === config.healthToken;
}

function json(res, code, body) {
  const buf = Buffer.from(JSON.stringify(body, null, 2));
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': buf.length,
    'access-control-allow-origin': config.corsOrigin,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(buf);
}

function metrics() {
  const s = state.snapshot();
  const fresh = s.lastSuccessAt && Date.now() - Date.parse(s.lastSuccessAt) < config.pollIntervalMs * 3;
  const lines = [
    '# TYPE engine_uptime_seconds gauge',
    `engine_uptime_seconds ${s.uptimeSeconds}`,
    '# TYPE engine_units gauge',
    `engine_units ${s.units}`,
    '# TYPE engine_ready gauge',
    `engine_ready ${fresh ? 1 : 0}`,
    '# TYPE engine_cookies gauge',
    `engine_cookies ${jar.size()}`,
  ];
  for (const [k, v] of Object.entries(s.counters)) {
    lines.push(`engine_${k.replace(/[^a-z0-9]+/gi, '_').toLowerCase()} ${v}`);
  }
  return lines.join('\n') + '\n';
}

function createServer() {
  return http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-origin': config.corsOrigin,
        'access-control-allow-methods': 'GET, POST, OPTIONS',
        'access-control-allow-headers': 'content-type, authorization',
        'access-control-max-age': '86400',
      });
      return res.end();
    }

    if (p === '/live') return json(res, 200, { live: true, uptimeSeconds: Math.round(process.uptime()) });
    if (!allowed(url)) return json(res, 401, { error: 'unauthorized' });

    if (p === '/metrics') {
      const body = Buffer.from(metrics());
      res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4', 'content-length': body.length, 'access-control-allow-origin': config.corsOrigin });
      return res.end(body);
    }

    if (p === '/egress') return json(res, 200, { egress: egress.describe(), cookies: jar.size(), browserOpen: browser.isOpen() });

    if (p === '/challenge' && req.method === 'POST') {
      browser.harvestCookies().then((ok) => json(res, ok ? 200 : 502, { cleared: ok, cookies: jar.size() }));
      return;
    }

    if (p === '/' || p === '/health' || p === '/status') {
      const s = state.snapshot();
      const fresh = Boolean(s.lastSuccessAt && Date.now() - Date.parse(s.lastSuccessAt) < config.pollIntervalMs * 3);
      return json(res, p === '/health' && s.status === 'fatal' ? 503 : 200, {
        app: 'transit-telemetry-cloud-relay',
        version: '4.0.0',
        ready: fresh,
        egress: egress.describe(),
        cookies: jar.size(),
        relay: Boolean(config.relayUrl),
        ...s,
      });
    }

    if (p === '/ready') {
      const s = state.snapshot();
      const fresh = Boolean(s.lastSuccessAt && Date.now() - Date.parse(s.lastSuccessAt) < config.pollIntervalMs * 3);
      return json(res, fresh ? 200 : 503, { ready: fresh });
    }

    return json(res, 404, { error: 'not_found' });
  });
}

module.exports = { createServer };