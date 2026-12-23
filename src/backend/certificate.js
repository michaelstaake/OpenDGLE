'use strict';
// Makes the self-signed certificate that remote access is served with. Node can
// sign but not build certificates, so the little DER needed is written out here.

const crypto = require('node:crypto');
const net = require('node:net');

const DAY_MS = 24 * 3600 * 1000;
const VALID_DAYS = 800; // Apple systems refuse certificates that last longer than 825 days
const RENEW_DAYS = 30;

function der(tag, ...parts) {
  const body = Buffer.concat(parts);
  let len;
  if (body.length < 0x80) len = Buffer.from([body.length]);
  else if (body.length < 0x100) len = Buffer.from([0x81, body.length]);
  else len = Buffer.from([0x82, body.length >> 8, body.length & 0xff]);
  return Buffer.concat([Buffer.from([tag]), len, body]);
}
const seq = (...parts) => der(0x30, ...parts);
const octets = (buf) => der(0x04, buf);
const bits = (buf, unused = 0) => der(0x03, Buffer.from([unused]), buf);
const TRUE = der(0x01, Buffer.from([0xff]));

function oid(text) {
  const [a, b, ...rest] = text.split('.').map(Number);
  const bytes = [a * 40 + b];
  for (const n of rest) {
    const group = [n & 0x7f];
    for (let v = n >>> 7; v; v >>>= 7) group.unshift((v & 0x7f) | 0x80);
    bytes.push(...group);
  }
  return der(0x06, Buffer.from(bytes));
}

const utcTime = (ms) => der(0x17, Buffer.from(`${new Date(ms).toISOString().slice(2, 19).replace(/[-:T]/g, '')}Z`));

/** names: host names and IPv4 addresses the certificate is for. Returns { key, cert } as PEM. */
function createCertificate(names, now = Date.now()) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const algorithm = seq(oid('1.2.840.10045.4.3.2')); // ecdsa-with-SHA256
  const name = seq(der(0x31, seq(oid('2.5.4.3'), der(0x0c, Buffer.from('OpenDGLE')))));
  const serial = crypto.randomBytes(16);
  serial[0] = (serial[0] & 0x7f) | 0x40; // positive, no leading zeros
  const altNames = names.map((n) => (net.isIPv4(n)
    ? der(0x87, Buffer.from(n.split('.').map(Number)))
    : der(0x82, Buffer.from(n, 'latin1'))));
  const extensions = seq(
    seq(oid('2.5.29.19'), TRUE, octets(seq())), // not a certificate authority
    seq(oid('2.5.29.15'), TRUE, octets(bits(Buffer.from([0x80]), 7))), // digital signature
    seq(oid('2.5.29.37'), octets(seq(oid('1.3.6.1.5.5.7.3.1')))), // server authentication
    seq(oid('2.5.29.17'), octets(seq(...altNames))),
  );
  const body = seq(
    der(0xa0, der(0x02, Buffer.from([2]))), // version 3
    der(0x02, serial),
    algorithm,
    name,
    seq(utcTime(now - DAY_MS), utcTime(now + (VALID_DAYS - 1) * DAY_MS)),
    name,
    publicKey.export({ type: 'spki', format: 'der' }),
    der(0xa3, extensions),
  );
  const cert = seq(body, algorithm, bits(crypto.sign('sha256', body, privateKey)));
  return {
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    cert: `-----BEGIN CERTIFICATE-----\n${cert.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`,
  };
}

/** Whether a stored { key, cert } can still be used. */
function isUsable(pair, now = Date.now()) {
  try {
    const cert = new crypto.X509Certificate(pair.cert);
    return cert.checkPrivateKey(crypto.createPrivateKey(pair.key))
      && Date.parse(cert.validTo) - now > RENEW_DAYS * DAY_MS;
  } catch {
    return false;
  }
}

const fingerprint = (pair) => new crypto.X509Certificate(pair.cert).fingerprint256;

module.exports = { createCertificate, isUsable, fingerprint };
