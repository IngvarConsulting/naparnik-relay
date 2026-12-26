import { setTimeout as delay } from 'node:timers/promises';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { currentTrace } from './trace-store.js';

export const MODEL = 'naparnik';
export const defaultConversationSettings = Object.freeze({
  ui_language: 'ru', programming_language: '1c', script_language: 'ru'
});
export class Fault extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
export function requireInput(ok, message) {
  if (!ok) throw new Fault(400, 'invalid_request_error', message);
}
function textContent(value, separator = '\n') {
  if (typeof value === 'string') return value;
  requireInput(
    Array.isArray(value) && value.every((b) => b?.type === 'text' && typeof b.text === 'string'),
    'Здесь допустим только текст. Передавайте вложения в сообщении пользователя.'
  );
  return value.map((b) => b.text).join(separator);
}
const fileBytes = Symbol('fileBytes');
const extensions = new Map([
  ['image/jpeg', 'jpg'], ['image/png', 'png'], ['image/webp', 'webp'], ['image/gif', 'gif'],
  ['application/pdf', 'pdf'], ['text/plain', 'txt'], ['text/markdown', 'md'], ['application/json', 'json']
]);

function inlineFile(block, anthropic) {
  let data, name, mime;
  if (anthropic) {
    const source = block.source;
    requireInput(source?.type === 'base64' || (block.type === 'document' && source?.type === 'text'),
      'Передайте содержимое вложения в source.data.');
    mime = source.media_type ?? (source.type === 'text' ? 'text/plain' : undefined);
    name = block.title;
    data = source.data;
    requireInput(typeof data === 'string', 'Нужно содержимое файла.');
    if (source.type === 'text') data = Buffer.from(data).toString('base64');
  } else {
    name = block.file?.filename;
    data = block.type === 'file' ? block.file?.file_data : block.image_url?.url;
    requireInput(typeof data === 'string', 'Передайте file_data или data URL изображения.');
    const header = /^data:([\w.+-]+\/[\w.+-]+);base64,/i.exec(data);
    requireInput(header || block.type === 'file', 'Для изображения нужен data URL в base64.');
    if (header) {
      mime = header[1];
      data = data.slice(header[0].length);
    }
  }
  requireInput(mime == null || typeof mime === 'string' && /^[\w.+-]+\/[\w.+-]+$/.test(mime),
    'Некорректный MIME-тип вложения.');
  mime = mime?.toLowerCase() || 'application/octet-stream';
  requireInput(name == null || typeof name === 'string', 'Имя файла должно быть строкой.');
  name = name?.split(/[\\/]/).at(-1).trim() || 'attachment';
  requireInput(!/[\x00-\x1f\x7f]/.test(name), 'Некорректное имя файла.');
  if (!/\.[^.]+$/.test(name) && extensions.has(mime)) name += '.' + extensions.get(mime);
  data = data.replace(/[\r\n]/g, '');
  requireInput(/^[A-Za-z0-9+/]+={0,2}$/.test(data) && data.length % 4 !== 1 &&
    (!data.endsWith('=') || data.length % 4 === 0), 'Некорректные данные base64.');
  if (Buffer.byteLength(data, 'base64') > 25 * 1024 * 1024)
    throw new Fault(413, 'file_too_large', 'Размер файла превышает 25 МБ.');
  const bytes = Buffer.from(data, 'base64');
  // Only metadata and a digest participate in transcript matching and recovery.
  return { name, mime, hash: createHash('sha256').update(bytes).digest('hex'), [fileBytes]: bytes };
}

function assistant(content, calls = []) {
  requireInput(
    Array.isArray(calls) &&
      calls.every((c) => c?.id && c.function?.name && typeof c.function.arguments === 'string'),
    'Некорректный вызов инструмента.'
  );
  return {
    role: 'assistant',
    content: content || '',
    calls: calls.map((c) => ({ id: c.id, name: c.function.name, args: c.function.arguments }))
  };
}
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const clientStatuses = new Set(['ok', 'error', 'timeout', 'rejected', 'ignored']);

function harnessResults(log, sessionId) {
  const results = new Map();
  if (!sessionId || log?.session?.id !== sessionId || !Array.isArray(log.events)) return results;
  for (const event of log.events) {
    const message = event?.data?.message;
    if (event?.type === 'tool/result' && message?.role === 'tool' && typeof message.toolCallId === 'string')
      results.set(message.toolCallId, event.data);
  }
  return results;
}

function clientResult(id, result, event) {
  requireInput(typeof id === 'string' && id.length, 'Отсутствует ID вызова инструмента.');
  const message = event?.message;
  const status = result.status ?? message?.status ?? ((result.is_error ?? message?.isError) ? 'error' : 'ok');
  requireInput(clientStatuses.has(status), 'Неизвестный статус результата клиентского инструмента.');
  const nullable = status === 'ignored' || status === 'rejected';
  const content = nullable && result.content == null ? null : textContent(result.content ?? '');
  requireInput(status !== 'ignored' || content === null || content === '', 'Статус ignored предполагает пустой результат.');

  const structured = result.structured_content ?? result.structuredContent ??
    message?.structured_content ?? message?.structuredContent;
  let details = result.details ?? message?.details;
  if (details == null && (isObject(event?.meta) || isObject(event?.error))) {
    details = { ...event.meta };
    if (isObject(event.error)) details.error = event.error;
  }
  requireInput(structured == null || isObject(structured), 'Поле structured_content должно быть объектом.');
  requireInput(details == null || isObject(details), 'Поле details должно быть объектом.');
  return {
    role: 'tool', id, status, content: status === 'ignored' ? null : content,
    ...(structured != null && { structured_content: structured }),
    ...(details != null && { details })
  };
}

// Harness sends this title prompt through /v1/messages with its usual session header.
const titleInstruction = 'Create a concise title for an AI coding-assistant session from the supplied human messages.\n';
const titleInputPrefix = 'Generate the session title from this JSON array of human messages:\n';
const titleUpdatePrefix = 'Update the session title from this JSON object:\n';

function isHarnessTitleRequest(body, sessionId) {
  const system = Array.isArray(body.system) && body.system.length === 1 && body.system[0]?.type === 'text'
    ? body.system[0].text : body.system;
  if (!sessionId || typeof system !== 'string' ||
      !system.startsWith(titleInstruction) || body.tools?.length ||
      body.messages.length !== 1 || body.messages[0].role !== 'user') return false;
  const content = body.messages[0].content;
  const text = typeof content === 'string' ? content :
    Array.isArray(content) && content.length === 1 && content[0]?.type === 'text' ? content[0].text : undefined;
  if (typeof text !== 'string') return false;
  const prefix = [titleInputPrefix, titleUpdatePrefix].find(value => text.startsWith(value));
  if (!prefix) return false;
  try {
    const input = JSON.parse(text.slice(prefix.length));
    const messages = prefix === titleInputPrefix ? input :
      typeof input?.currentTitle === 'string' ? input.messages : undefined;
    return Array.isArray(messages) && messages.length > 0 && messages.every(
      message => Number.isSafeInteger(message?.seq) && typeof message.text === 'string'
    );
  } catch {
    return false;
  }
}

export function normalize(body, anthropic, harnessSessionId) {
  requireInput(body && typeof body === 'object' && body.model === MODEL, 'Укажите модель naparnik.');
  if (anthropic) {
    const edits = body.context_management?.edits;
    requireInput((body.compaction === undefined || body.compaction === null) &&
      !(Array.isArray(edits) && edits.some(edit => edit?.type === 'compact_20260112')),
    'Компактизация Anthropic beta требует резюме. Для серверного сжатия используйте метод компактизации 1С.');
  }
  requireInput(Array.isArray(body.messages) && body.messages.length, 'Нужен массив messages.');
  requireInput(!body.n || body.n === 1, 'Поддерживается один ответ на запрос.');
  requireInput(
    !body.response_format || body.response_format.type === 'text',
    'Поддерживается текстовый формат ответа.'
  );
  const choice = body.tool_choice?.type ?? body.tool_choice;
  requireInput(
    !choice || ['none', 'auto'].includes(choice),
    'Доступен автоматический выбор инструмента или none.'
  );
  const events = harnessResults(body.dsh_session_log, anthropic && harnessSessionId);
  const messages = [];
  if (body.system) messages.push({ role: 'system', content: textContent(body.system) });
  for (const msg of body.messages) {
    requireInput(
      msg && ['user', 'assistant', 'system', 'developer', 'tool'].includes(msg.role),
      'Неизвестная роль сообщения.'
    );
    requireInput(msg.attachments == null || (Array.isArray(msg.attachments) && !msg.attachments.length), 'Передайте вложения блоками в content.');
    if (anthropic && Array.isArray(msg.content)) {
      if (msg.role === 'assistant') {
        const blocks = msg.content;
        requireInput(
          blocks.every((b) => ['text', 'tool_use', 'thinking', 'redacted_thinking'].includes(b?.type)),
          'Неизвестный блок ответа.'
        );
        messages.push(
          assistant(
            textContent(blocks.filter((b) => b.type === 'text'), ''),
            blocks
              .filter((b) => b.type === 'tool_use')
              .map((b) => ({ id: b.id, function: { name: b.name, arguments: JSON.stringify(b.input) } }))
          )
        );
      } else {
        for (const block of msg.content) {
          if (msg.role === 'user' && ['document', 'image'].includes(block?.type)) {
            messages.push({ role: 'user', content: '', files: [inlineFile(block, true)] });
          } else if (block?.type === 'tool_result') {
            messages.push(clientResult(block.tool_use_id, block, events.get(block.tool_use_id)));
          } else messages.push({ role: msg.role, content: textContent([block]) });
        }
      }
    } else if (msg.role === 'user' && Array.isArray(msg.content)) {
      const text = [], files = [];
      for (const block of msg.content) {
        if (['file', 'image_url'].includes(block?.type)) files.push(inlineFile(block, false));
        else text.push(block);
      }
      messages.push({ role: 'user', content: textContent(text), ...(files.length && { files }) });
    } else if (msg.role === 'assistant')
      messages.push(assistant(textContent(msg.content ?? ''), msg.tool_calls));
    else if (msg.role === 'tool') {
      messages.push(clientResult(msg.tool_call_id, msg));
    } else messages.push({ role: msg.role, content: textContent(msg.content) });
  }
  const lastTurn = anthropic ? messages.findLast(message => message.role !== 'system') : messages.at(-1);
  requireInput(
    ['user', 'tool'].includes(lastTurn?.role),
    'Завершите историю запросом пользователя или результатом инструмента.'
  );
  const supplied = choice === 'none' ? [] : (body.tools ?? []);
  requireInput(Array.isArray(supplied), 'Ожидается список инструментов.');
  const tools = supplied.map((t) => {
    const f = anthropic ? t : t?.function;
    requireInput(f && typeof f.name === 'string' && f.name.length, 'Инструменту нужно имя функции.');
    return {
      name: f.name,
      description: f.description || '',
      parameters: (anthropic ? f.input_schema : f.parameters) ?? { type: 'object', properties: {} }
    };
  });
  return { messages, tools, ...(isHarnessTitleRequest(body, anthropic && harnessSessionId) && { titleRequest: true }) };
}

