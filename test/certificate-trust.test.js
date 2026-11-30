import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createServer } from '../server.js';
import { CertificateTrust } from '../certificate-trust.js';

test('Исключение TLS требует решения в панели, переживает перезапуск и отзывается сразу', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'relay-cert-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const gitSSL = join(process.env.ProgramFiles || '', 'Git/usr/bin/openssl.exe');
  const openssl = process.env.OPENSSL || (process.platform === 'win32' && existsSync(gitSSL) ? gitSSL : 'openssl');
  const ssl = (...args) => execFileSync(openssl, args, { cwd: directory, stdio: 'pipe' });
  const read = file => readFileSync(join(directory, file), 'utf8');
  writeFileSync(join(directory, 'root.cnf'),
    '[req]\ndistinguished_name=name\nx509_extensions=root\n[name]\n[root]\nbasicConstraints=critical,CA:TRUE\n');
  const newRoot = () => ssl('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes',
    '-keyout', 'root.key', '-out', 'root.pem', '-days', '2', '-subj', '/CN=Relay Test CA',
    '-config', 'root.cnf');
  newRoot();
  function issue(host, serial) {
    ssl('req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes',
      '-keyout', 'site.key', '-out', 'site.csr', '-subj', '/CN=' + host);
    writeFileSync(join(directory, 'extensions'), 'subjectAltName=DNS:' + host + '\nextendedKeyUsage=serverAuth\n');
    ssl('x509', '-req', '-in', 'site.csr', '-CA', 'root.pem', '-CAkey', 'root.key',
      '-set_serial', String(serial), '-extfile', 'extensions', '-days', '2', '-out', 'site.pem');
    return { key: read('site.key'), cert: read('site.pem') + read('root.pem') };
  }
  const requests = [];
  const remote = https.createServer(issue('code.1c.ai', 1), (req, res) => {
    if (req.url === '/events') {
      res.setHeader('Content-Type', 'text/event-stream');
      res.write('data: hello\n\n');
      return;
    }
    requests.push(req.headers.authorization);
    res.end(JSON.stringify({ limits: { sliding_5h: { used_percent: 1 }, weekly: { used_percent: 2 } } }));
  }).listen(0, '127.0.0.1');
  await once(remote, 'listening');
  t.after(() => { remote.closeAllConnections(); remote.close(); });
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (input, options) => {
    const url = new URL(input);
    if (url.origin === 'https://code.1c.ai') url.host = '127.0.0.1:' + remote.address().port;
    assert.equal(url.hostname, '127.0.0.1');
    return realFetch(url, options);
  });

  let connection = { admin: 'admin', localKey: 'local', upstream: '' };
  let alerts = 0;
  async function relay(upstream) {
    const port = remote.address().port;
    const server = createServer({ connection, upstream, profileDir: directory, persist: next => { connection = next; },
      onCertificateRequest: () => alerts++, certificateNetwork: {
        // Route only this test's sockets to the fixture. TLS still checks the production hostname.
        host: '127.0.0.1', port
      }
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.closeAllConnections(); server.close(); });
    const headers = { 'x-relay-panel': '1', 'content-type': 'application/json' };
    const panel = (path, method = 'GET', input) => fetch('http://127.0.0.1:' + server.address().port + '/panel/' + path,
      { method, headers, body: JSON.stringify(input) });
    assert.equal((await panel('certificates')).status, 401);
    const session = await panel('session', 'POST', { token: 'admin' });
    headers.cookie = session.headers.get('set-cookie').split(';')[0];
    return { panel, login: () => panel('account', 'POST', { key: 'example-user-key' }) };
  }
  const first = await relay();
  assert.equal((await (await first.login()).json()).error.code, 'certificate_trust_required');
  const { pending, trusted } = await (await first.panel('certificates')).json();
  assert.deepEqual(trusted, []);
  assert.equal(pending.fingerprint, new X509Certificate(read('root.pem')).fingerprint256);
  assert.equal(pending.host, 'code.1c.ai');
  await first.login();
  assert.equal(alerts, 1);
  assert.deepEqual(requests, []);
  assert.equal((await first.panel('certificates', 'POST', { id: 'unknown' })).status, 409);
  assert.equal((await first.panel('certificates/dismiss', 'POST', { id: pending.id })).status, 200);
  await first.login();
  const again = (await (await first.panel('certificates')).json()).pending;
  assert.notEqual(again.id, pending.id);
  assert.equal((await first.panel('certificates', 'POST', { id: pending.id })).status, 409);
  assert.equal((await first.panel('certificates', 'POST', { id: again.id })).status, 200);
  assert.deepEqual(requests, []);
  assert.equal((await first.login()).status, 200);
  remote.setSecureContext(issue('code.1c.ai', 2));
  const restarted = await relay();
  assert.equal((await restarted.login()).status, 200);
  const fingerprint = pending.fingerprint;
  assert.equal((await (await restarted.panel('certificates')).json()).trusted[0].fingerprint, fingerprint);
  const trust = new CertificateTrust(connection.trustedCertificates, () => {}, undefined,
    { host: '127.0.0.1', port: remote.address().port });
  const stream = await trust.request(new URL('https://code.1c.ai/events'), {
    method: 'GET', signal: AbortSignal.timeout(5000), redirect: 'error'
  });
  const reader = stream.body.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), 'data: hello\n\n');
  trust.revoke(fingerprint);
  await assert.rejects(reader.read());
  const foreign = await relay('https://127.0.0.1:' + remote.address().port);
  assert.notEqual((await foreign.login()).status, 200);
  assert.equal((await (await foreign.panel('certificates')).json()).pending, null);
  remote.setSecureContext(issue('other.invalid', 3));
  assert.notEqual((await restarted.login()).status, 200);
  assert.equal((await (await restarted.panel('certificates')).json()).pending, null);
  remote.setSecureContext(issue('code.1c.ai', 4));
  assert.equal((await restarted.panel('certificates', 'DELETE', { fingerprint })).status, 200);
  assert.equal((await (await restarted.login()).json()).error.code, 'certificate_trust_required');
  assert.deepEqual(requests, ['Bearer example-user-key', 'Bearer example-user-key']);
  const originalRequest = (await (await restarted.panel('certificates')).json()).pending;
  assert.equal((await restarted.panel('certificates', 'POST', { id: originalRequest.id })).status, 200);
  newRoot();
  remote.setSecureContext(issue('code.1c.ai', 5));
  const rotation = await (await restarted.login()).json();
  assert.equal(rotation.error?.code, 'certificate_trust_required');
  const replacement = (await (await restarted.panel('certificates')).json()).pending;
  assert.notEqual(replacement.fingerprint, originalRequest.fingerprint);
  assert.equal((await restarted.panel('certificates', 'POST', { id: originalRequest.id })).status, 409);
  assert.equal((await restarted.panel('certificates', 'POST', { id: replacement.id })).status, 200);
  assert.deepEqual((await (await restarted.panel('certificates')).json()).trusted.map(c => c.fingerprint),
    [fingerprint, replacement.fingerprint]);
  assert.equal((await restarted.login()).status, 200);
  assert.equal((await (await restarted.panel('certificates')).json()).pending, null);
  assert.equal((await restarted.panel('certificates', 'DELETE', { fingerprint })).status, 200);
  assert.equal((await restarted.login()).status, 200);
});
