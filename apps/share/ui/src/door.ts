import { request, type Credentials } from './api.js';
import { alertBox, append, button, h, tile } from './dom.js';
import { doorFailure, doorStateText, doorTokenFromPath, isDoorGuestState } from './door-logic.js';
import { loadShareLang, tr } from './i18n.js';
import { doorDict } from './texts.js';

const t = tr(doorDict);
await loadShareLang();

/**
 * M39 Teil 2 guest door page (/s/d/<token>), the only door page the gateway serves.
 * One button with a confirmation step. Nothing about the home is shown.
 */

const LIGHT = window.matchMedia('(prefers-color-scheme: light)');
const applyTheme = (): void => {
  document.documentElement.dataset.theme = LIGHT.matches ? 'light' : 'dark';
};
applyTheme();
LIGHT.addEventListener('change', applyTheme);

const root = document.getElementById('app');
if (!root) throw new Error('no #app');
const app: HTMLElement = root;
const live = h('div', { class: 'hz-sr', 'aria-live': 'polite' });
const token = doorTokenFromPath(window.location.pathname);
const cred: Credentials = { token: token ?? '', pin: null };

const line = h('p', { class: 'sh-text' });
const out = h('div', { class: 'sh-slot' });
const openBtn = button({ label: t('open'), variant: 'primary', icon: 'door' });
const sureBtn = button({ label: t('sure'), variant: 'primary', icon: 'door' });
const backBtn = button({ label: t('cancel'), variant: 'ghost' });
const actions = h('div', { class: 'hz-form-actions' }, openBtn);

function say(text: string): void {
  live.textContent = '';
  window.setTimeout(() => (live.textContent = text), 30);
}

function dead(title: string, text: string): void {
  actions.replaceChildren();
  line.textContent = '';
  out.replaceChildren(alertBox('warn', title, text));
  say(title);
}

async function load(): Promise<void> {
  const r = await request(cred, { path: '/s/api/door', guard: isDoorGuestState });
  if (r.ok) {
    line.textContent = doorStateText(r.data);
    return;
  }
  const m = doorFailure(r.failure);
  if (m.final) dead(m.title, m.text);
  else out.replaceChildren(alertBox('warn', m.title, m.text));
}

async function press(): Promise<void> {
  sureBtn.disabled = true;
  const r = await request(cred, {
    method: 'POST',
    path: '/s/api/door/open',
    body: { confirm: true },
    guard: isDoorGuestState,
  });
  sureBtn.disabled = false;
  actions.replaceChildren(openBtn);
  if (r.ok) {
    line.textContent = doorStateText(r.data);
    out.replaceChildren(alertBox('ok', t('isOpen')));
    say(t('isOpen'));
    return;
  }
  const m = doorFailure(r.failure);
  if (m.final) dead(m.title, m.text);
  else {
    out.replaceChildren(alertBox('crit', m.title, m.text));
    say(m.title);
  }
}

openBtn.addEventListener('click', () => {
  out.replaceChildren();
  actions.replaceChildren(sureBtn, backBtn);
  sureBtn.focus();
});
backBtn.addEventListener('click', () => {
  actions.replaceChildren(openBtn);
  openBtn.focus();
});
sureBtn.addEventListener('click', () => void press());

document.title = t('open');
append(app, [
  h(
    'main',
    { class: 'sh-page sh-narrow' },
    h('h1', { class: 'display sh-title' }, t('open')),
    tile({ title: t('guestLink'), icon: 'door', body: [line, out, actions] }),
  ),
  live,
]);
if (!token) dead(t('invalidTitle'), t('invalidText'));
else void load();