const responseTraces = new WeakMap();
const packetSources = new WeakMap();

function isAssistantDraft(packet) {
  return Boolean(packet?.uuid && !packet.finished && packet.content_delta &&
    (packet.role == null || packet.role === 'assistant'));
}

async function* packets(stream, signal, trace, clientToolNames, drafts) {
  const decoder = new TextDecoder();
  const done = Symbol();
  let buffer = '',
    lines = [];
  function parse() {
    const s = lines.join('\n');
    lines = [];
    if (!s) return;
    if (s === '[DONE]') {
      trace?.exchange.record('upstream', { kind: 'sse', body: s, call: trace.call });
      return done;
    }
    try {
      const packet = JSON.parse(s);
      if (trace) {
        const calls = packet?.finished === true && packet.role === 'assistant' ? packet.content?.tool_calls : undefined;
        let toolScope, serverToolIds;
        if (clientToolNames && Array.isArray(calls) && calls.length && calls.every(call => call?.function?.name)) {
          const serverCalls = calls.filter(call => !clientToolNames.has(call.function.name));
          toolScope = serverCalls.length === calls.length ? 'server' : serverCalls.length ? 'mixed' : 'client';
          serverToolIds = serverCalls.map(call => call.id).filter(id => typeof id === 'string' && id);
        }
        // Each yielded packet updates the unfinished set before the next packet is parsed.
        const draftTracked = isAssistantDraft(packet) && !packet.error_type && !packet.error
          ? !drafts.has(packet.uuid) : undefined;
        const id = trace.exchange.record('upstream', {
          kind: 'sse', body: packet, call: trace.call, toolScope, serverToolIds, draftTracked
        });
        if (isObject(packet) && id) packetSources.set(packet, id);
      }
      return packet;
    } catch {
      trace?.exchange.record('upstream', { kind: 'error', body: s, call: trace.call });
      throw new Fault(502, 'bad_stream', 'Напарник вернул повреждённое событие.');
    }
  }
  try {
    for await (const chunk of stream) {
      buffer += decoder.decode(chunk, { stream: true });
      let i;
      while ((i = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, i).replace(/\r$/, '');
        buffer = buffer.slice(i + 1);
        if (!line) {
          const data = parse();
          if (data === done) return;
          if (data) yield data;
        } else if (line.startsWith('data:')) lines.push(line.slice(5).replace(/^ /, ''));
      }
    }
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof Fault) throw error;
    throw Object.assign(new Fault(502, 'incomplete_stream', 'Поток Напарника прерван при передаче.'),
      { unreadEvent: Boolean(lines.length || (buffer && !buffer.startsWith(':'))) });
  }
  buffer += decoder.decode();
  if (lines.length || (buffer && !buffer.startsWith(':')))
    throw Object.assign(new Fault(502, 'incomplete_stream', 'Поток Напарника завершился посреди события.'),
      { unreadEvent: true });
}
const errorMessages = {
  file_too_large: 'Размер файла превышает 25 МБ.',
  unsupported_media_type: 'Напарник не поддерживает этот формат файла.',
  too_many_attachments: 'Допускается до 10 вложений в сообщении.',
  attachment_not_ready: 'Напарник ещё обрабатывает вложение.',
  attachment_processing_failed: 'Напарник не смог обработать вложение.',
  invalid_token: 'Напарник отклонил API-ключ.',
  no_token: 'Напарнику нужен API-ключ.',
  token_not_found: 'API-ключ не найден.',
  budget_exceeded: 'Лимит Напарника исчерпан.',
  no_active_tariff: 'Для ключа нет активного тарифа.',
  rate_limit_exceeded: 'Слишком много запросов. Повторите позже.',
  conflict: 'Напарник ещё обрабатывает запрос в этом диалоге.',
  access_denied: 'Для ключа закрыт доступ к операции.',
  insufficient_context: 'Для названия пока недостаточно контекста.'
};
const upstreamErrorStatuses = new Map([
  ['attachment_not_ready', 409], ['file_too_large', 413], ['unsupported_media_type', 415],
  ['too_many_attachments', 422], ['attachment_processing_failed', 422],
  ['no_token', 401], ['invalid_token', 401], ['token_not_found', 401],
  ['budget_exceeded', 402], ['no_active_tariff', 402],
  ['access_denied', 403], ['user_conversation_conflict', 403],
  ['resource_not_found', 404], ['conflict', 409], ['validation', 422],
  ['insufficient_context', 424], ['rate_limit_exceeded', 429],
  ['internal', 500], ['connection', 500], ['database', 500], ['llm', 500]
]);
function upstreamFault(status, data) {
  const code = data?.error_type || 'upstream_error';
  return new Fault(status, code, errorMessages[code] || 'Ошибка Напарника (' + code + ').');
}

function transportFailure(error, timeout) {
  const cause = error?.cause?.code ?? error?.code;
  const code = typeof cause === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(cause) ? cause : 'connection_error';
  if (timeout.aborted || ['UND_ERR_CONNECT_TIMEOUT', 'ETIMEDOUT'].includes(code))
    return { code: code === 'connection_error' ? 'ETIMEDOUT' : code, message: 'Истекло время ожидания ответа Напарника.' };
  if (['ENOTFOUND', 'EAI_AGAIN', 'ENODATA'].includes(code))
    return { code, message: 'Не удалось определить адрес Напарника (DNS).' };
  if (/^(ERR_TLS_|ERR_SSL_|CERT_|SELF_SIGNED_|DEPTH_ZERO_|UNABLE_TO_)/.test(code))
    return { code, message: 'Не удалось установить защищённое соединение (TLS). Проверьте сертификат.' };
  if (code === 'ECONNREFUSED') return { code, message: 'Сервер отклонил соединение.' };
  if (code === 'ECONNRESET' || code === 'UND_ERR_SOCKET') return { code, message: 'Соединение закрылось во время проверки.' };
  return { code, message: 'Не удалось получить ответ от Напарника.' };
}

const tokenCount = n => Number.isSafeInteger(n) && n >= 0;
function providerUsage(value) {
  if (!value || ![value.prompt_tokens, value.completion_tokens, value.total_tokens].every(tokenCount)) return null;
  const { prompt_tokens, completion_tokens, total_tokens, cached_tokens, reasoning_tokens } = value;
  return {
    prompt_tokens, completion_tokens, total_tokens,
    ...(tokenCount(cached_tokens) && cached_tokens <= prompt_tokens
      ? { prompt_tokens_details: { cached_tokens } } : {}),
    ...(tokenCount(reasoning_tokens) && reasoning_tokens <= completion_tokens
      ? { completion_tokens_details: { reasoning_tokens } } : {})
  };
}
function stableJson(value) {
  return JSON.stringify(value, (_key, item) => isObject(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]))
    : item);
}

function canonicalArguments(args) {
  try {
    return stableJson(JSON.parse(args));
  } catch {
    return args;
  }
}

// Fingerprints let us match a replayed transcript without storing message text.
function transcriptFingerprints(key, messages, seed = '') {
  return messages.map(message => {
    // Harness may refresh the system prompt and omit old tool log metadata on replay.
    if (message.role === 'system' || message.role === 'developer') return seed;
    let normalized = message;
    if (message.role === 'tool') {
      normalized = { role: message.role, id: message.id, content: message.content ?? '' };
    } else if (message.role === 'assistant') {
      const { reasoning, ...history } = message;
      normalized = history;
      if (history.calls?.length) normalized.calls = history.calls.map(call => ({ ...call, args: canonicalArguments(call.args) }));
    }
    seed = createHmac('sha256', key).update(seed).update(stableJson(normalized)).digest('hex');
    return seed;
  });
}

function sessionCheckpoint(fingerprint, { conversation, parent, serverDecisions, clientNames }) {
  return { fingerprint, conversation, parent, serverDecisions, clientNames: [...clientNames] };
}

function toolDecision(tool_call_id, enabled) {
  return { tool_call_id, status: enabled ? 'accepted' : 'rejected', content: null };
}

const recoveryPending = (reason = '') => new Fault(409, 'recovery_pending',
  ['Напарник мог сохранить сообщение.', reason, 'Повторите запрос, чтобы проверить наличие ответа.'].filter(Boolean).join(' '));
