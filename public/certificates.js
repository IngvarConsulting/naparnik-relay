import { panelRequest } from './panel.js';

const byId = id => document.getElementById(id);

function element(tag, text) {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

export function certificateInfo(cert) {
  const list = document.createElement('dl');
  list.className = 'certificate-fields';
  for (const [label, value] of [
    ['Адрес', cert.host], ['Владелец', cert.subject], ['Кем выдан', cert.issuer],
    ['Действует с', new Date(cert.validFrom).toLocaleString('ru-RU')],
    ['Действует до', new Date(cert.validTo).toLocaleString('ru-RU')],
    ['Отпечаток SHA-256', cert.fingerprint], ['Серийный номер', cert.serial]
  ]) list.append(element('dt', label), element('dd', value));
  return list;
}

export function certificateSettings() {
  const list = byId('certificate-list');
  const status = byId('certificate-status');
  const reload = byId('certificate-reload');
  function render({ trusted }) {
    list.replaceChildren();
    for (const cert of trusted) {
      const details = document.createElement('details');
      const pem = document.createElement('details');
      pem.append(element('summary', 'Сертификат в формате PEM'), element('pre', cert.pem));
      const revoke = element('button', 'Отозвать доверие');
      revoke.className = 'secondary';
      revoke.type = 'button';
      revoke.onclick = async () => {
        revoke.disabled = true;
        try {
          render(await panelRequest('certificates', 'DELETE', { fingerprint: cert.fingerprint }));
          status.textContent = 'Доверие отозвано.' + (list.childElementCount ? '' : ' Список исключений пуст.');
        } catch (error) {
          status.textContent = error.message;
          reload.hidden = false;
          revoke.disabled = false;
        }
      };
      details.append(element('summary', cert.subject), certificateInfo(cert), pem, revoke);
      list.append(details);
    }
    status.textContent = trusted.length ? '' : 'Список исключений пуст.';
    reload.hidden = true;
  }
  async function load() {
    try { render(await panelRequest('certificates')); }
    catch (error) { status.textContent = error.message; reload.hidden = false; }
  }
  reload.onclick = load;
  window.addEventListener('focus', load);
  load();
}
