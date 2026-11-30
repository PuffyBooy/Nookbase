import { alertBox, button, h, icon } from './dom.js';
import {
  errorCodeOf,
  errorText,
  fileProblem,
  formatBytes,
  formatDateTime,
  isFinalCode,
  isGuestInfo,
  isUploadOk,
  percent,
  remainingText,
  uploadTokenFromPath,
} from './upload-logic.js';
import type { FileRequestGuestInfo } from '@hz/shared';

/**
 * M40 upload page (/s/u/<token>): one file field and "Hochladen". The guest sees the
 * title, allowed types, size limit, expiry and how many files are left, nothing else.
 * The token travels in `Authorization: Upload <token>` to same-origin /s/api only.
 */

const LIGHT = window.matchMedia('(prefers-color-scheme: light)');
const applyTheme = (): void => {
  document.documentElement.dataset.theme = LIGHT.matches ? 'light' : 'dark';
};
applyTheme();
LIGHT.addEventListener('change', applyTheme);

const rootEl = document.getElementById('app');
if (!rootEl) throw new Error('#app missing');
const app: HTMLElement = rootEl;
const token = uploadTokenFromPath(window.location.pathname);
const INFO = '/s/api/file-request';
const UPLOAD = '/s/api/file-request/upload';
const CELLS = 20;

function page(...children: (Node | null)[]): void {
  app.replaceChildren(h('main', { class: 'sh-page sh-narrow' }, ...children));
}

function finalScreen(text: string): void {
  page(
    h(
      'header',
      { class: 'sh-head' },
      h('h1', { class: 'hz-page-title sh-title' }, 'Datei schicken'),
    ),
    alertBox('warn', text),
  );
}

async function loadInfo(): Promise<void> {
  if (!token) return finalScreen(errorText('not_found'));
  page(h('p', { class: 'sh-busy' }, 'Lade …'));
  let res: Response;
  try {
    res = await fetch(INFO, {
      method: 'GET',
      headers: { Accept: 'application/json', Authorization: `Upload ${token}` },
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
    });
  } catch {
    return finalScreen(errorText('unavailable'));
  }
  const json: unknown = await res.json().catch(() => null);
  if (res.ok && isGuestInfo(json)) return render(json);
  const { code, retryAfter } = errorCodeOf(json);
  return finalScreen(errorText(code, retryAfter));
}

function progressBar(): { root: HTMLElement; set: (p: number) => void } {
  const cells = Array.from({ length: CELLS }, () => h('i', {}));
  const val = h('span', { class: 'hz-usage-val' }, '0 %');
  const root = h(
    'div',
    {
      class: 'hz-usage',
      role: 'progressbar',
      'aria-valuemin': 0,
      'aria-valuemax': 100,
      'aria-valuenow': 0,
    },
    h('span', { class: 'hz-usage-label' }, 'Upload'),
    h('span', { class: 'hz-blocks hz-blocks-ok', 'aria-hidden': 'true' }, ...cells),
    val,
  );
  return {
    root,
    set(p) {
      const on = Math.round((p / 100) * CELLS);
      cells.forEach((c, i) => c.classList.toggle('hz-cell-on', i < on));
      val.textContent = `${p} %`;
      root.setAttribute('aria-valuenow', String(p));
    },
  };
}

function render(info: FileRequestGuestInfo): void {
  let remaining = info.remaining;
  const input = h('input', {
    class: 'hz-input sh-file',
    type: 'file',
    id: 'sh-upload-file',
    accept: info.exts.join(','),
    'aria-describedby': 'sh-upload-hint',
  });
  const status = h('div', { class: 'sh-slot', 'aria-live': 'polite' });
  const bar = progressBar();
  bar.root.hidden = true;
  const send = button({ label: 'Hochladen', variant: 'primary', icon: 'plus', type: 'submit' });
  const left = h('span', {}, remainingText(remaining));
  const form = h(
    'form',
    { class: 'hz-form', novalidate: true },
    h(
      'div',
      { class: 'hz-field' },
      h('label', { class: 'hz-field-label', for: 'sh-upload-file' }, 'Datei'),
      input,
      h(
        'span',
        { class: 'hz-field-hint', id: 'sh-upload-hint' },
        `Erlaubt: ${info.exts.join(', ')} · höchstens ${formatBytes(info.maxBytes)}`,
      ),
    ),
    bar.root,
    h('div', { class: 'hz-form-actions' }, send),
  );

  const done = (): void => {
    input.disabled = true;
    send.disabled = true;
    status.replaceChildren(alertBox('info', errorText('full')));
  };

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const file = input.files?.[0];
    if (!file) {
      status.replaceChildren(alertBox('warn', 'Bitte zuerst eine Datei wählen.'));
      return;
    }
    const problem = fileProblem(file, info);
    if (problem) {
      status.replaceChildren(alertBox('warn', problem));
      return;
    }
    send.disabled = true;
    input.disabled = true;
    bar.set(0);
    bar.root.hidden = false;
    status.replaceChildren();
    const xhr = new XMLHttpRequest();
    xhr.open('POST', UPLOAD);
    xhr.responseType = 'text';
    xhr.setRequestHeader('Accept', 'application/json');
    xhr.setRequestHeader('Authorization', `Upload ${token ?? ''}`);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('X-Upload-Name', encodeURIComponent(file.name));
    xhr.setRequestHeader('X-Upload-Size', String(file.size));
    xhr.upload.addEventListener('progress', (ev) => {
      if (ev.lengthComputable) bar.set(percent(ev.loaded, ev.total));
    });
    const finish = (ok: boolean, json: unknown): void => {
      bar.root.hidden = true;
      if (ok && isUploadOk(json)) {
        remaining = json.remaining;
        left.textContent = remainingText(remaining);
        form.reset();
        status.replaceChildren(
          alertBox(
            'ok',
            'Danke, die Datei ist angekommen.',
            `${file.name} · ${formatBytes(file.size)}`,
          ),
        );
        if (remaining <= 0) return done();
        input.disabled = false;
        send.disabled = false;
        return;
      }
      const { code, retryAfter } = errorCodeOf(json);
      if (isFinalCode(code)) return finalScreen(errorText(code, retryAfter));
      status.replaceChildren(alertBox('crit', errorText(code, retryAfter)));
      input.disabled = false;
      send.disabled = false;
    };
    xhr.addEventListener('load', () => {
      let json: unknown;
      try {
        json = JSON.parse(String(xhr.responseText));
      } catch {
        json = null;
      }
      finish(xhr.status === 201, json);
    });
    xhr.addEventListener('error', () => finish(false, null));
    xhr.addEventListener('abort', () => finish(false, null));
    xhr.send(file);
  });

  page(
    h(
      'header',
      { class: 'sh-head' },
      h('h1', { class: 'hz-page-title sh-title' }, info.label),
      h(
        'p',
        { class: 'sh-sub' },
        left,
        ` · Link gilt bis ${formatDateTime(new Date(info.expiresAt))}`,
      ),
    ),
    h(
      'section',
      { class: 'hz-tile', 'aria-labelledby': 'sh-upload-title' },
      h(
        'header',
        { class: 'hz-tile-head' },
        h(
          'div',
          { class: 'hz-tile-title' },
          icon('plus', 12),
          h('span', { id: 'sh-upload-title' }, 'Datei schicken'),
        ),
      ),
      h('div', { class: 'hz-tile-body' }, form, status),
    ),
    h(
      'p',
      { class: 'sh-foot' },
      'Du kannst hier nur hochladen. Die Datei wird geprüft, bevor sie verwendet wird.',
    ),
  );
  if (remaining <= 0) done();
}

void loadInfo();