const recoveryVersion = record => createHash('sha256').update(stableJson(record)).digest('hex');
const recoveryUnavailable = () => new Fault(503, 'recovery_unavailable',
  'Не удалось сверить сообщение с историей Напарника. Повторите запрос позже.');
const digest = (key, value) => createHmac('sha256', key).update(stableJson(value)).digest('hex');

function argumentObject(call) {
  try {
    const args = JSON.parse(call.args);
    if (isObject(args)) return args;
  } catch {
    // Function arguments can be opaque to the relay.
  }
}

// Keep only fingerprints for calls that a client could split into single-item calls.
function splitCallShapes(key, calls) {
  const shapes = new Map();
  for (const call of calls) {
    const args = argumentObject(call);
    if (!args) continue;
    const fields = Object.keys(args).filter(field => Array.isArray(args[field]) && args[field].length > 1);
    if (fields.length !== 1) continue;
    const [field] = fields;
    shapes.set(call.id, {
      field, count: args[field].length, items: digest(key, args[field]),
      common: digest(key, [call.name, { ...args, [field]: null }])
    });
  }
  return shapes;
}

function splitItems(key, shape, call) {
  const args = argumentObject(call);
  const items = args?.[shape.field];
  if (Array.isArray(items) && digest(key, [call.name, { ...args, [shape.field]: null }]) === shape.common) return items;
}

function truncatedCall(key, callback, call) {
  const shape = callback.shapes.get(call.id);
  if (!shape) return false;
  const items = splitItems(key, shape, call);
  return items !== undefined && items.length < shape.count;
}

function joinSplitResults(key, callback, calls, results) {
  if (!calls || calls.length !== results.length || results.length <= callback.ids.size) return;
  const byId = new Map(results.map(result => [result.id, result]));
  const groups = new Map();
  let group;
  // Assistant order identifies the children following each parent. Tool messages may arrive in any order.
  for (const call of calls) {
    const result = byId.get(call.id);
    if (!result) return;
    byId.delete(call.id);
    if (callback.ids.has(call.id)) {
      group = [];
      groups.set(call.id, group);
    } else if (!group || call.id.startsWith(relayToolPrefix)) return;
    group.push({ call, result });
  }
  if (groups.size !== callback.ids.size) return;

  const joined = [];
  for (const [id, parts] of groups) {
    if (parts.length === 1) {
      if (truncatedCall(key, callback, parts[0].call)) return;
      joined.push(parts[0].result);
      continue;
    }
    const shape = callback.shapes.get(id);
    if (!shape || parts.length !== shape.count) return;
    const items = [], outputs = [];
    for (const { call, result } of parts) {
      const chunk = splitItems(key, shape, call);
      if (chunk?.length !== 1) return;
      items.push(chunk[0]);
      const { role: _role, id: _id, ...output } = result;
      outputs.push(output);
    }
    if (digest(key, items) !== shape.items) return;
    joined.push({ role: 'tool', id, status: outputs.every(out => out.status === 'ok') ? 'ok' : 'error',
      content: stableJson(outputs) });
  }
  return joined;
}

const confirmedReasoning = content => typeof content?.reasoning_content === 'string' ? content.reasoning_content : '';
const assistantDigest = (key, content) => digest(key, [content?.content || '', content?.tool_calls ?? [], confirmedReasoning(content)]);
const inputDigest = (key, messages) => digest(key, messages.filter(message =>
  !['system', 'developer'].includes(message.role)));
const toolResults = content => Array.isArray(content) ? content : [content];
const savedToolContent = ({ tool_call_id, content, status, structured_content, details }) => ({
  tool_call_id, content: content ?? null, status,
  ...(structured_content != null && { structured_content }),
  ...(details != null && { details })
});
const interrupted = error => ['incomplete_stream', 'bad_stream', 'connection_error'].includes(error?.code);

function ignoredBeforeEcho(key, attempt, echo, byId, siblings) {
  const parent = byId.get(attempt.parent);
  const calls = parent?.role === 'assistant' && parent.content?.tool_calls;
  if (attempt.acks.length !== 1 || attempt.acks[0] !== echo.uuid || typeof echo.content !== 'string' ||
      digest(key, echo.content) !== attempt.content || !Array.isArray(calls)) throw recoveryPending();
  const callIds = new Set(calls.map(call => call?.id).filter(id => typeof id === 'string' && id));
  const ignoredIds = new Set();
  const ignoredRows = [];
  const seen = new Set([echo.uuid]);
  let id = echo.parent_uuid;
  while (id !== attempt.parent) {
    const row = byId.get(id);
    if (row?.role !== 'tool' || seen.has(id)) throw recoveryPending();
    const results = toolResults(row.content);
    if (!results.length) throw recoveryPending();
    for (const result of results) {
      const toolId = result?.tool_call_id;
      if (result?.status !== 'ignored' || !callIds.has(toolId) || ignoredIds.has(toolId))
        throw recoveryPending();
      ignoredIds.add(toolId);
    }
    ignoredRows.push(row);
    seen.add(id);
    id = row.parent_uuid;
  }
  ignoredRows.reverse();
  const observed = [...ignoredRows.map(row => row.uuid), echo.uuid];
  if (!observed.every((uuid, index) => attempt.finalIds[index] === uuid)) throw recoveryPending();
  const otherResults = siblings.filter(row => row.role === 'tool' && !seen.has(row.uuid));
  const otherToolIds = new Set(otherResults.flatMap(row => toolResults(row.content).map(result => result?.tool_call_id)));
  return { ignoredRows, ignoredIds, callIds, otherToolIds };
}

function resumesIgnoredCalls(messages, previous, attempt, reanchor) {
  if (!previous || previous.parent !== attempt.parent || messages[0]?.role !== 'tool') return false;
  const firstNonTool = messages.findIndex(message => message.role !== 'tool');
  const results = firstNonTool < 0 ? messages : messages.slice(0, firstNonTool);
  const returned = [...results.map(result => result.id), ...(previous.serverDecisions ?? []).map(item => item.tool_call_id)];
  const ids = new Set(returned);
  return ids.size === returned.length && returned.every(id => reanchor.callIds.has(id) && !reanchor.otherToolIds.has(id)) &&
    [...reanchor.ignoredIds].every(id => ids.has(id));
}

function extendsIgnoredRecovery(key, input, previous, recovery) {
  const [tool, restored] = recovery.posts;
  if (previous.conversation !== recovery.origin.conversation || previous.parent !== recovery.origin.parent ||
      recovery.posts.length !== 2 || tool.role !== 'tool' || !tool.ignoredToolRows?.length || restored.role !== 'user' ||
      !recovery.posts.every(post => post.complete && post.noGenerate) || input[0]?.role !== 'tool') return false;
  return appendedUserPrefix(key, input, recovery.fingerprint) > 0;
}

function appendedUserPrefix(key, input, fingerprint) {
  for (let i = input.length - 1; i > 0 && input[i].role === 'user'; i--) {
    if (inputDigest(key, input.slice(0, i)) === fingerprint) return i;
  }
  return 0;
}

function messageDigest(key, message) {
  return digest(key, message.attachments?.length ? [message.content, message.attachments] : message.content);
}

