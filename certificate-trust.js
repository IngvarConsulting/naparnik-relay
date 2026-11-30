import { randomUUID, X509Certificate } from 'node:crypto';
import https from 'node:https';
import { Readable } from 'node:stream';
import tls from 'node:tls';
import { Fault } from './bridge.js';

const host = 'code.1c.ai';
const origin = 'https://' + host;
const untrusted = new Set(['SELF_SIGNED_CERT_IN_CHAIN', 'DEPTH_ZERO_SELF_SIGNED_CERT']);
const chainError = error => untrusted.has(error?.cause?.code ?? error?.code);
const anchorErrors = new Set([...untrusted, 'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'CERT_UNTRUSTED', 'CERT_SIGNATURE_FAILURE']);
const stale = () => new Fault(409, 'certificate_changed', 'Запрос доверия изменился. Проверьте текущий сертификат.');

function describe(cert) {
  return { host, subject: cert.subject, issuer: cert.issuer, fingerprint: cert.fingerprint256,
    validFrom: cert.validFrom, validTo: cert.validTo, serial: cert.serialNumber, pem: cert.toString() };
}

function presentedRoot(socket) {
  let peer = socket.getPeerCertificate(true);
  if (!peer?.raw || tls.checkServerIdentity(host, peer)) return;
  const seen = new Set();
  while (peer?.raw && !seen.has(peer.fingerprint256)) {
    seen.add(peer.fingerprint256);
    const cert = new X509Certificate(peer.raw);
    if (cert.subject === cert.issuer && cert.verify(cert.publicKey)) return cert;
    peer = peer.issuerCertificate;
  }
}

// This connection exchanges only TLS handshake records. It is never given to an HTTP client.
function inspectHandshake(options, inspect) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect(options);
    socket.once('error', reject);
    socket.once('secureConnect', () => {
      try { resolve(inspect?.(socket)); } catch (error) { reject(error); }
      finally { socket.destroy(); }
    });
  });
}

// Bridge consumes a JSON response or an SSE stream. No redirects or session reuse on the exception path.
function trustedRequest(url, { method, body, headers, signal, redirect }, options) {
  return new Promise((resolve, reject) => {
    const req = https.request(url, { ...options, method, headers: { ...headers, 'Accept-Encoding': 'identity' },
      agent: false, signal, rejectUnauthorized: true }, incoming => {
      if (redirect === 'error' && incoming.headers.location && [301, 302, 303, 307, 308].includes(incoming.statusCode)) {
        incoming.destroy();
        reject(new Error('Сервер перенаправил запрос.'));
        return;
      }
      const empty = method === 'HEAD' || [204, 205, 304].includes(incoming.statusCode);
      if (empty) incoming.resume();
      resolve(new Response(empty ? null : Readable.toWeb(incoming), {
        status: incoming.statusCode, headers: incoming.headersDistinct
      }));
    });
    req.once('error', reject);
    req.end(body);
  });
}

export class CertificateTrust {
  constructor(saved = [], persist, notify, network = {}) {
    this.persist = persist;
    this.notify = notify;
    this.trusted = new Map();
    this.lifetime = new AbortController();
    this.endpoint = { host: network.host ?? host, port: network.port ?? 443, servername: host };
    for (const pem of Array.isArray(saved) ? saved : []) {
      try {
        const cert = new X509Certificate(pem);
        if (cert.subject === cert.issuer && cert.verify(cert.publicKey)) this.trusted.set(cert.fingerprint256, cert);
      } catch { /* A damaged entry cannot grant trust. */ }
    }
  }

  current() {
    if (this.pending && Date.now() >= this.pending.expires) this.pending = undefined;
    return this.pending;
  }

  list() {
    return { trusted: Array.from(this.trusted.values(), describe), pending: this.current()?.view ?? null };
  }

  decide(id, approve) {
    const pending = this.current();
    if (!pending || pending.view.id !== id) throw stale();
    if (approve) {
      const next = new Map(this.trusted).set(pending.cert.fingerprint256, pending.cert);
      this.save(next);
    }
    this.pending = undefined;
  }

  save(next) {
    this.persist(Array.from(next.values(), cert => cert.toString()));
    this.trusted = next;
  }

  revoke(fingerprint) {
    const next = new Map(this.trusted);
    if (!next.delete(fingerprint)) throw stale();
    this.save(next);
    this.lifetime.abort();
    this.lifetime = new AbortController();
  }

  async request(url, options) {
    if (url.origin !== origin || url.username || url.password) return fetch(url, options);
    const signal = AbortSignal.any([options.signal, this.lifetime.signal]);
    if (this.trusted.size) {
      const ca = Array.from(this.trusted.values(), cert => cert.toString());
      try {
        return await trustedRequest(url, { ...options, signal }, { ...this.endpoint, hostname: this.endpoint.host, ca });
      } catch (failure) {
        // A public chain may be trusted by Node's ordinary client instead.
        if (!anchorErrors.has(failure.code)) throw failure;
      }
    }
    try {
      return await fetch(url, options);
    } catch (error) {
      if (!chainError(error)) throw error;
      const probe = { ...this.endpoint, signal };
      const cert = await inspectHandshake({ ...probe, rejectUnauthorized: false }, socket =>
        untrusted.has(socket.authorizationError) ? presentedRoot(socket) : undefined);
      if (!cert) throw error;
      // Roots can have the same subject after a key rotation. OpenSSL may try the old
      // key first when the leaf omits its authority key identifier.
      if (this.trusted.has(cert.fingerprint256))
        return trustedRequest(url, { ...options, signal }, { ...this.endpoint, hostname: this.endpoint.host, ca: cert.toString() });
      // Prove that this anchor alone authenticates a valid chain and hostname before offering it.
      await inspectHandshake({ ...probe, rejectUnauthorized: true, ca: cert.toString() });
      signal.throwIfAborted();
      if (this.current()?.cert.fingerprint256 !== cert.fingerprint256) {
        this.pending = { cert, view: { ...describe(cert), id: randomUUID() },
          expires: Math.min(Date.now() + 10 * 60_000, Date.parse(cert.validTo)) };
        this.notify?.();
      }
      throw new Fault(503, 'certificate_trust_required', 'Откройте панель Relay и проверьте сертификат для code.1c.ai.');
    }
  }
}
