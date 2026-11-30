import { panelRequest as api } from './panel.js';
const $ = (id) => document.getElementById(id);
let state,
  profile = 'zcode',
  toastTimer,
  opening = true,
  pending = false;
let retryAccountKey;
let certificateRequest;
function openCertificateWindow() {
  const popup = window.open('/certificate-trust.html', 'relay-certificate', 'popup,width=540,height=620,resizable=yes');
  popup?.focus();
  return popup;
}
$('certificate-notice').querySelector('a').addEventListener('click', event => {
  if (state?.mode !== 'desktop' && openCertificateWindow()) event.preventDefault();
});
function showCertificate(request) {
  if (!request || request.id === certificateRequest?.id) return;
  certificateRequest = request;
  $('certificate-notice').hidden = false;
  if (state?.mode !== 'desktop') openCertificateWindow();
}

async function checkCertificate() {
  const { pending: request, trusted } = await api('certificates');
  if (request) return showCertificate(request);
  if (!certificateRequest || pending) return;
  const approved = trusted.some(cert => cert.fingerprint === certificateRequest.fingerprint);
  certificateRequest = undefined;
  $('certificate-notice').hidden = true;
  const retryLogin = approved && retryAccountKey && retryAccountKey === $('secret').value && !$('auth').hidden;
  retryAccountKey = undefined;
  if (retryLogin) await account(false);
  else if (approved) await update(true);
}
const certificateChanges = new BroadcastChannel('relay-certificates');
certificateChanges.onmessage = () => checkCertificate().catch(e => toast(e.message));
function toast(message) {
  clearTimeout(toastTimer);
  $('toast').textContent = message;
  toastTimer = setTimeout(() => ($('toast').textContent = ''), 2500);
}
function pick(p) {
  profile = p;
  const z = p === 'zcode';
  for (const name of ['zcode', 'dsh']) $(name).setAttribute('aria-pressed', String(name === p));
  $('url').textContent = (state?.origin || location.origin) + (z ? '/v1' : '');
}
function render(data) {
  state = data;
  showCertificate(data.certificateRequest);
  const ok = data.configured && data.limits && !data.problem;
  const exhausted = data.problem?.code === 'budget_exceeded' ||
    (ok && Object.values(data.limits).some((x) => x.used_percent >= 100));
  $('headline').textContent = exhausted ? 'Лимит исчерпан' :
    data.problem?.code === 'no_active_tariff' ? 'Тариф не активен' : data.problem ? 'Проверить связь' :
    ok ? 'Подключено' : data.configured ? 'Проверяем…' : 'Подключить';
  $('home').classList.remove('offline');
  $('quota').hidden = false;
  $('subtitle').hidden = true;
  $('manage').disabled = false;
  $('manage').title = data.configured ? 'Настроить аккаунт' : 'Подключить аккаунт';
  $('manage').classList.toggle('ready', Boolean(ok && !exhausted));
  $('refresh').hidden = !data.configured;
  $('model').textContent = data.model;
  for (const button of document.querySelectorAll('.copy')) button.disabled = false;
  renderLimits(data.limits, data.configured, data.problem);
  pick(profile);
  if (opening) {
    opening = false;
    if (!location.hash && (!data.configured || data.problem?.status === 401)) {
      history.replaceState(null, '', '#home');
      openSignInNotice();
    }
    if ($('auth').hidden) showPage();
  }
}
function renderLimits(limits, configured, problem) {
  const hint = [];
  for (const [id, field, label] of [['hours', 'sliding_5h', 'За 5 часов'], ['week', 'weekly', 'За неделю']]) {
    const limit = limits?.[field];
    const value = Number.isFinite(limit?.used_percent) ? limit.used_percent : null;
    const percent = value === null ? 0 : Math.max(0, Math.min(100, value));
    const display = value === null ? '—' : value.toLocaleString('ru-RU', { maximumFractionDigits: 1 }) + ' %';
    $(id + '-value').textContent = display;
    $(id + '-ring').setAttribute('stroke-dasharray', percent + ' ' + (100 - percent));
    $(id).value = percent;
    $(id + '-reset').textContent = limit?.resets_at ? 'Обновится ' +
      new Date(limit.resets_at).toLocaleString('ru-RU', {day:'numeric', month:'short',hour:'2-digit',minute:'2-digit'}) : '';
    hint.push(label + ': ' + display);
  }
  $('quota').querySelector('summary').title = hint.join(' · ');
  $('quota-note').textContent = limits ? (problem ? 'Показаны данные последней успешной проверки.' : '') :
    configured ? 'Лимиты временно недоступны.' : 'Подключите аккаунт, чтобы увидеть лимиты.';
}
function offline(e) {
  $('home').classList.add('offline');
  $('quota').open = false;
  $('quota').hidden = true;
  $('headline').textContent = 'Панель недоступна';
  $('subtitle').textContent = e.message;
  $('subtitle').hidden = false;
  $('manage').disabled = true;
  $('manage').classList.remove('ready');
  renderLimits(null, Boolean(state?.configured));
  for (const button of document.querySelectorAll('.copy')) button.disabled = true;
}
for (const name of ['zcode', 'dsh']) $(name).onclick = () => pick(name);
for (const button of document.querySelectorAll('.copy'))
  button.onclick = async () => {
    const id = button.dataset.copy;
    try {
      await navigator.clipboard.writeText(id === 'key' ? state.localKey : $(id).textContent);
      toast('Скопировано');
    } catch {
      toast('Браузер заблокировал буфер обмена. Разрешите копирование.');
    }
  };
