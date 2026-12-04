'use strict';

const tls = require('tls');
const config = require('./config');

// Chrome 130 order. Node cannot reorder extensions, but cipher/sigalg/curve
// parity removes the cheapest datacenter fingerprint tells.
const CIPHERS = [
  'TLS_AES_128_GCM_SHA256',
  'TLS_AES_256_GCM_SHA384',
  'TLS_CHACHA20_POLY1305_SHA256',
  'ECDHE-ECDSA-AES128-GCM-SHA256',
  'ECDHE-RSA-AES128-GCM-SHA256',
  'ECDHE-ECDSA-AES256-GCM-SHA384',
  'ECDHE-RSA-AES256-GCM-SHA384',
  'ECDHE-ECDSA-CHACHA20-POLY1305',
  'ECDHE-RSA-CHACHA20-POLY1305',
  'ECDHE-RSA-AES128-SHA',
  'ECDHE-RSA-AES256-SHA',
  'AES128-GCM-SHA256',
  'AES256-GCM-SHA384',
  'AES128-SHA',
  'AES256-SHA',
].join(':');

const SIGALGS = [
  'ecdsa_secp256r1_sha256',
  'rsa_pss_rsae_sha256',
  'rsa_pkcs1_sha256',
  'ecdsa_secp384r1_sha384',
  'rsa_pss_rsae_sha384',
  'rsa_pkcs1_sha384',
  'rsa_pss_rsae_sha512',
  'rsa_pkcs1_sha512',
].join(':');

function chromeConnect(opts, callback) {
  let settled = false;
  const done = (err, socket) => {
    if (settled) return;
    settled = true;
    callback(err, socket);
  };

  const socket = tls.connect({
    host: opts.hostname,
    port: Number(opts.port) || 443,
    servername: opts.servername || opts.hostname,
    ALPNProtocols: ['http/1.1'],
    ciphers: CIPHERS,
    sigalgs: SIGALGS,
    ecdhCurve: 'X25519:P-256:P-384',
    minVersion: 'TLSv1.2',
    maxVersion: 'TLSv1.3',
    rejectUnauthorized: config.rejectUnauthorized,
    session: opts.session,
  });

  socket.setNoDelay(true);
  socket.setKeepAlive(true, 30000);
  socket.once('secureConnect', () => done(null, socket));
  socket.once('error', (err) => {
    socket.destroy();
    done(err);
  });
}

module.exports = { chromeConnect };