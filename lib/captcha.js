'use strict';

const config = require('./config');
const log = require('./logger');
const state = require('./state');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function post(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  return res.json();
}

async function capsolver(url, sitekey) {
  const created = await post('https://api.capsolver.com/createTask', {
    clientKey: config.captchaKey,
    task: { type: 'AntiTurnstileTaskProxyLess', websiteURL: url, websiteKey: sitekey },
  });
  if (created.errorId) throw new Error(created.errorDescription || created.errorCode);
  const taskId = created.taskId;

  for (let i = 0; i < 40; i++) {
    await sleep(2500);
    const res = await post('https://api.capsolver.com/getTaskResult', { clientKey: config.captchaKey, taskId });
    if (res.status === 'ready') return res.solution.token || res.solution.gRecaptchaResponse || null;
    if (res.errorId) throw new Error(res.errorDescription || res.errorCode);
  }
  return null;
}

async function twocaptcha(url, sitekey) {
  const create = await fetch(
    `https://2captcha.com/in.php?key=${encodeURIComponent(config.captchaKey)}&method=turnstile&sitekey=${encodeURIComponent(sitekey)}&pageurl=${encodeURIComponent(url)}&json=1`,
    { signal: AbortSignal.timeout(20000) }
  ).then((r) => r.json());
  if (create.status !== 1) throw new Error(create.request || 'create_failed');

  for (let i = 0; i < 40; i++) {
    await sleep(4000);
    const res = await fetch(
      `https://2captcha.com/res.php?key=${encodeURIComponent(config.captchaKey)}&action=get&id=${create.request}&json=1`,
      { signal: AbortSignal.timeout(20000) }
    ).then((r) => r.json());
    if (res.status === 1) return res.request;
  }
  return null;
}

async function solve(url, sitekey) {
  if (!config.captchaKey || !config.captchaProvider || !sitekey) return null;
  state.inc('captcha.request');
  log.info('captcha.solving', { provider: config.captchaProvider, sitekey: sitekey.slice(0, 12) });
  try {
    const token = config.captchaProvider === '2captcha' ? await twocaptcha(url, sitekey) : await capsolver(url, sitekey);
    if (token) {
      state.inc('captcha.solved');
      log.info('captcha.solved', { provider: config.captchaProvider });
      return token;
    }
    state.inc('captcha.empty');
  } catch (e) {
    state.inc('captcha.error');
    log.warn('captcha.failed', { error: e.message });
  }
  return null;
}

module.exports = { solve };