function showAuthError(message, diagnosticId) {
  $('error').textContent = message || '';
  const link = $('auth-diagnostics');
  link.hidden = !diagnosticId;
  if (diagnosticId) link.href = '/auth-diagnostics.html?attempt=' + encodeURIComponent(diagnosticId);
  else link.removeAttribute('href');
}
function showPage() {
  const auth = location.hash === '#account' && Boolean(state);
  $('home').hidden = auth;
  $('auth').hidden = !auth;
  $('quota').open = false;
  $('account').reset();
  showAuthError();
  if (auth) {
    $('remember').checked = !state.configured || state.saved;
    $('auth-state').hidden = Boolean(state.problem);
    $('auth-state').textContent = state.configured ? 'Аккаунт подключён' : 'Подключите аккаунт по API-ключу.';
    showAuthError(state.problem?.message, state.problem?.diagnosticId);
    $('unlink').hidden = !state.configured;
    $('secret').placeholder = state.configured ? 'Введите новый ключ' : 'Вставьте ключ';
    $('connect').textContent = state.configured ? 'Заменить ключ' : 'Подключить';
    if (!state.configured || state.problem?.status === 401) $('secret').focus();
    else $('auth-title').focus();
  } else {
    $('manage').focus({preventScroll:true});
  }
}
function openSignInNotice() {
  location.assign('/before-sign-in.html');
}
$('manage').onclick = openSignInNotice;
window.addEventListener('hashchange', showPage);
document.addEventListener('click', event => {
  if (!$('quota').contains(event.target)) $('quota').open = false;
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && $('quota').open) {
    $('quota').open = false;
    $('quota').querySelector('summary').focus();
  }
});
async function account(remove) {
  pending = true;
  $('connect').disabled = $('unlink').disabled = true;
  showAuthError();
  $('connect').textContent = remove ? 'Отключаем…' : 'Проверяем…';
  try {
    render(
      await api(
        'account',
        remove ? 'DELETE' : 'POST',
        remove ? undefined : { key: $('secret').value, remember: $('remember').checked }
      )
    );
    $('secret').value = '';
    location.hash = 'home';
    toast(remove ? 'Аккаунт отключён' : 'Аккаунт подключён');
  } catch (e) {
    showAuthError(e.message, e.diagnosticId);
    if (e.code === 'certificate_trust_required') {
      retryAccountKey = $('secret').value;
      await checkCertificate().catch(error => showAuthError(error.message));
    }
  } finally {
    pending = false;
    $('connect').disabled = $('unlink').disabled = false;
    $('connect').textContent = state?.configured ? 'Заменить ключ' : 'Подключить';
  }
}
$('account').onsubmit = (e) => {
  e.preventDefault();
  account(false);
};
$('unlink').onclick = () => account(true);
async function update(check = false) {
  if (pending) return;
  pending = true;
  $('refresh').disabled = true;
  $('refresh').textContent = 'Проверяем…';
  try {
    render(await api(check ? 'refresh' : 'state', check ? 'POST' : 'GET'));
  } catch (e) {
    offline(e);
  } finally {
    pending = false;
    $('refresh').textContent = 'Обновить';
    $('refresh').disabled = false;
  }
}
$('refresh').onclick = () => update(true);
window.addEventListener('relay-panel-opened', () => {
  opening = true;
  update();
});
pick(profile);

try {
  const token = location.hash.slice(1);
  if (token && token !== 'account' && token !== 'home' && token !== 'tools') {
    history.replaceState(null, '', location.pathname);
    await api('session', 'POST', { token });
  }
  await update(true);
  setInterval(() => {
    if (certificateRequest && !pending) checkCertificate().catch(() => {});
    else if (!document.hidden && $('auth').hidden)
      update(Boolean(state?.configured && state.problem?.code !== 'certificate_trust_required' &&
        Date.now() - new Date(state.checked).getTime() > 60000));
    else if (!document.hidden && !pending) checkCertificate().catch(() => {});
  }, 5000);
} catch (e) {
  offline(e);
}