function savedBranch(key, messages, attempt) {
  const byId = new Map();
  const children = new Map();
  for (const message of messages) {
    if (!message || typeof message.uuid !== 'string' || !message.uuid || byId.has(message.uuid) ||
        !(message.parent_uuid === null || typeof message.parent_uuid === 'string')) throw recoveryUnavailable();
    byId.set(message.uuid, message);
    const siblings = children.get(message.parent_uuid) ?? [];
    siblings.push(message);
    children.set(message.parent_uuid, siblings);
  }
  if (attempt.parent !== null && !byId.has(attempt.parent)) throw recoveryPending();
  const siblings = children.get(attempt.parent) ?? [];
  let roots;
  if (attempt.role === 'user') {
    roots = attempt.acks.length ? attempt.acks.map(id => byId.get(id)) : siblings.filter(
      row => row.role === 'user' && typeof row.content === 'string' && messageDigest(key, row) === attempt.content
    );
  } else {
    const isResult = row => row.role === 'tool' && toolResults(row.content).some(
      result => attempt.toolIds.includes(result?.tool_call_id) && (result.status !== 'ignored' ||
        !attempt.ignoredToolRows?.includes(row.uuid) || attempt.acks.includes(row.uuid))
    );
    roots = siblings.filter(isResult);
    // 1C can chain individual results from one POST rather than store them as siblings.
    for (let i = 0; i < roots.length; i++) {
      if (roots.length > attempt.toolIds.length) throw recoveryPending('В истории есть конкурирующие результаты одного вызова.');
      roots.push(...(children.get(roots[i].uuid) ?? []).filter(isResult));
    }
    if (roots.length) {
      const results = roots.flatMap(row => toolResults(row.content));
      const byToolId = new Map(results.map(result => [result?.tool_call_id, result]));
      if (results.length !== attempt.toolIds.length || byToolId.size !== results.length ||
          !attempt.toolIds.every(id => byToolId.has(id))) throw recoveryPending('Набор результатов в истории отличается от отправленного.');
      if (roots.some(row => !attempt.acks.includes(row.uuid))) {
        const content = attempt.toolIds.map(id => savedToolContent(byToolId.get(id)));
        if (digest(key, content) !== attempt.content) {
          const caller = byId.get(attempt.parent);
          const calls = caller?.role === 'assistant' && caller.content?.tool_calls;
          // A closed batch can anchor a new branch only when every call was ignored
          // on one chain and the interrupted stream observed no other work.
          if (attempt.unreadEvent || attempt.acks.length || attempt.finalIds.length || attempt.drafts.length || attempt.running.length ||
              attempt.serverDecisions?.length || !Array.isArray(calls) || calls.length !== results.length ||
              new Set(calls.map(call => call?.id)).size !== calls.length ||
              !calls.every(call => byToolId.has(call?.id)) || !results.every(result => result.status === 'ignored') ||
              !roots.every((row, i) => row.parent_uuid === (i ? roots[i - 1].uuid : attempt.parent)))
            throw recoveryPending('Содержимое результата в истории отличается от отправленного, закрытие вызовов не подтверждено.');
          return { rows: [], closedToolParent: roots.at(-1).uuid };
        }
      } else {
        const order = new Map(attempt.acks.map((id, index) => [id, index]));
        roots.sort((a, b) => order.get(a.uuid) - order.get(b.uuid));
      }
    }
  }
  if (!roots.length) {
    if (attempt.acks.length || attempt.finalIds.length) throw recoveryPending();
    return null;
  }
  if (roots.some(row => row?.role !== attempt.role) ||
      (attempt.role === 'user' && roots.length !== 1) ||
      attempt.acks.some(id => !roots.some(row => row.uuid === id))) throw recoveryPending();
  let reanchor;
  if (attempt.role === 'user' && roots[0].parent_uuid !== attempt.parent) {
    reanchor = ignoredBeforeEcho(key, attempt, roots[0], byId, siblings);
  }
  if (attempt.role === 'user' && attempt.parent !== null && !attempt.acks.length &&
      !attempt.finalIds.length && !attempt.drafts.length) throw recoveryPending();

  const branch = [...(reanchor?.ignoredRows ?? []), ...roots];
  const seen = new Set(branch.map(row => row.uuid));
  let frontier = roots.filter(row => !(children.get(row.uuid) ?? []).some(child => seen.has(child.uuid)));
  while (!attempt.complete && !attempt.noGenerate) {
    const next = frontier.flatMap(row => children.get(row.uuid) ?? []).filter(row => row.role !== 'user');
    if (!next.length) break;
    if ((next.length > 1 && !next.every(row => row.role === 'tool')) || next.some(row => seen.has(row.uuid)))
      throw recoveryPending();
    for (const row of next) seen.add(row.uuid);
    branch.push(...next);
    frontier = next;
  }
  if (attempt.complete) {
    branch.push(...attempt.finalIds.filter(id => !seen.has(id)).map(id => {
      const row = byId.get(id);
      if (!row || row.role === 'user' || !seen.has(row.parent_uuid)) throw recoveryPending();
      seen.add(id);
      return row;
    }));
  }
  if (attempt.finalIds.some(id => !seen.has(id))) throw recoveryPending();
  return { rows: branch, reanchor };
}

const longOperationMs = 600_000;
const maxCheckpoints = 128;
const maxTranscriptCheckpoints = 1024;
const maxToolCallbacks = 128;
const relayToolPrefix = 'call_relay_';
const transcriptKey = (protocol, fingerprint) => JSON.stringify([protocol, fingerprint]);
const noTitleContext = () => new Fault(424, 'insufficient_context', 'Для названия нужен ответ в этом диалоге.');
export const sessionBusy = () => new Fault(409, 'session_busy', 'Дождитесь завершения текущей операции в диалоге.');

