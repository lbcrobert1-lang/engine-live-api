'use strict';

const fs = require('fs');
const { chromium } = require('playwright');

const config = require('./config');
const log = require('./logger');
const state = require('./state');
const egress = require('./proxy');
const captcha = require('./captcha');
const { jar } = require('./http');
const { INIT, ARGS } = require('./stealth');

let context = null;
let launching = null;
let lastUsed = 0;

async function launch() {
  if (context) return context;
  if (launching) return launching;

  launching = (async () => {
    fs.mkdirSync(config.profileDir, { recursive: true });
    const opts = {
      headless: true,
      args: ARGS,
      viewport: { width: 1366, height: 768 },
      locale: 'en-US',
      timezoneId: 'Asia/Karachi',
      userAgent: config.userAgent,
      deviceScaleFactor: 1,
      isMobile: false,
      hasTouch: false,
      colorScheme: 'light',
      ignoreHTTPSErrors: !config.rejectUnauthorized,
      proxy: egress.browserProxy(),
    };

    try {
      context = await chromium.launchPersistentContext(config.profileDir, opts);
    } catch (e) {
      if (/Executable doesn't exist/i.test(e.message || '') && process.platform === 'win32') {
        log.warn('browser.channel_fallback');
        context = await chromium.launchPersistentContext(config.profileDir, { ...opts, channel: 'chrome' });
      } else {
        throw e;
      }
    }

    await context.addInitScript({ content: INIT });
    await context.route('**/*', (route) => {
      const type = route.request().resourceType();
      if (type === 'image' || type === 'media' || type === 'font') return route.abort();
      return route.continue();
    });

    context.on('close', () => { context = null; });
    log.info('browser.launched', { egress: egress.describe().id });
    return context;
  })();

  try {
    return await launching;
  } finally {
    launching = null;
  }
}

async function close() {
  if (!context) return;
  const ctx = context;
  context = null;
  await ctx.close().catch(() => {});
}

async function reapIdle() {
  if (!context) return;
  if (Date.now() - lastUsed > config.browserIdleMs) {
    log.info('browser.idle_close');
    await close();
  }
}

function syncCookies(cookies) {
  if (!cookies || !cookies.length) return;
  jar.absorbAll(cookies);
  state.gauge('jar.size', jar.size());
}

async function clickWidget(page) {
  const selectors = [
    'iframe[src*="challenges.cloudflare.com"]',
    '#cf-turnstile iframe',
    '.cf-turnstile iframe',
    '#challenge-stage iframe',
  ];
  for (const sel of selectors) {
    const el = await page.$(sel);
    if (!el) continue;
    const box = await el.boundingBox();
    if (!box || box.width < 20) continue;
    const x = box.x + Math.min(30, box.width / 2);
    const y = box.y + box.height / 2;
    await page.mouse.move(x - 40, y - 25, { steps: 8 });
    await page.waitForTimeout(120 + Math.random() * 180);
    await page.mouse.move(x, y, { steps: 12 });
    await page.mouse.down();
    await page.waitForTimeout(60 + Math.random() * 90);
    await page.mouse.up();
    state.inc('challenge.click');
    log.info('challenge.widget_clicked');
    return true;
  }
  return false;
}

async function injectToken(page, token) {
  await page.evaluate((t) => {
    let el = document.querySelector('input[name="cf-turnstile-response"]');
    if (!el) {
      el = document.createElement('input');
      el.type = 'hidden';
      el.name = 'cf-turnstile-response';
      document.body.appendChild(el);
    }
    el.value = t;

    const holder = document.querySelector('[data-callback]');
    const cbName = holder && holder.getAttribute('data-callback');
    if (cbName && typeof window[cbName] === 'function') {
      try { window[cbName](t); } catch (e) {}
    }
    try {
      if (window.turnstile && window.turnstile.getResponse) {
        const orig = window.turnstile.getResponse.bind(window.turnstile);
        window.turnstile.getResponse = () => t || orig();
      }
    } catch (e) {}
  }, token);
  state.inc('challenge.token_injected');
}

