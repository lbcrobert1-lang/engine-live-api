'use strict';

const fs = require('fs');
const path = require('path');

const config = require('./config');
const log = require('./logger');
const state = require('./state');
const { browserHeaders, fetchWithRetry, streamRequest, looksLikeChallenge, sleep } = require('./http');
const relay = require('./relay');

let delaysCache = null;

function loadDelays() {
  if (delaysCache) return delaysCache;
  try {
    if (fs.existsSync(config.delaysCacheFile)) delaysCache = JSON.parse(fs.readFileSync(config.delaysCacheFile, 'utf8'));
  } catch { /* ignore */ }
  if (!delaysCache) {
    try {
      const seed = path.join(__dirname, '..', 'train7DayDelays.json');
      if (fs.existsSync(seed)) delaysCache = JSON.parse(fs.readFileSync(seed, 'utf8'));
    } catch { /* ignore */ }
  }
  delaysCache = delaysCache || {};
  return delaysCache;
}

function saveDelays() {
  try {
    fs.mkdirSync(path.dirname(config.delaysCacheFile), { recursive: true });
    fs.writeFileSync(config.delaysCacheFile, JSON.stringify(delaysCache || {}));
  } catch { /* ignore */ }
}

function extractInitialRides(html) {
  if (!html || typeof html !== 'string') return null;
  const candidates = [html];
  if (html.includes('\\"initialRides\\":[')) candidates.push(html.replace(/\\"/g, '"'));

  for (const text of candidates) {
    const marker = '"initialRides":[';
    let pos = text.indexOf(marker);
    while (pos !== -1) {
      const start = pos + marker.length;
      let depth = 0;
      let inString = false;
      let escape = false;
      let end = -1;
      for (let i = start; i < text.length; i++) {
        const ch = text[i];
        if (inString) {
          if (escape) escape = false;
          else if (ch === '\\') escape = true;
          else if (ch === '"') inString = false;
          continue;
        }
        if (ch === '"') inString = true;
        else if (ch === '[') depth++;
        else if (ch === ']') {
          depth--;
          if (depth === 0) { end = i + 1; break; }
        }
      }
      if (end > start) {
        try {
          const parsed = JSON.parse(text.slice(start, end));
          if (Array.isArray(parsed) && parsed.length) return parsed;
        } catch { /* next */ }
      }
      pos = text.indexOf(marker, pos + marker.length);
    }
  }
  return null;
}

function sseHeaders() {
  return browserHeaders({
    accept: 'text/event-stream, */*',
    'sec-fetch-dest': 'empty',
    'sec-fetch-mode': 'cors',
    'sec-fetch-site': 'same-origin',
    'accept-encoding': 'identity',
    referer: config.upstreamBase + '/trains',
  });
}

async function fetchStreamSnapshot() {
  try {
    const res = await streamRequest(config.upstreamBase + '/api/stream', {
      headers: sseHeaders(),
      timeoutMs: config.streamWindowMs,
      stopWhen: (t) => /event: rides:snapshot\r?\ndata: .+\r?\n/.test(t),
    });
    if (res.status !== 200) {
      return { ok: false, status: res.status, reason: `HTTP_${res.status}`, challenge: looksLikeChallenge(res.status, res.headers, res.text) };
    }
    const m = res.text.match(/event: rides:snapshot\r?\ndata: (.+?)\r?\n/);
    if (!m) return { ok: false, reason: 'no_snapshot_event' };
    let data;
    try { data = JSON.parse(m[1].trim()); } catch { return { ok: false, reason: 'bad_json' }; }
    if (!Array.isArray(data) || !data.length) return { ok: false, reason: 'empty_snapshot' };
    return { ok: true, data };
  } catch (e) {
    return { ok: false, reason: `EXC:${e.message}` };
  }
}

async function fetchSsrSnapshot() {
  try {
    const res = await fetchWithRetry(config.upstreamBase + '/trains', { headers: browserHeaders(), timeoutMs: config.headersTimeoutMs });
    if (res.status !== 200) return { ok: false, status: res.status, reason: `HTTP_${res.status}`, challenge: looksLikeChallenge(res.status, res.headers, res.text) };
    if (looksLikeChallenge(res.status, res.headers, res.text)) return { ok: false, status: res.status, reason: 'challenge', challenge: true };
    const rides = extractInitialRides(res.text);
    if (!rides) return { ok: false, reason: 'no_initialRides' };
    return { ok: true, data: rides };
  } catch (e) {
    return { ok: false, reason: `EXC:${e.message}` };
  }
}

const DELAY_RE = /<p[^>]*>([0-9.]+[mh]?\s*(?:late|early)?|On time)<\/p>\s*<p[^>]*>7-day avg delay<\/p>/i;
const SLUG_RE = /\/trains\/([a-z0-9-]+)/g;

async function refreshDelays() {
  const started = Date.now();
  try {
    const dir = await fetchWithRetry(config.upstreamBase + '/trains', { headers: browserHeaders(), timeoutMs: config.headersTimeoutMs });
    if (dir.status !== 200) return { updated: 0, skipped: true, status: dir.status };

    const slugs = [...new Set(Array.from(dir.text.matchAll(SLUG_RE)).map((m) => m[1]))];
    if (!slugs.length) return { updated: 0, skipped: true };

    const found = {};
    let cursor = 0;

    const worker = async () => {
      while (cursor < slugs.length) {
        const slug = slugs[cursor++];
        try {
          const res = await fetchWithRetry(`${config.upstreamBase}/trains/${slug}`, {
            headers: browserHeaders({ referer: config.upstreamBase + '/trains' }),
            timeoutMs: config.sevenDayTimeoutMs,
            attempts: 2,
          });
          if (res.status !== 200) continue;
          const m = res.text.match(DELAY_RE);
          if (!m) continue;

          const val = m[1].trim();
          found[slug] = val;
          const suffix = slug.match(/-(?:1up|2dn|\d+up|\d+dn)$/i);
          if (suffix) found[suffix[0].replace('-', '').toLowerCase()] = val;
          const base = slug.replace(/-(?:1up|2dn|\d+up|\d+dn|\d+)$/i, '');
          if (base) {
            if (!found[base]) found[base] = val;
            if (/-1up$/i.test(slug)) found[`${base}-1up`] = val;
            else if (/-2dn$/i.test(slug)) found[`${base}-2dn`] = val;
            else {
              if (!found[`${base}-1up`]) found[`${base}-1up`] = val;
              if (!found[`${base}-2dn`]) found[`${base}-2dn`] = val;
            }
          }
        } catch { /* skip */ }
        await sleep(120 + Math.floor(Math.random() * 280));
      }
    };

    await Promise.all(Array.from({ length: Math.min(config.sevenDayConcurrency, slugs.length) }, worker));

    const count = Object.keys(found).length;
    if (count) {
      delaysCache = { ...loadDelays(), ...found };
      saveDelays();
      state.gauge('delays.keys', Object.keys(delaysCache).length);
      log.info('delays.refreshed', { updated: count, ms: Date.now() - started });
    }
    return { updated: count, ms: Date.now() - started };
  } catch (e) {
    log.warn('delays.failed', { error: e.message });
    return { updated: 0, error: e.message };
  }
}

module.exports = { relay, fetchStreamSnapshot, fetchSsrSnapshot, extractInitialRides, refreshDelays, getDelays: loadDelays };