import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from '../server.js';
import { normalize } from '../bridge.js';

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return 'http://127.0.0.1:' + server.address().port;
}

const data = Buffer.from('текст для теста').toString('base64');
const file = { type: 'file', file: { filename: 'Модуль.bsl', file_data: data } };
const ask = { type: 'text', text: 'Что внутри?' };
const user = content => ({ role: 'user', content });

async function fixture(t) {
  const files = [], posts = [];
  let ready = false;
  const upstream = await listen(t, http.createServer(async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer provider-key');
    if (req.url === '/conversations') return res.end(JSON.stringify({ uuid: 'chat' }));
    if (req.url.includes('/context_tokens?')) return res.end('{}');
    if (req.url === '/attachments?wait=true') {
      const form = await new Response(req, { headers: req.headers }).formData();
      assert.deepEqual([...form.keys()], ['file']);
      const item = form.get('file');
      files.push([item.name, item.type, await item.text()]);
      const status = item.name === 'bad.pdf' ? 'failed' : item.name.endsWith('.bsl') ? 'processing' : 'ready';
      return res.end(JSON.stringify({ uuid: 'file-' + files.length, status }));
    }
    if (req.url === '/attachments/file-1') {
      ready = true;
      return res.end(JSON.stringify({ uuid: 'file-1', filename: 'Модуль.bsl', status: 'ready',
        details: { preview: 'текст для теста' } }));
    }
    assert.equal(req.url, '/conversations/chat/messages');
    let raw = '';
    for await (const part of req) raw += part;
    const body = JSON.parse(raw);
    if (body.attachments && files[0][0].endsWith('.bsl')) assert.ok(ready);
    posts.push(body);
    const content = body.attachments ? { tool_calls: [
      { id: 'read', function: { name: 'ReadResource', arguments: '{"uri":"attachment://file-1"}' } },
      { id: 'grep', function: { name: 'GrepResources', arguments: '{"scope":"attachment","pattern":"тест"}' } }
    ] } : { content: 'Готово' };
    const event = { uuid: 'answer-' + posts.length, role: 'assistant', finished: true, content };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify(event) + '\n\n');
  }));
  const profileDir = mkdtempSync(join(tmpdir(), 'relay-files-'));
  t.after(() => rmSync(profileDir, { recursive: true, force: true }));
  const base = await listen(t, createServer({ upstream, profileDir, persist: () => {},
    connection: { admin: 'admin-key', localKey: 'local-key', upstream: 'provider-key',
      serverTools: { ReadResource: false, GrepResources: false } }
  }));
  const post = (messages, anthropic = false) => fetch(base + (anthropic ? '/v1/messages' : '/v1/chat/completions'), {
    method: 'POST', headers: { Authorization: 'Bearer local-key', 'x-session-id': 'files' },
    body: JSON.stringify({ model: 'naparnik', messages })
  });
  return { files, posts, post, base };
}

test('Chat Completions: multipart, готовность, чтение, повтор истории и трассировка', async t => {
  const { files, posts, post, base } = await fixture(t);
  const first = user([file, ask, file, { type: 'image_url', image_url: { url: 'data:image/png;base64,YQ==' } }]);
  const result = await (await post([first])).json();
  assert.equal(result.choices[0].message.content, 'Готово');
  assert.deepEqual(files, [['Модуль.bsl', 'application/octet-stream', 'текст для теста'], ['attachment.png', 'image/png', 'a']]);
  assert.deepEqual(posts[0], { role: 'user', content: ask.text, attachments: [{ uuid: 'file-1' }, { uuid: 'file-2' }],
    parent_uuid: null, no_generate: false });
  assert.equal(posts[1].parent_uuid, 'answer-1');
  // A 1.0.18 profile may still have both permissions disabled.
  assert.deepEqual(posts[1].content.map(result => [result.tool_call_id, result.status]),
    [['read', 'accepted'], ['grep', 'accepted']]);
  assert.ok(!posts[1].attachments);
  const next = await post([first, result.choices[0].message, user('Ещё')]);
  assert.equal(next.status, 200);
  assert.equal(files.length, 2);
  assert.equal(posts[2].parent_uuid, 'answer-2');
  assert.ok(!posts[2].attachments);
  const headers = { 'X-Relay-Panel': '1' };
  const auth = await fetch(base + '/panel/session', { headers, method: 'POST', body: JSON.stringify({ token: 'admin-key' }) });
  headers.Cookie = auth.headers.get('set-cookie').split(';')[0];
  const trace = await (await fetch(base + '/panel/trace?session=' +
    encodeURIComponent(JSON.stringify(['OpenAI', 'files'])), { headers })).text();
  assert.ok(trace.includes('Модуль.bsl'));
  assert.ok(!trace.includes(data) && !trace.includes('текст для теста') && !trace.includes('YQ=='));
});

test('Anthropic: документ и изображение, отказ обработки до отправки сообщения', async t => {
  const { files, posts, post } = await fixture(t);
  const doc = { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } };
  const image = { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'Yg==' } };
  const result = await post([user([ask, doc, image])], true);
  assert.equal(result.status, 200);
  assert.equal(posts[0].content, ask.text);
  assert.deepEqual(files.map(f => f[0]), ['attachment.pdf', 'attachment.jpg']);
  const failed = await post([user([{ ...doc, title: 'bad.pdf' }])], true);
  assert.equal(failed.status, 400);
  assert.match(await failed.text(), /обработать вложение/);
  assert.equal(posts.length, 2);
});

test('Недопустимые источники, размер и количество вложений', async t => {
  const check = block => normalize({ model: 'naparnik', messages: [user([block])] }, false);
  assert.throws(() => check({ type: 'image_url', image_url: { url: 'https://example.org/a.png' } }), /data URL/);
  assert.throws(() => check({ type: 'file', file: { file_data: 'ab=c' } }), /base64/);
  assert.throws(() => check({ type: 'file', file: { file_data: 'A'.repeat(35_000_000) } }), { status: 413 });
  const { files, post } = await fixture(t);
  const response = await post([user(Array.from({ length: 11 }, (_, i) =>
    ({ type: 'file', file: { file_data: Buffer.from([i]).toString('base64') } })))]);
  assert.equal(response.status, 400);
  assert.equal(files.length, 0);
});

test('Файл на границе 25 МиБ проходит через HTTP и не попадает в текст сообщения', async t => {
  const { files, posts, post } = await fixture(t);
  const size = 25 * 1024 * 1024;
  const response = await post([user([ask, { type: 'file', file: {
    filename: 'large.txt', file_data: 'data:text/plain;base64,' + Buffer.alloc(size, 97).toString('base64')
  } }])]);
  assert.equal(response.status, 200);
  assert.equal(files[0][2].length, size);
  assert.equal(posts[0].content, ask.text);
});
