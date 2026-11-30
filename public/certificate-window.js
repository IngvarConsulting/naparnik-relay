import { certificateInfo } from './certificates.js';
import { panelRequest } from './panel.js';

const $ = id => document.getElementById(id);
const changes = new BroadcastChannel('relay-certificates');
let current;
let saving = false;
let revision = 0;

async function load() {
  if (saving) return;
  const request = ++revision;
  try {
    const { pending } = await panelRequest('certificates');
    if (request !== revision) return;
    $('certificate-error').textContent = '';
    $('certificate-status').textContent = pending ? '' : 'Нет сертификатов, ожидающих подтверждения.';
    $('certificate-request').hidden = !pending;
    if (pending && current?.id !== pending.id) {
      $('certificate-info').replaceChildren(certificateInfo(pending));
      $('certificate-cancel').focus();
    }
    current = pending;
  } catch (error) {
    if (request !== revision) return;
    current = null;
    $('certificate-request').hidden = true;
    $('certificate-error').textContent = error.message;
    $('certificate-status').textContent = '';
  }
}

async function decide(approve) {
  if (!current || saving) return;
  saving = true;
  ++revision;
  $('certificate-approve').disabled = $('certificate-cancel').disabled = true;
  try {
    await panelRequest(approve ? 'certificates' : 'certificates/dismiss', 'POST', { id: current.id });
    changes.postMessage(current.id);
    current = null;
    $('certificate-request').hidden = true;
    $('certificate-status').textContent = approve ? 'Доверие сохранено.' : 'Запрос отменён.';
    window.close();
    // Native webviews let the host close the auxiliary window on navigation.
    if (!window.closed) location.replace('/certificate-trust.html?finished');
  } catch (error) {
    saving = false;
    if (error.code === 'certificate_changed') await load();
    $('certificate-error').textContent = error.message;
  } finally {
    saving = false;
    $('certificate-approve').disabled = $('certificate-cancel').disabled = false;
  }
}

$('certificate-cancel').onclick = () => decide(false);
$('certificate-approve').onclick = () => decide(true);
document.addEventListener('keydown', e => { if (e.key === 'Escape' && current) decide(false); });
try {
  const token = location.hash.slice(1);
  if (token) {
    history.replaceState(null, '', location.pathname);
    await panelRequest('session', 'POST', { token });
  }
  await load();
  window.addEventListener('focus', load);
  setInterval(() => { if (!document.hidden) load(); }, 5000);
} catch (error) {
  $('certificate-status').textContent = error.message;
}