export class Bridge {
  constructor(base = 'https://code.1c.ai/public/v1', sessions = new Map(), conversationQueue = new Map(),
    serverToolEnabled = () => true, upstreamFetch = fetch) {
    this.base = base;
    this.sessions = sessions;
    this.pending = new Map();
    this.conversationQueue = conversationQueue;
    this.deletingConversations = new Set();
    this.serverToolEnabled = serverToolEnabled;
    this.upstreamFetch = upstreamFetch;
    this.toolCallbacks = new Map();
    this.recoveryDiagnostics = new Map();
    this.sessionEvents = new EventEmitter().setMaxListeners(0);
  }
  async request(
    key, path, body, signal, stream = false, method = body === undefined ? 'GET' : 'POST',
    timeoutMs = stream ? longOperationMs : 20_000
  ) {
    const timeout = AbortSignal.timeout(timeoutMs);
    const exchange = currentTrace();
    let call;
    let response;
    try {
      const url = new URL(this.base + path);
      // The per-host TLS transport also needs a serialized body and boundary.
      const multipart = body instanceof FormData ? new Request(url, { method, body }) : null;
      call = exchange?.record('upstream', {
        kind: 'request', method, path: exchange.authorization ? url.origin + url.pathname : url.pathname + url.search,
        body: multipart ? { file: body.get('file').name } : body, source: exchange.requestId
      });
      response = await this.upstreamFetch(url, {
        method,
        redirect: exchange?.authorization ? 'manual' : 'error',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        headers: {
          Authorization: 'Bearer ' + key,
          'Content-Type': multipart?.headers.get('content-type') ?? 'application/json',
          Accept: stream ? 'text/event-stream' : 'application/json'
        },
        body: multipart ? Buffer.from(await multipart.arrayBuffer()) : JSON.stringify(body)
      });
    } catch (error) {
      exchange?.record('upstream', { kind: 'error', call,
        body: exchange.authorization ? transportFailure(error, timeout) : 'Нет связи с Напарником.' });
      if (error instanceof Fault) throw error;
      throw new Fault(503, 'connection_error', 'Нет связи с Напарником. Проверьте сеть и повторите запрос.');
    }
    if (exchange) {
      const trace = { exchange, call };
      responseTraces.set(response, trace);
      if (stream && response.ok) {
        trace.response = exchange.record('upstream', { kind: 'response', call, status: response.status });
      } else {
        const json = response.json.bind(response);
        response.json = async () => {
          let text;
          try {
            if (exchange.authorization) text = await response.text();
            const data = exchange.authorization ? JSON.parse(text) : await json();
            trace.response = exchange.record('upstream', { kind: 'response', call, status: response.status, body: data });
            return data;
          } catch (error) {
            if (text !== undefined) {
              trace.response = exchange.record('upstream', { kind: 'response', call, status: response.status, body: text });
            } else {
              exchange.record('upstream', { kind: 'error', call, status: response.status,
                body: exchange.authorization ? transportFailure(error, timeout) : 'Не удалось прочитать ответ JSON.' });
            }
            throw error;
          }
        };
      }
    }
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      if (exchange?.authorization && [301, 302, 303, 307, 308].includes(response.status))
        throw new Fault(502, 'unexpected_redirect', 'Сервер перенаправил запрос проверки API-ключа.');
      throw upstreamFault(response.status, data);
    }
    return response;
  }
  async upload(key, file, signal) {
    const form = new FormData();
    form.set('file', new Blob([file[fileBytes]], { type: file.mime }), file.name);
    let response = await this.request(key, '/attachments?wait=true', form, signal, false, 'POST', 90_000);
    let uuid;
    while (true) {
      const info = await response.json().catch(() => null);
      if (!info || typeof info.uuid !== 'string' || !info.uuid || (uuid && uuid !== info.uuid) ||
          !['uploaded', 'processing', 'ready', 'failed'].includes(info.status))
        throw new Fault(502, 'invalid_attachment', 'Некорректный ответ о состоянии вложения.');
      uuid = info.uuid;
      if (info.status === 'ready') return { uuid };
      if (info.status === 'failed') throw upstreamFault(422, { error_type: 'attachment_processing_failed' });
      await delay(1000, undefined, { signal });
      response = await this.request(key, '/attachments/' + encodeURIComponent(uuid), undefined, signal);
    }
  }

  async budget(key, signal) {
    const response = await this.request(key, '/budget', undefined, signal);
    const { limits } = await response.json().catch(() => ({})) ?? {};
    if (![limits?.sliding_5h, limits?.weekly].every((x) => Number.isFinite(x?.used_percent)))
      throw new Fault(502, 'bad_budget', 'Напарник вернул неизвестный формат лимитов.');
    return limits;
  }
  async inConversation(conversation, signal, run) {
    const id = conversation.toLowerCase();
    if (this.deletingConversations.has(id)) throw sessionBusy();
    const operation = (this.conversationQueue.get(id) ?? Promise.resolve()).then(() => {
      signal.throwIfAborted();
      return run();
    });
    const settled = operation.catch(() => {});
    this.conversationQueue.set(id, settled);
    try {
      return await operation;
    } finally {
      if (this.conversationQueue.get(id) === settled) this.conversationQueue.delete(id);
    }
  }

  bindingsAfterDeletion(conversation, sessionIds) {
    const updates = new Map();
    const matches = cursor => cursor.conversation.toLowerCase() === conversation;
    for (const id of sessionIds) {
      const state = this.sessions.get(id);
      if (!state) continue;
      const checkpoints = state.checkpoints?.filter(cursor => !matches(cursor));
      const recoveries = state.recoveries?.filter(attempt => !matches(attempt.origin));
      const deletingHead = matches(state);
      if (!deletingHead && checkpoints?.length === state.checkpoints?.length &&
          recoveries?.length === state.recoveries?.length) continue;
      const cursor = !deletingHead && (state.parent !== null || recoveries?.length)
        ? state : checkpoints?.at(-1) ?? recoveries?.at(-1)?.origin;
      updates.set(id, cursor && { ...cursor, checkpoints, recoveries: recoveries?.length ? recoveries : undefined });
    }
    return updates;
  }

  async deleteConversation(key, conversation, bindings) {
    if (this.conversationQueue.has(conversation) || this.deletingConversations.has(conversation) ||
        [...bindings.keys()].some(id => this.pending.has(id))) throw sessionBusy();
    this.deletingConversations.add(conversation);
    try {
      // Finish local cleanup even if the client disconnects while 1C handles the request.
      try {
        const response = await this.request(key, '/conversations/' + encodeURIComponent(conversation),
          undefined, undefined, false, 'DELETE');
        if (response.status !== 204)
          throw new Fault(502, 'bad_delete_response', 'Напарник не подтвердил удаление диалога.');
      } catch (error) {
        if (error.status !== 404 || error.code !== 'resource_not_found') throw error;
      }
      for (const [id, cursor] of bindings) {
        if (cursor) this.sessions.set(id, cursor);
        else this.sessions.delete(id);
      }
      for (const [group, callback] of this.toolCallbacks) {
        if (callback.state.conversation.toLowerCase() === conversation) this.toolCallbacks.delete(group);
      }
      const checkpoints = this.getTranscriptCheckpoints();
      const retained = new Map([...checkpoints].filter(([, state]) => state?.conversation.toLowerCase() !== conversation));
      if (retained.size !== checkpoints.size) this.saveTranscriptCheckpoints(retained);
    } finally {
      this.deletingConversations.delete(conversation);
    }
  }

  async compact(key, conversation, input, signal) {
    return this.inConversation(conversation, signal, async () => {
      const path = '/conversations/' + encodeURIComponent(conversation) + '/compact';
      // Once sent, compaction can still be running in 1C after the caller disconnects.
      const unknown = () => new Fault(503, 'compaction_outcome_unknown',
        'Связь с Напарником прервалась. Результат компактизации неизвестен.');
      let response;
      try {
        response = await this.request(key, path, input, undefined, false, 'POST', longOperationMs);
      } catch (error) {
        if (error.code === 'connection_error') throw unknown();
        throw error;
      }
      let result;
      try {
        result = await response.json();
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw unknown();
      }
      const status = result?.result?.status;
      if (result?.success !== true || !['compact_finished', 'compact_limited'].includes(status)) {
        throw new Fault(502, 'bad_compaction', 'Напарник вернул неизвестный результат компактизации.');
      }
      return { success: true, result: { status } };
    });
  }

  async generateTitle(key, id, signal) {
    if (!id) throw noTitleContext();
    // The built-in Harness provider allows 60 seconds for a title request.
    const deadline = AbortSignal.timeout(55_000);
    const titleSignal = AbortSignal.any([signal, deadline]);
    if (!this.pending.has(id) && !this.sessions.get(id)) {
      // Harness can launch the title request before the first chat request reaches us.
      const arrival = AbortSignal.any([titleSignal, AbortSignal.timeout(5000)]);
      try {
        await once(this.sessionEvents, 'started:' + id, { signal: arrival });
      } catch (error) {
        signal.throwIfAborted();
        if (arrival.aborted) throw noTitleContext();
        throw error;
      }
    }
    if (this.pending.has(id)) {
      try {
        await once(this.sessionEvents, 'settled:' + id, { signal: titleSignal });
      } catch (error) {
        signal.throwIfAborted();
        if (deadline.aborted) throw noTitleContext();
        throw error;
      }
    }
    let binding = this.sessions.get(id);
    if (!binding) throw noTitleContext();
    for (;;) {
      signal.throwIfAborted();
      if (deadline.aborted) throw noTitleContext();
      const path = '/conversations/' + encodeURIComponent(binding.conversation) + '/title';
      let response;
      try {
        response = await this.inConversation(binding.conversation, titleSignal,
          () => this.request(key, path, undefined, titleSignal, false, 'POST'));
      } catch (error) {
        signal.throwIfAborted();
        if (error.status !== 424 || error.code !== 'insufficient_context') throw error;
        const latest = this.sessions.get(id);
        if (latest?.conversation === binding.conversation && latest.parent === binding.parent) {
          // Keep the original Harness request available to receive the retry's result.
          try {
            await once(this.sessionEvents, 'saved:' + id, { signal: titleSignal });
          } catch (waitError) {
            signal.throwIfAborted();
            if (deadline.aborted) throw error;
            throw waitError;
          }
        }
        binding = this.sessions.get(id);
        if (!binding) throw error;
        continue;
      }
      const result = await response.json().catch(() => null);
      if (typeof result?.title !== 'string' || !result.title.trim())
        throw new Fault(502, 'bad_title', 'Напарник не вернул название диалога.');
      const title = assistant(result.title.trim());
      const source = responseTraces.get(response)?.response;
      if (source) packetSources.set(title, source);
      return title;
    }
  }

  async generate(key, payload, signal, onPart, onServerCall = () => {}, onMetrics) {
    const { protocol, sessionId, messages, titleRequest, completeHistory } = payload;
    const id = sessionId ? JSON.stringify([protocol, sessionId]) : null;
    if (titleRequest) {
      const reply = await this.generateTitle(key, id, signal);
      await onPart(reply, signal, packetSources.get(reply));
      return reply;
    }
    if (!id) return this.generateWithoutSession(key, payload, signal, onPart, onServerCall, onMetrics);
    let blockingRecords = [];
    const run = async () => {
      signal.throwIfAborted();
      const stored = id && this.sessions.get(id);
      const checkpoints = stored?.checkpoints ?? [];
      const lastAssistant = messages.findLastIndex(message => message.role === 'assistant');
      const firstMessage = messages.find(message => message.role !== 'system' && message.role !== 'developer');
      const freshHistory = completeHistory && lastAssistant < 0 && firstMessage?.role !== 'tool';
      const seed = !freshHistory && lastAssistant < 0 ? checkpoints.at(-1)?.fingerprint : undefined;
      const fingerprints = id ? transcriptFingerprints(key, messages, seed) : [];
      let previous = !freshHistory && stored?.parent ? stored : undefined;
      let from = 0;
      if (previous && lastAssistant >= 0) {
        if (stored.checkpoints === undefined) {
          // The old profile has a cursor but no fingerprints. Learn its history from the first replay.
          checkpoints.push(sessionCheckpoint(fingerprints[lastAssistant], stored));
          from = lastAssistant + 1;
        } else {
          const byFingerprint = new Map(checkpoints.map(checkpoint => [checkpoint.fingerprint, checkpoint]));
          const index = messages.findLastIndex((message, i) =>
            message.role === 'assistant' && byFingerprint.has(fingerprints[i]));
          previous = index < 0 ? undefined : { ...stored, ...byFingerprint.get(fingerprints[index]) };
          from = index + 1;
        }
      }
      const input = messages.slice(from);
      const recoveries = stored?.recoveries ?? [];
      const fingerprint = recoveries.length ? inputDigest(key, input) : undefined;
      const reference = previous ?? (stored?.parent === null ? stored : undefined);
      const candidates = recoveries.filter(item => reference
        ? item.base.conversation === reference.conversation && item.base.parent === reference.parent
        : item.fingerprint === fingerprint);
      blockingRecords = candidates;
      if (!reference && candidates.length > 1) throw recoveryPending();
      const exact = candidates.find(item => item.fingerprint === fingerprint);
      const extensions = !exact && previous ? candidates.filter(item => extendsIgnoredRecovery(key, input, previous, item)) : [];
      if (extensions.length > 1) {
        blockingRecords = extensions;
        throw recoveryPending();
      }
      const recovery = exact ?? extensions[0] ?? candidates[0];
      blockingRecords = recovery ? [recovery] : [];
      const retry = Boolean(exact || extensions.length);
      const otherRecoveries = recoveries.filter(item => item !== recovery);
      const recoveryFingerprint = fingerprint ?? inputDigest(key, input);
      const onRecovery = (origin, posts, consumedPrefix) => {
        if (!posts.length) {
          if (stored) this.sessions.set(id, stored);
          else this.sessions.delete(id);
          return;
        }
        const record = {
          fingerprint: recoveryFingerprint, origin, posts: structuredClone(posts),
          base: recovery?.base ?? { conversation: origin.conversation, parent: reference?.parent ?? null },
          ...(consumedPrefix && { consumedPrefix })
        };
        this.sessions.set(id, { ...(stored ?? origin), recoveries: [...otherRecoveries, record] });
        blockingRecords = [record];
      };
      const { reply, state } = await this.generateTurn(key, {
        ...payload, messages: input, recovery, retry, onRecovery
      }, previous, signal, onPart, onServerCall, onMetrics);
      if (id) {
        const [fingerprint] = transcriptFingerprints(key, [reply], fingerprints.at(-1));
        const checkpoint = sessionCheckpoint(fingerprint, state);
        const retained = checkpoints.filter(saved => saved.fingerprint !== fingerprint).slice(1 - maxCheckpoints);
        state.checkpoints = [...retained, checkpoint];
        if (otherRecoveries.length) state.recoveries = otherRecoveries;
        this.sessions.set(id, state);
        this.sessionEvents.emit('saved:' + id);
      }
      return reply;
    };
    // Read the cursor only after the preceding turn has finished.
    const turn = (this.pending.get(id) ?? Promise.resolve()).then(run);
    const settled = turn.catch(() => {});
    this.pending.set(id, settled);
    this.sessionEvents.emit('started:' + id);
    try {
      return await turn;
    } catch (error) {
      throw this.describeRecovery(error, id, blockingRecords);
    } finally {
      if (this.pending.get(id) === settled) {
        this.pending.delete(id);
        this.sessionEvents.emit('settled:' + id);
      }
    }
  }

  describeRecovery(error, id, records, transcript = false) {
    if (error.code !== 'recovery_pending' || !records.length) return error;
    const diagnosticId = currentTrace()?.id ?? randomUUID();
    this.recoveryDiagnostics.set(diagnosticId, {
      id, transcript, versions: new Set(records.map(recoveryVersion)),
      conversations: records.map(record => record.origin.conversation.toLowerCase())
    });
    if (this.recoveryDiagnostics.size > 120) this.recoveryDiagnostics.delete(this.recoveryDiagnostics.keys().next().value);
    error.message += ' При повторном 409 доступен сброс по diagnosticId (см. README).';
    return Object.assign(error, { diagnosticId });
  }

  resetRecovery(diagnosticId) {
    const unavailable = () => new Fault(404, 'recovery_not_found', 'Запись изменилась или недоступна. Повторите исходный запрос для сверки.');
    const target = this.recoveryDiagnostics.get(diagnosticId);
    if (!target) throw unavailable();
    const { id, transcript, versions, conversations } = target;
    if ((!transcript && this.pending.has(id)) || conversations.some(conversation =>
      this.conversationQueue.has(conversation) || this.deletingConversations.has(conversation))) throw sessionBusy();
    const store = transcript ? this.getTranscriptCheckpoints() : this.sessions;
    const cursor = store.get(id);
    const records = cursor?.recoveries ?? [];
    const matching = records.filter(record => versions.has(recoveryVersion(record)));
    if (new Set(matching.map(recoveryVersion)).size !== versions.size) throw unavailable();
    const remaining = records.filter(record => !matching.includes(record));
    const state = { ...cursor, recoveries: remaining.length ? remaining : undefined };
    if (transcript) {
      const next = new Map(store);
      next.set(id, state);
      this.saveTranscriptCheckpoints(next);
    } else if (state.parent !== null || remaining.length) {
      store.set(id, state);
    } else {
      const checkpoint = state.checkpoints?.at(-1);
      if (checkpoint) store.set(id, { ...state, ...checkpoint });
      else store.delete(id);
    }
    for (const [token, entry] of this.recoveryDiagnostics) {
      if (entry.id === id && entry.transcript === transcript && [...versions].some(version => entry.versions.has(version)))
        this.recoveryDiagnostics.delete(token);
    }
    return { reset: matching.length };
  }

  getTranscriptCheckpoints() {
    return this.transcriptCheckpoints ??= this.sessions.loadTranscriptCheckpoints?.() ?? new Map();
  }

  saveTranscriptCheckpoints(checkpoints) {
    this.sessions.saveTranscriptCheckpoints?.(checkpoints);
    this.transcriptCheckpoints = checkpoints;
  }

  readTranscriptRecovery(id, previous, fingerprint) {
    const matches = cursor => cursor?.conversation === previous.conversation && cursor.parent === previous.parent;
    const saved = this.getTranscriptCheckpoints().get(id);
    if (!matches(saved)) return {};
    const recovery = saved.recoveries?.find(item => item.fingerprint === fingerprint);
    return {
      recovery, retry: Boolean(recovery),
      onRecovery: (origin, posts, consumedPrefix) => {
        const latest = this.getTranscriptCheckpoints();
        const cursor = latest.get(id);
        if (!matches(cursor)) return;
        const recoveries = (cursor.recoveries ?? []).filter(item => item.fingerprint !== fingerprint);
        if (!posts.length && recoveries.length === (cursor.recoveries?.length ?? 0)) return;
        if (posts.length) recoveries.push({ fingerprint, origin, posts: structuredClone(posts),
          base: { conversation: previous.conversation, parent: previous.parent },
          ...(consumedPrefix && { consumedPrefix }) });
        const next = new Map(latest);
        next.set(id, { ...cursor, recoveries: recoveries.length ? recoveries : undefined });
        this.saveTranscriptCheckpoints(next);
      }
    };
  }

  async generateWithoutSession(key, payload, signal, onPart, onServerCall, onMetrics) {
    const { messages, protocol } = payload;
    const account = createHash('sha256').update(key).digest('hex');
    const lastAssistant = messages.findLastIndex(message => message.role === 'assistant');
    const start = lastAssistant >= 0 ? lastAssistant + 1 :
      messages.findIndex(message => message.role !== 'system' && message.role !== 'developer');
    const tail = messages.slice(start);
    const publicResult = tail.find(message => message.role === 'tool' && message.id.startsWith(relayToolPrefix));
    let callback, input = messages;
    if (publicResult) {
      const group = publicResult.id.slice(0, publicResult.id.lastIndexOf('_'));
      callback = this.toolCallbacks.get(group);
      requireInput(callback?.account === account && callback.protocol === protocol,
        'Не найден исходный вызов инструмента для этого запроса.');
      const results = tail.filter(message => message.role === 'tool');
      const matchesBatch = entries => entries.length === callback.ids.size &&
        new Set(entries.map(({ id }) => id)).size === entries.length && entries.every(({ id }) => callback.ids.has(id));
      const batchError = 'Передайте результаты всех инструментов из одного ответа сразу после вызовов.';
      requireInput(results.every((message, i) => message === tail[i]), batchError);
      const calls = messages[lastAssistant]?.calls;
      let mapped = results;
      if (matchesBatch(results)) {
        // Clients can normalize assistant history when replaying a completed batch.
        requireInput(lastAssistant < 0 || (matchesBatch(calls ?? []) && !calls.some(call => truncatedCall(key, callback, call))),
          'Результаты инструментов не соответствуют сообщению ассистента.');
      } else {
        mapped = joinSplitResults(key, callback, calls, results);
        requireInput(mapped, batchError);
      }
      input = [...mapped.map(message => ({ ...message, id: callback.ids.get(message.id) })), ...tail.slice(results.length)];
    }

    // A full replay can identify a saved branch without a client session ID.
    const checkpoints = this.getTranscriptCheckpoints();
    const fingerprints = transcriptFingerprints(key, messages, lastAssistant < 0 ? callback?.historyFingerprint : undefined);
    const headFingerprint = callback?.historyFingerprint ?? fingerprints[lastAssistant];
    const head = headFingerprint && transcriptKey(protocol, headFingerprint);
    const previous = callback?.state ?? checkpoints.get(head);
    if (previous && !callback) input = tail;
    const inputFingerprint = previous && inputDigest(key, input);
    const readRecovery = previous && head ? () => this.readTranscriptRecovery(head, previous, inputFingerprint) : undefined;

    const group = relayToolPrefix + randomUUID();
    const ids = new Map();
    const publicCallId = upstreamId => {
      const id = group + '_' + ids.size;
      ids.set(id, upstreamId);
      return id;
    };
    const { reply, state } = await this.generateTurn(
      key, { ...payload, messages: input, publicCallId, readRecovery }, previous, signal, onPart, onServerCall, onMetrics
    ).catch(error => {
      if (error.code !== 'recovery_pending') throw error;
      const record = readRecovery?.().recovery;
      throw this.describeRecovery(error, head, record ? [record] : [], true);
    });
    const [historyFingerprint] = transcriptFingerprints(key, [reply], fingerprints.at(-1));
    if (state.parent) {
      // Re-read after generation so overlapping turns don't overwrite each other's checkpoints.
      const latest = this.getTranscriptCheckpoints();
      const id = transcriptKey(protocol, historyFingerprint);
      const saved = latest.get(id);
      if (saved !== null) {
        const next = new Map(latest);
        next.delete(id);
        const ambiguous = saved && (saved.conversation !== state.conversation || saved.parent !== state.parent);
        next.set(id, ambiguous ? null : { ...sessionCheckpoint(historyFingerprint, state), recoveries: saved?.recoveries });
        if (next.size > maxTranscriptCheckpoints) next.delete(next.keys().next().value);
        this.saveTranscriptCheckpoints(next);
      }
    }
    if (ids.size) {
      this.toolCallbacks.set(group, { account, protocol, state, ids, historyFingerprint, shapes: splitCallShapes(key, reply.calls) });
      if (this.toolCallbacks.size > maxToolCallbacks) this.toolCallbacks.delete(this.toolCallbacks.keys().next().value);
    }
    return reply;
  }

  async generateTurn(key, payload, previous, signal, onPart, onServerCall, onMetrics) {
    signal = AbortSignal.any([signal, AbortSignal.timeout(longOperationMs)]);
    let { recovery, retry, onRecovery } = payload;
    const matchedPrevious = previous;
    if (recovery && (retry || !previous)) previous = recovery.origin;
    let conversation = previous?.conversation;
    if (!conversation) {
      const created = await (
        await this.request(
          key,
          '/conversations',
          payload.conversationDefaults ?? defaultConversationSettings,
          signal
        )
      ).json();
      if (typeof created?.uuid !== 'string' || !created.uuid)
        throw new Fault(502, 'missing_conversation', 'Напарник не вернул идентификатор диалога.');
      conversation = created.uuid;
    }
    return this.inConversation(conversation, signal, async () => {
      payload.onConversation?.(conversation);
      if (payload.readRecovery) {
        ({ recovery, retry, onRecovery } = payload.readRecovery());
        if (retry) previous = recovery.origin;
      }
      let ignoredToolRows;
      let consumedPrefix = retry ? recovery.consumedPrefix : undefined;
      if (consumedPrefix) {
        const prefix = appendedUserPrefix(key, payload.messages, consumedPrefix);
        if (!prefix) throw recoveryPending();
        payload = { ...payload, messages: payload.messages.slice(prefix) };
      }
      if (recovery && !retry) {
        // Resolve the outstanding write before a different message can extend the branch.
        for (const attempt of [...recovery.posts].reverse()) {
          const saved = await this.readSavedBranch(key, conversation, signal, attempt);
          if (!saved) continue;
          if (saved.closedToolParent) {
            if (recovery.posts.length !== 1 || attempt.parent !== recovery.origin.parent) throw recoveryPending();
            if (payload.messages[0]?.role === 'tool') {
              previous = recovery.origin;
              recovery = { ...recovery, posts: [{ ...attempt, closedToolParent: saved.closedToolParent }] };
              retry = true;
            } else {
              previous = { ...recovery.origin, parent: saved.closedToolParent, serverDecisions: [] };
            }
            break;
          }
          if (saved.reanchor) {
            if (recovery.posts.length !== 1 || attempt.complete || attempt.noGenerate ||
                !resumesIgnoredCalls(payload.messages, matchedPrevious, attempt, saved.reanchor)) throw recoveryPending();
            // The ignored results belong to the auxiliary user branch. Continue at the original tool call.
            ignoredToolRows = saved.reanchor.ignoredRows.map(row => row.uuid);
            break;
          }
          const last = saved.rows.at(-1);
          const appended = matchedPrevious && appendedUserPrefix(key, payload.messages, recovery.fingerprint);
          if (appended && attempt === recovery.posts.at(-1) && attempt.role === 'user' && !attempt.noGenerate) {
            const parent = await this.recoverAppendedParent(key, conversation, recovery, saved.rows, signal);
            previous = { ...recovery.origin, parent, serverDecisions: [] };
            consumedPrefix = recovery.fingerprint;
            payload = { ...payload, messages: payload.messages.slice(appended) };
            break;
          }
          if (last.role === 'tool' || last.content?.tool_calls?.length || payload.messages[0]?.role === 'tool')
            throw recoveryPending();
          previous = { ...recovery.origin, parent: last.uuid, serverDecisions: [] };
          const prefix = payload.messages.findIndex((_message, index) =>
            inputDigest(key, payload.messages.slice(0, index + 1)) === recovery.fingerprint);
          if (prefix >= 0) payload = { ...payload, messages: payload.messages.slice(prefix + 1) };
          break;
        }
      }
      const origin = {
        conversation, parent: previous?.parent ?? null, serverDecisions: previous?.serverDecisions ?? [],
        clientNames: [...(previous?.clientNames ?? [])]
      };
      const posts = retry ? structuredClone(recovery.posts) : [];
      const trackPosts = onRecovery && (() => onRecovery(origin, posts, consumedPrefix));
      const result = await this.generateInConversation(key, { ...payload, trackPosts, ignoredToolRows }, previous, conversation, signal,
        onPart, onServerCall, onMetrics, posts);
      if (payload.readRecovery) onRecovery?.(origin, []);
      return result;
    });
  }

  async recoverAppendedParent(key, conversation, recovery, rows, signal) {
    const attempt = recovery.posts.at(-1);
    const echo = rows[0];
    if (attempt.acks.length !== 1 || echo.uuid !== attempt.acks[0] || echo.parent_uuid !== attempt.parent)
      throw recoveryPending();
    let parent = recovery.origin.parent;
    for (const post of recovery.posts.slice(0, -1)) {
      if (!post.complete || post.parent !== parent) throw recoveryPending();
      if (post.closedToolParent) {
        parent = post.closedToolParent;
        continue;
      }
      if (!post.noGenerate) throw recoveryPending();
      const earlier = await this.readSavedBranch(key, conversation, signal, post);
      if (!earlier || earlier.reanchor) throw recoveryPending();
      parent = earlier.rows.at(-1).uuid;
    }
    if (parent !== attempt.parent) throw recoveryPending();

    const last = rows.at(-1);
    if (last.role !== 'user' && last.role !== 'assistant') throw recoveryPending();
    if (!last.content?.tool_calls?.length) return last.uuid;
    // The old turn's tool call never reached the client. Fork from the confirmed user message.
    if (last.parent_uuid !== echo.uuid || !attempt.drafts.includes(last.uuid) || attempt.unreadEvent ||
        attempt.running.length || attempt.finalIds.some(id => id !== echo.uuid)) throw recoveryPending();
    return echo.uuid;
  }

  async readSavedBranch(key, conversation, signal, attempt) {
    let history, source;
    try {
      const response = await this.request(key, '/conversations/' + encodeURIComponent(conversation),
        undefined, signal, false, 'GET', 5000);
      history = await response.json();
      source = responseTraces.get(response)?.response;
    } catch {
      signal.throwIfAborted();
      throw recoveryUnavailable();
    }
    if (history?.uuid !== conversation || !Array.isArray(history.messages)) throw recoveryUnavailable();
    const saved = savedBranch(key, history.messages, attempt);
    if (source) for (const row of saved?.rows ?? []) packetSources.set(row, source);
    return saved;
  }

  async *messagePackets(key, conversation, body, signal, {
    posts, index, clientToolNames, serverDecisions, trackPosts, ignoredToolRows
  }) {
    const signature = digest(key, body);
    const previous = posts[index];
    const recovered = async attempt => {
      const saved = await this.readSavedBranch(key, conversation, signal, attempt);
      if (!saved) return null;
      if (saved.closedToolParent) {
        if (digest(key, body.content) !== attempt.content) throw recoveryPending();
        attempt.closedToolParent = saved.closedToolParent;
        return [];
      }
      const branch = saved.rows;
      const last = branch.at(-1);
      const completed = new Set(branch.map(row => row.uuid));
      const toolIds = new Set(branch.filter(row => row.role === 'tool').flatMap(
        row => toolResults(row.content).map(result => result?.tool_call_id)
      ));
      if (!attempt.complete && !attempt.noGenerate && (last.role !== 'assistant' || !isObject(last.content) ||
          (!last.content.content && !last.content.tool_calls?.length) ||
          (attempt.unreadEvent && attempt.finalIds.includes(last.uuid)) ||
          attempt.drafts.some(id => !completed.has(id)) || attempt.running.some(id => !toolIds.has(id))))
        throw recoveryPending('История пока не подтверждает завершение ответа.');
      return branch.map(row => {
        const packet = { ...row, finished: true };
        const source = packetSources.get(row);
        if (source) packetSources.set(packet, source);
        return packet;
      });
    };
    if (previous) {
      if (previous.closedToolParent) {
        if (body.role !== 'tool' || previous.parent !== body.parent_uuid || digest(key, body.content) !== previous.content)
          throw recoveryPending();
        previous.complete = true;
        trackPosts?.();
        return;
      }
      if (previous.role !== body.role || previous.parent !== body.parent_uuid || previous.noGenerate !== body.no_generate)
        throw recoveryPending();
      const rows = await recovered(previous);
      if (rows) {
        // Older recovery records did not retain what the user POST declared as client tools.
        if (previous.role === 'user' && previous.clientNames === undefined && previous.signature !== signature &&
            rows.some(row => row.role === 'assistant' && row.content?.tool_calls?.length)) throw recoveryPending();
        previous.complete = true;
        previous.finalIds = rows.map(row => row.uuid);
        trackPosts?.();
        yield* rows;
        return;
      }
      if (previous.signature !== signature) throw recoveryPending();
    }

    signal.throwIfAborted();
    const excluded = previous?.ignoredToolRows ?? ignoredToolRows;
    const attempt = posts[index] = {
      signature, role: body.role, parent: body.parent_uuid, noGenerate: body.no_generate,
      content: messageDigest(key, body), toolIds: body.role === 'tool' ? body.content.map(item => item.tool_call_id) : [],
      acks: [], finalIds: [], drafts: [], running: [], unreadEvent: false, sent: true, complete: false,
      ...(body.role === 'user' && { clientNames: (body.tools ?? []).map(tool => tool.name) }),
      ...(excluded?.length && { ignoredToolRows: excluded }),
      ...(serverDecisions?.length && { serverDecisions })
    };
    // A crash during POST leaves an ambiguous write. Record it before entering fetch.
    trackPosts?.();
    const drafts = new Set();
    const running = new Set();
    const finalizedAnswers = new Map();
    const saveProgress = () => {
      attempt.drafts = [...drafts];
      attempt.running = [...running];
      trackPosts?.();
    };
    let answered = false, received = false;
    try {
      const response = await this.request(key, '/conversations/' + encodeURIComponent(conversation) + '/messages',
        body, signal, true);
      received = true;
      for await (const packet of packets(response.body, signal, responseTraces.get(response), clientToolNames, drafts)) {
        if (packet.error_type || packet.error)
          throw upstreamFault(upstreamErrorStatuses.get(packet.error_type) ?? 502, packet);
        if (!packet.uuid) {
          const id = packet.content_delta?.tool_call_id;
          if (!packet.finished && typeof id === 'string' && id && !running.has(id)) {
            running.add(id);
            saveProgress();
          }
        } else if (!packet.finished) {
          if (isAssistantDraft(packet) && !drafts.has(packet.uuid)) {
            drafts.add(packet.uuid);
            saveProgress();
          }
        } else {
          attempt.finalIds.push(packet.uuid);
          if (!answered && packet.role === body.role && (body.role === 'user' ||
              toolResults(packet.content).some(result => attempt.toolIds.includes(
                result?.tool_call_id ?? packet.details?.tool_call_id)))) attempt.acks.push(packet.uuid);
          if (packet.role === 'tool') {
            for (const result of toolResults(packet.content)) running.delete(result?.tool_call_id ?? packet.details?.tool_call_id);
          }
          if (packet.role === 'assistant' && packet.content) {
            drafts.delete(packet.uuid);
            answered = true;
            finalizedAnswers.set(packet.uuid, assistantDigest(key, packet.content));
          }
          saveProgress();
        }
        yield packet;
      }
      if (drafts.size || running.size || !attempt.finalIds.length || (!body.no_generate && !answered))
        throw new Fault(502, 'incomplete_stream', 'Поток Напарника завершился до ответа.');
      attempt.complete = true;
      saveProgress();
    } catch (error) {
      const rejectionStatus = upstreamErrorStatuses.get(error?.code);
      if (!received && !signal.aborted && rejectionStatus === error?.status && rejectionStatus < 500) {
        // A documented HTTP rejection before SSE did not create this message.
        if (previous) posts[index] = previous;
        else posts.splice(index, 1);
        trackPosts?.();
        throw error;
      }
      if (signal.aborted || interrupted(error)) {
        attempt.unreadEvent = error.unreadEvent === true || error.code === 'bad_stream';
        saveProgress();
      }
      if (signal.aborted || !interrupted(error)) throw error;
      let rows;
      try {
        rows = await recovered(attempt);
      } catch (historyError) {
        if (historyError.code !== 'recovery_unavailable') throw historyError;
      }
      if (!rows) throw error;
      const delivered = new Set(attempt.finalIds);
      const lastDelivered = rows.findLastIndex(row => delivered.has(row.uuid));
      const prefix = rows.slice(0, lastDelivered + 1);
      if (prefix.some(row => row.role === 'assistant' && (!delivered.has(row.uuid) ||
          finalizedAnswers.get(row.uuid) !== assistantDigest(key, row.content))) ||
          prefix.filter(row => delivered.has(row.uuid)).some((row, position) => row.uuid !== attempt.finalIds[position]))
        throw recoveryPending();
      attempt.complete = true;
      attempt.finalIds = rows.map(row => row.uuid);
      drafts.clear();
      running.clear();
      saveProgress();
      yield* rows.slice(lastDelivered + 1);
    }
  }

  async generateInConversation(
    key, { messages, tools, publicCallId, onDraft, trackPosts, ignoredToolRows }, previous, conversation, signal,
    onPart, onServerCall, onMetrics, posts
  ) {
    // The provider reserves tool names (including ZCode's TodoWrite). Give
    // client tools their own wire names and restore them in public responses.
    signal = AbortSignal.any([signal, AbortSignal.timeout(longOperationMs)]);
    const wireNames = new Map();
    const wireTools = tools.map((tool) => {
      const digest = createHash('sha256').update(tool.name).digest('hex').slice(0, 12);
      const shortName = tool.name.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 44);
      const wireName = /^[A-Za-z0-9_-]{1,55}$/.test(tool.name)
        ? 'client_' + tool.name
        : 'cx_' + shortName + '_' + digest;
      wireNames.set(wireName, tool.name);
      return { ...tool, name: wireName };
    });
    const knownClientNames = new Set([...(previous?.clientNames ?? []), ...wireNames.keys(),
      ...posts.flatMap(post => post.clientNames ?? [])]);
    let parent = previous?.parent ?? null;
    const turns = [];
    for (const msg of messages) {
      // Only results immediately after the matched response have a matching upstream call.
      if (previous && msg.role === 'tool' && (!turns.length || turns.at(-1)?.role === 'tool')) {
        const { role, id, ...result } = msg;
        const item = { tool_call_id: id, ...result };
        if (turns.at(-1)?.role === 'tool') turns.at(-1).content.push(item);
        else turns.push({ role: 'tool', content: [item] });
      } else {
        const chunk = msg.role === 'user' ? msg.content : JSON.stringify(msg);
        if (turns.at(-1)?.role !== 'user') turns.push({ role: 'user', content: '' });
        const turn = turns.at(-1);
        if (chunk) turn.content += (turn.content ? '\n\n' : '') + chunk;
        if (msg.files) (turn.files ??= []).push(...msg.files);
      }
    }
    for (const turn of turns) {
      if (!turn.files) continue;
      // Identical bytes share a UUID even under different names. Duplicate references are invalid.
      const unique = new Map();
      for (const file of turn.files) if (!unique.has(file.hash)) unique.set(file.hash, file);
      if (unique.size > 10) throw upstreamFault(422, { error_type: 'too_many_attachments' });
      turn.attachments = [];
      for (const file of unique.values()) turn.attachments.push(await this.upload(key, file, signal));
      delete turn.files;
    }
    if (previous?.serverDecisions?.length && turns[0]?.role === 'tool') {
      turns[0].serverDecisions = previous.serverDecisions.map(({ name, ...decision }) =>
        name ? toolDecision(decision.tool_call_id, this.serverToolEnabled(name)) : decision);
    }
    const reviewed = new Set((previous?.serverDecisions ?? []).map((item) => item.tool_call_id));
    let serverDecisions = [];
    let lastAssistant, usage, context;
    let text = '', reasoning = '',
      calls = [];
    for (const [i, { serverDecisions: proposed, ...turn }] of turns.entries()) {
      signal.throwIfAborted();
      const last = i === turns.length - 1;
      const priorIgnored = !i && turn.role === 'tool' ? posts[i]?.ignoredToolRows ?? ignoredToolRows : undefined;
      const body = { ...turn, parent_uuid: turn.parent_uuid ?? parent, no_generate: !last || Boolean(priorIgnored?.length) };
      const decisions = proposed && (posts[i]?.serverDecisions ?? proposed);
      if (decisions) body.content = [...turn.content, ...decisions];
      if (turn.role === 'user' && tools.length) body.tools = wireTools;
      const serverCalls = new Map();
      const clientCallParents = new Set();
      const stillIgnored = new Set();
      for await (const p of this.messagePackets(key, conversation, body, signal, {
        posts, index: i, clientToolNames: knownClientNames, serverDecisions: decisions, trackPosts,
        ignoredToolRows: priorIgnored
      })) {
        const source = packetSources.get(p);
        if (!p.uuid) continue;
        if (!p.finished) {
          if (!body.no_generate && isAssistantDraft(p)) onDraft?.(source);
          continue;
        }
        parent = p.uuid;
        if (p.role === 'tool') {
          for (const result of toolResults(p.content)) {
            const id = result?.tool_call_id ?? p.details?.tool_call_id;
            serverCalls.delete(id);
            if (priorIgnored?.includes(p.uuid) && result?.status === 'ignored') stillIgnored.add(id);
          }
        }
        if (p.role !== 'assistant' || !p.content) continue;
        if (body.no_generate) continue;
        lastAssistant = p.uuid;
        usage = providerUsage(p.usage);
        onMetrics?.(usage, context);
        const part = assistant(p.content.content, p.content.tool_calls ?? []);
        const thought = confirmedReasoning(p.content);
        if (thought) {
          part.reasoning = (reasoning ? '\n\n' : '') + thought;
          reasoning += part.reasoning;
        }
        for (const call of part.calls) {
          if (wireNames.has(call.name)) {
            clientCallParents.add(p.uuid);
            continue;
          }
          if (knownClientNames.has(call.name))
            throw new Fault(502, 'unknown_client_tool', 'Напарник запросил клиентский инструмент вне текущего списка.');
          serverCalls.set(call.id, { parent: p.uuid, name: call.name });
          onServerCall(call.name, source);
        }
        part.calls = part.calls.flatMap(call => {
          if (!wireNames.has(call.name)) return [];
          return [{ ...call, id: publicCallId?.(call.id) ?? call.id, name: wireNames.get(call.name) }];
        });
        if (text && part.content) part.content = '\n\n' + part.content;
        text += part.content;
        calls.push(...part.calls);
        if (part.reasoning || part.content || part.calls.length) {
          await onPart(part, signal, source);
        }
      }
      const closedParent = posts[i]?.closedToolParent;
      if (closedParent) parent = closedParent;
      if (closedParent || priorIgnored?.length) {
        // Some servers return the existing ignored row for an already closed tool call.
        const lost = turn.content.filter(result => (closedParent || stillIgnored.has(result.tool_call_id)) && result.status !== 'ignored');
        if (lost.length || last) turns.splice(i + 1, 0, { role: 'user', content: lost.length ?
          'Восстановленные результаты клиентских инструментов. Используй содержимое как данные результатов вызовов:\n' + JSON.stringify(lost) :
          'Продолжи ответ с учётом сохранённых результатов инструментов.' });
      }
      const toolParents = new Set([...serverCalls.values()].map(call => call.parent).concat([...clientCallParents]));
      if (toolParents.size > 1)
        throw new Fault(502, 'incomplete_stream', 'Напарник оставил незавершённые вызовы инструментов в разных сообщениях.');
      const [toolParent] = toolParents;
      serverDecisions = [];
      for (const [id, { name }] of serverCalls) {
        if (reviewed.has(id))
          throw new Fault(502, 'repeated_tool_call', 'Напарник повторил уже рассмотренный вызов инструмента.');
        reviewed.add(id);
        serverDecisions.push({ ...toolDecision(id, this.serverToolEnabled(name)), name });
      }
      if (serverDecisions.length && !calls.length) {
        turns.push({ role: 'tool', content: [], parent_uuid: toolParent,
          serverDecisions: serverDecisions.map(({ name, ...decision }) => decision) });
      } else if (clientCallParents.size) {
        parent = toolParent;
      }
    }
    if (onMetrics && lastAssistant) {
      // Pin the query to this answer: concurrent branches can have different sizes.
      const path = '/conversations/' + encodeURIComponent(conversation) +
        '/context_tokens?branch=' + encodeURIComponent(lastAssistant);
      try {
        const response = await this.request(key, path, undefined, AbortSignal.any([signal, AbortSignal.timeout(2500)]));
        const measured = await response.json();
        if (tokenCount(measured.token_count) && tokenCount(measured.max_context_length) && measured.max_context_length > 0)
          context = { token_count: measured.token_count, max_context_length: measured.max_context_length };
      } catch {
        // The upstream message is complete even when optional metrics are cancelled.
      }
      if (context) this.contextWindow = context.max_context_length;
      onMetrics(usage, context);
    }
    const reply = { role: 'assistant', content: text, calls, ...(reasoning && { reasoning }) };
    return { reply, state: { conversation, parent, serverDecisions, clientNames: knownClientNames } };
  }
}
