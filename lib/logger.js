'use strict';

const config = require('./config');

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 99 };
const threshold = LEVELS[config.logLevel] ?? LEVELS.info;

function emit(level, event, fields) {
  if (LEVELS[level] < threshold) return;
  const ts = new Date().toISOString();
  if (config.logPretty) {
    const extra = fields && Object.keys(fields).length ? ' ' + JSON.stringify(fields) : '';
    process.stdout.write(`${ts} ${level.toUpperCase().padEnd(5)} ${event}${extra}\n`);
    return;
  }
  process.stdout.write(JSON.stringify({ ts, level, event, ...fields }) + '\n');
}

module.exports = {
  debug: (e, f) => emit('debug', e, f),
  info: (e, f) => emit('info', e, f),
  warn: (e, f) => emit('warn', e, f),
  error: (e, f) => emit('error', e, f),
};