async function probe(page) {
  return page.evaluate(() => {
    const frame = document.querySelector('iframe[src*="challenges.cloudflare.com"]');
    const sitekeyHolder = document.querySelector('[data-sitekey]');
    let sitekey = sitekeyHolder && sitekeyHolder.getAttribute('data-sitekey');
    if (!sitekey && frame) {
      const m = (frame.getAttribute('src') || '').match(/0x[0-9A-Za-z_-]{20,}/);
      if (m) sitekey = m[0];
    }
    return {
      title: document.title,
      challenged: Boolean(
        frame ||
        document.querySelector('#challenge-stage, #cf-challenge-running, .cf-turnstile, #turnstile-wrapper') ||
        /just a moment|attention required|checking your browser/i.test(document.title)
      ),
      ready: Boolean(document.querySelector('#initialRides, [data-ride], .train-card, main, #app')),
      sitekey: sitekey || null,
    };
  });
}

async function passChallenge(page, url) {
  const deadline = Date.now() + config.challengeTimeoutMs;
  let clicked = false;
  let clickedAt = 0;
  let solverFired = false;

  while (Date.now() < deadline) {
    const cookies = await context.cookies(config.upstreamBase);
    syncCookies(cookies);
    if (cookies.some((c) => c.name === 'cf_clearance')) {
      state.inc('challenge.cleared');
      return true;
    }

    let info;
    try {
      info = await probe(page);
    } catch {
      await page.waitForTimeout(1200);
      continue;
    }

    if (info.ready && !info.challenged) return true;

    if (info.challenged && !clicked) {
      clicked = await clickWidget(page);
      clickedAt = Date.now();
    }

    if (info.challenged && clicked && !solverFired && info.sitekey && Date.now() - clickedAt > 10000) {
      solverFired = true;
      const token = await captcha.solve(url, info.sitekey);
      if (token) {
        await injectToken(page, token);
        await page.waitForTimeout(3000);
        await page.reload({ waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
      }
    }

    await page.waitForTimeout(1500);
  }

  state.inc('challenge.timeout');
  return false;
}

async function openTrains() {
  const ctx = await launch();
  lastUsed = Date.now();
  const page = await ctx.newPage();
  page.setDefaultTimeout(45000);
  page.setDefaultNavigationTimeout(45000);

  const url = config.upstreamBase + '/trains';
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });

  const ok = await passChallenge(page, url);
  if (!ok) {
    log.warn('challenge.unresolved', { egress: egress.describe().id });
    if (egress.rotate()) {
      await close();
      return null;
    }
  }
  syncCookies(await ctx.cookies(config.upstreamBase));
  return page;
}

async function harvestCookies() {
  try {
    const page = await openTrains();
    if (page) await page.close().catch(() => {});
    return true;
  } catch (e) {
    log.warn('browser.harvest_failed', { error: e.message });
    return false;
  }
}

async function streamOnce() {
  let page = null;
  try {
    page = await openTrains();
    if (!page) return { ok: false, reason: 'challenge_unresolved' };

    const result = await page.evaluate(async (windowMs) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), windowMs);
      try {
        const res = await fetch('/api/stream', {
          signal: controller.signal,
          headers: { accept: 'text/event-stream, */*', 'cache-control': 'no-cache' },
        });
        if (!res.ok) return { error: 'HTTP_' + res.status };
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        const t0 = Date.now();
        while (Date.now() - t0 < windowMs - 1000) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const m = buffer.match(/event: rides:snapshot\r?\ndata: (.+?)\r?\n/);
          if (m) {
            try { await reader.cancel(); } catch (e) {}
            return { data: JSON.parse(m[1].trim()) };
          }
        }
        try { await reader.cancel(); } catch (e) {}
        return { error: 'no_snapshot_event' };
      } catch (e) {
        return { error: e.message };
      } finally {
        clearTimeout(timer);
      }
    }, config.streamWindowMs);

    if (result.error) return { ok: false, reason: result.error };
    if (!Array.isArray(result.data) || !result.data.length) return { ok: false, reason: 'empty_snapshot' };
    return { ok: true, data: result.data };
  } catch (e) {
    return { ok: false, reason: 'EXC:' + e.message };
  } finally {
    if (page) await page.close().catch(() => {});
    lastUsed = Date.now();
  }
}

module.exports = { harvestCookies, streamOnce, close, reapIdle, isOpen: () => Boolean(context) };