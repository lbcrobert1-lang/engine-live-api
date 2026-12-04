'use strict';

// Runs before any page script. Keeps the automation surface close to a stock
// Chrome install so managed-challenge scoring stays high.
const INIT = `(() => {
  const def = (obj, prop, get) => {
    try { Object.defineProperty(obj, prop, { get, configurable: true, enumerable: true }); } catch (e) {}
  };

  def(Navigator.prototype, 'webdriver', () => undefined);
  def(Navigator.prototype, 'hardwareConcurrency', () => 8);
  def(Navigator.prototype, 'deviceMemory', () => 8);
  def(Navigator.prototype, 'platform', () => 'Win32');
  def(Navigator.prototype, 'languages', () => ['en-US', 'en']);
  def(Navigator.prototype, 'vendor', () => 'Google Inc.');

  if (!window.chrome) window.chrome = {};
  window.chrome.runtime = window.chrome.runtime || {};
  window.chrome.app = window.chrome.app || { isInstalled: false, InstallState: { DISABLED: 'disabled', INSTALLED: 'installed', NOT_INSTALLED: 'not_installed' }, RunningState: { CANNOT_RUN: 'cannot_run', READY_TO_RUN: 'ready_to_run', RUNNING: 'running' } };
  window.chrome.csi = window.chrome.csi || (() => ({ onloadT: Date.now(), startE: Date.now(), pageT: 1000, tran: 15 }));
  window.chrome.loadTimes = window.chrome.loadTimes || (() => ({ requestTime: 0, startLoadTime: 0, commitLoadTime: 0, finishDocumentLoadTime: 0, finishLoadTime: 0, firstPaintTime: 0, firstPaintAfterLoadTime: 0, navigationType: 'Other', wasFetchedViaSpdy: true, wasNpnNegotiated: true, npnNegotiatedProtocol: 'h2', wasAlternateProtocolAvailable: false, connectionInfo: 'h2' }));

  const origGetParameter = WebGLRenderingContext.prototype.getParameter;
  WebGLRenderingContext.prototype.getParameter = function (p) {
    if (p === 37445) return 'Google Inc. (NVIDIA)';
    if (p === 37446) return 'ANGLE (NVIDIA, NVIDIA GeForce GTX 1660 Direct3D11 vs_5_0 ps_5_0, D3D11)';
    return origGetParameter.call(this, p);
  };
  if (window.WebGL2RenderingContext) {
    const orig2 = WebGL2RenderingContext.prototype.getParameter;
    WebGL2RenderingContext.prototype.getParameter = function (p) {
      if (p === 37445) return 'Google Inc. (NVIDIA)';
      if (p === 37446) return 'ANGLE (NVIDIA, NVIDIA GeForce GTX 1660 Direct3D11 vs_5_0 ps_5_0, D3D11)';
      return orig2.call(this, p);
    };
  }

  const origQuery = window.navigator.permissions && window.navigator.permissions.query;
  if (origQuery) {
    window.navigator.permissions.query = (params) =>
      params && params.name === 'notifications'
        ? Promise.resolve({ state: Notification.permission, onchange: null })
        : origQuery.call(window.navigator.permissions, params);
  }

  const patched = [window.chrome.loadTimes, window.chrome.csi, WebGLRenderingContext.prototype.getParameter];
  for (const fn of patched) {
    try { Object.defineProperty(fn, 'toString', { value: Function.prototype.toString.bind(fn), configurable: true }); } catch (e) {}
  }
})();`;

const ARGS = [
  '--no-sandbox',
  '--disable-setuid-sandbox',
  '--disable-dev-shm-usage',
  '--disable-blink-features=AutomationControlled',
  '--disable-features=IsolateOrigins,site-per-process,TranslateUI',
  '--use-gl=angle',
  '--use-angle=swiftshader-webgl',
  '--window-size=1366,768',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
  '--metrics-recording-only',
];

module.exports = { INIT, ARGS };