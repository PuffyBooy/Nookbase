import type { FriendServerList } from '@hz/shared';
import { download, request, type Credentials, type RequestSpec, type Result } from './api.js';
import { alertBox, append, button, field, h, icon, qrSvg, statusDot, tile } from './dom.js';
import {
  ACTION_TEXT,
  commandError,
  controlsFor,
  downloadErrorLine,
  downloadName,
  errorLine,
  expiresText,
  formatBytes,
  formatWhen,
  FRIEND_WL_TEXT,
  isFriendOverview,
  wantsMinecraftName,
  isConsoleResponse,
  isFinal,
  isBlocksResponse,
  isModpackResponse,
  isOutputResponse,
  isSharePrintStatus,
  packText,
  safePackLink,
  isModHits,
  isShareStatus,
  isShareWishes,
  isSleeping,
  mergeLines,
  messageFor,
  pinText,
  playerError,
  PRINT_STATE_TEXT,
  printErrorLine,
  printFileError,
  progressText,
  REQUEST_STATE_TEXT,
  settingValue,
  votesText,
  WISH_NOTE_MAX,
  WISH_STATE_TEXT,
  wishError,
  wishNoteError,
  screenFor,
  statusLine,
  tokenFromPath,
  type ConsoleLine,
  type Controls,
  type Failure,
  type PowerAction,
  type Screen,
  type SharePrintStatus,
  type ShareStatus,
  type ShareWishes,
  type WishTarget,
} from './logic.js';
import {
  canAddPlayers,
  canStart,
  inviteShareText,
  portalQuotaText,
  createBlocked,
  createErrorLine,
  createQuotaText,
  CREATE_STATE_TEXT,
  freeRamGb,
  hasMore,
  isFriendCreateInfo,
  suggestRamGb,
  validateCreateForm,
  type FriendCreateInfo,
  INVITE_KIND_TEXT,
  inviteFailure,
  inviteRole,
  inviteTerms,
  inviteTokenFromPath,
  inviteTokenFromText,
  inviteWhat,
  isFriendPortal,
  isInviteInfo,
  personError,
  PROJECT_DOT,
  quotaText,
  rightsText,
  safeProjectUrl,
  untilText,
  type FriendPortal,
  type InviteInfo,
  type PortalGame,
} from './portal-logic.js';
import {
  clearSession,
  isAccountSession,
  isLoginPath,
  loadSession,
  LOGIN_PATH,
  passwordError,
  saveSession,
  usernameError,
  type StoredSession,
} from './account-logic.js';
import { loadShareLang, tr } from './i18n.js';
import { accountDict, friendOwnDict, mainDict, portalDict, serversDict } from './texts.js';
import {
  isFriendServerEnroll,
  isFriendServerList,
  serverFailure,
  serverName,
  valuesLine,
} from './servers-logic.js';

const tm = tr(mainDict);
const ta = tr(accountDict);
const tsv = tr(serversDict);
const tf = tr(friendOwnDict);
const tp = tr(portalDict);
// M42: installation language first, else the browser language (i18n.ts).
await loadShareLang();
document.title = tm('userLink');

/**
 * Share page for friends (SPEC 6.4): one game server, only the buttons the link allows.
 * Served at /s/<token> by the core (tailnet) and by apps/share (public gateway).
 * No navigation, no links, no external requests, no inline scripts.
 */

// The share API allows 10 requests/min for status and actions together (gateway rate limit).
const STATUS_EVERY_MS = 15_000;
const CONSOLE_EVERY_MS = 3_000;

// ---- theme: dark by default, light when the device asks for it ------------------------

const LIGHT = window.matchMedia('(prefers-color-scheme: light)');
const applyTheme = (): void => {
  document.documentElement.dataset.theme = LIGHT.matches ? 'light' : 'dark';
};
applyTheme();
LIGHT.addEventListener('change', applyTheme);

// ---- state -----------------------------------------------------------------------------

const root = document.getElementById('app');
if (!root) throw new Error('#app missing');
const app: HTMLElement = root;
const live = h('div', { class: 'hz-sr', 'aria-live': 'polite' });

const token = tokenFromPath(window.location.pathname);
const cred: Credentials = { token: token ?? '', pin: null, game: null };
/**
 * M26: `link` = a share link for one game; `friend` = a friend's personal link for several
 * games (overview first, then one game with X-Share-Game). Found out with the first call.
 */
let mode: 'unknown' | 'link' | 'friend' = 'unknown';
/** M44: the token is an account session (from /s/login), not a link. */
let sessionMode = false;

let screen: Screen = { kind: 'loading' };
let gen = 0;
let statusTimer: ReturnType<typeof setTimeout> | null = null;
let consoleTimer: ReturnType<typeof setTimeout> | null = null;
let lockTimer: ReturnType<typeof setTimeout> | null = null;
let view: ReadyView | null = null;

function say(text: string): void {
  live.textContent = '';
  // A fresh text node, so screen readers announce repeated messages too.
  window.setTimeout(() => (live.textContent = text), 30);
}

function clearTimers(): void {
  for (const t of [statusTimer, consoleTimer, lockTimer]) if (t) clearTimeout(t);
  statusTimer = consoleTimer = lockTimer = null;
}

function call<T>(spec: RequestSpec<T>): Promise<Result<T>> {
  return request(cred, spec);
}

// ---- screens ---------------------------------------------------------------------------

function show(next: Screen): void {
  const prev = screen.kind;
  screen = next;
  if (next.kind === 'ready') {
    if (!view) {
      view = new ReadyView(next.status);
      // First load: no focus move; after a PIN or an error screen, the heading is read out.
      mount(view.root, prev !== 'ready' && prev !== 'loading');
    } else {
      view.update(next.status);
    }
    return;
  }
  view = null;
  clearTimers();
  gen++;
  if (next.kind === 'friend') {
    mount(friendScreen(next.portal), prev !== 'loading');
    return;
  }
  if (next.kind === 'login') {
    mount(loginScreen(next.message), true);
    return;
  }
  if (next.kind === 'setup') {
    mount(setupScreen(), true);
    return;
  }
  if (next.kind === 'loading') mount(loadingScreen(), false);
  else if (next.kind === 'pin') mount(pinScreen(next), true);
  else mount(messageScreen(next), true);
  if (next.kind === 'locked') {
    const wait = Math.max(1000, next.until.getTime() - Date.now());
    lockTimer = setTimeout(() => {
      cred.pin = null;
      void start();
    }, wait);
  }
}

/** Replaces the page; moves focus to the new heading so it is read out. */
function mount(el: HTMLElement, focus: boolean): void {
  app.replaceChildren(el, live);
  if (focus) el.querySelector<HTMLElement>('[data-focus]')?.focus({ preventScroll: true });
}

function heading(text: string): HTMLHeadingElement {
  return h('h1', { class: 'display sh-title', tabindex: '-1', 'data-focus': true }, text);
}

function loadingScreen(): HTMLElement {
  return h('main', { class: 'sh-page sh-narrow' }, h('p', { class: 'sh-sub' }, tm('loading')));
}

function messageScreen(s: Screen): HTMLElement {
  const m = messageFor(s) ?? {
    tone: 'crit' as const,
    title: tm('fbTitle'),
    text: tm('fbText'),
  };
  document.title = tm('docTitle', { title: m.title });
  return h(
    'main',
    { class: 'sh-page sh-narrow' },
    heading(m.title),
    alertBox(m.tone, m.title, m.text),
  );
}

function pinScreen(s: Extract<Screen, { kind: 'pin' }>): HTMLElement {
  document.title = tm('docTitle', { title: tm('pinEnter') });
  const pin = field(
    'PIN',
    {
      type: 'password',
      inputmode: 'numeric',
      autocomplete: 'off',
      maxlength: 4,
      required: true,
      'data-focus': true,
    },
    tm('pinHint'),
  );
  pin.setError(pinText(s));
  const submit = button({ label: tm('open'), variant: 'primary', type: 'submit', icon: 'lock' });
  const form = h(
    'form',
    { class: 'hz-form', novalidate: true },
    pin.root,
    h('div', { class: 'hz-form-actions' }, submit),
  );
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const v = pin.input.value.trim();
    if (!/^\d{4}$/.test(v)) {
      pin.setError(tm('pin4'));
      pin.input.focus();
      return;
    }
    cred.pin = v;
    submit.disabled = true;
    void start();
  });
  return h(
    'main',
    { class: 'sh-page sh-narrow' },
    h('h1', { class: 'display sh-title' }, tm('pinEnter')),
    tile({
      title: tm('pinTile'),
      icon: 'lock',
      body: [h('p', { class: 'sh-text' }, tm('pinText')), form],
    }),
  );
}

// ---- the game page -----------------------------------------------------------------------

class ReadyView {
  readonly root: HTMLElement;
  private status: ShareStatus;
  private controls: Controls;
  private pending: PowerAction | null = null;
  private readonly title = heading('');
  private readonly sub = h('p', { class: 'sh-sub' });
  private readonly gameTile = h('section', { class: 'hz-tile hz-game' });
  private readonly errorSlot = h('div', { class: 'sh-slot' });
  private readonly foot = h('p', { class: 'sh-foot' });
  readonly consolePart: ConsolePart | null;
  private readonly whitelistPart: HTMLElement | null;
  private readonly requestPart: RequestPart | null;
  private readonly worldPart: HTMLElement | null;
  private readonly printPart: PrintPart | null;
  private readonly wishPart: WishPart | null;
  /** M27: client modpack info, filled once a pack is installed. */
  private readonly packPart = h('div', { class: 'sh-slot' });

  constructor(s: ShareStatus) {
    this.status = s;
    this.controls = controlsFor(s);
    this.consolePart = this.controls.console
      ? new ConsolePart(this.controls.command, this.controls.blocks)
      : null;
    this.whitelistPart = this.controls.whitelist ? whitelistTile() : null;
    this.requestPart = this.controls.whitelistRequest
      ? new RequestPart((next) => this.update(next))
      : null;
    this.worldPart = this.controls.worldDownload ? worldTile(() => this.status.game.name) : null;
    this.printPart = this.controls.print ? new PrintPart() : null;
    this.wishPart = this.controls.wish ? new WishPart() : null;
    this.root = h(
      'main',
      { class: 'sh-page' },
      h(
        'header',
        { class: 'sh-head' },
        this.title,
        this.sub,
        mode === 'friend' ? backButton() : null,
      ),
      this.gameTile,
      this.errorSlot,
      this.consolePart?.root,
      this.whitelistPart,
      this.requestPart?.root,
      this.worldPart,
      this.printPart?.root,
      this.packPart,
      this.wishPart?.root,
      this.foot,
    );
    this.render();
    if (this.consolePart) scheduleConsole(0);
    void loadPack(this.packPart);
  }

  /** An action is running: the status poll waits (shared rate limit). */
  get busy(): boolean {
    return this.pending !== null;
  }

  update(s: ShareStatus): void {
    this.status = s;
    this.controls = controlsFor(s);
    this.render();
  }

  setError(text: string | null): void {
    this.errorSlot.replaceChildren(...(text ? [alertBox('crit', text)] : []));
  }

  private render(): void {
    const { game, person, expiresAt } = this.status;
    document.title = tm('docTitle', { title: game.name });
    this.title.textContent = game.name;
    this.sub.textContent = statusLine(game);
    this.foot.textContent = tm('footFor', { person, expires: expiresText(expiresAt) });
    this.requestPart?.render(this.status.whitelistRequests);
    this.renderGame();
  }

  /** Same markup as the GameServer tile, without host, RAM and TPS (internal). */
  private renderGame(): void {
    const g = this.status.game;
    const focused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const focusKey = focused && this.gameTile.contains(focused) ? focused.dataset.key : undefined;

    const addr = g.address
      ? addressButton(g.address)
      : h('div', { class: 'sh-text' }, tm('noAddress'));
    const pl = g.players;
    const players = h(
      'div',
      { class: 'hz-game-players' },
      h('span', { class: 'hz-num' }, pl ? String(pl.online) : '0'),
      h('span', { class: 'hz-unit' }, `/${pl ? pl.max : 0}`),
      h('div', { class: 'hz-label' }, tm('players')),
    );
    const online =
      pl && pl.names.length
        ? h(
            'div',
            { class: 'hz-game-online', 'aria-label': tm('playersOnline') },
            ...pl.names.map((n) => h('span', {}, n)),
          )
        : null;

    const actions = this.actions();
    this.gameTile.className =
      g.status === 'crit' ? 'hz-tile hz-game hz-tile-crit' : 'hz-tile hz-game';
    this.gameTile.replaceChildren(
      h(
        'header',
        { class: 'hz-tile-head' },
        h('div', { class: 'hz-tile-title' }, icon('gamepad', 12), h('span', {}, g.name)),
        isSleeping(g)
          ? statusDot(g.status, tm('sleepingLong'), tm('sleepingShort'))
          : statusDot(g.status, g.statusText),
      ),
      h(
        'div',
        { class: 'hz-game-body' },
        h(
          'div',
          { class: 'hz-game-top' },
          h(
            'div',
            {},
            h('div', { class: 'hz-label' }, g.game + (g.version ? ` · ${g.version}` : '')),
            addr,
          ),
          players,
        ),
        online,
      ),
      ...(actions ? [actions] : []),
    );
    if (focusKey) this.gameTile.querySelector<HTMLElement>(`[data-key="${focusKey}"]`)?.focus();
  }

  private actions(): HTMLElement | null {
    const c = this.controls;
    const off = c.disabled || this.pending !== null;
    const list: HTMLButtonElement[] = [];
    if (c.power === 'start') {
      list.push(
        button({
          label: ACTION_TEXT.start.verb,
          variant: 'primary',
          size: 'sm',
          icon: 'play',
          disabled: off,
          onClick: () => void this.act('start'),
          attrs: { 'data-key': 'power' },
        }),
      );
    } else if (c.power === 'stop') {
      list.push(
        button({
          label: ACTION_TEXT.stop.verb,
          size: 'sm',
          icon: 'stop',
          disabled: off,
          onClick: () => void this.act('stop'),
          attrs: { 'data-key': 'power' },
        }),
      );
    }
    if (c.restart) {
      list.push(
        button({
          label: ACTION_TEXT.restart.verb,
          size: 'sm',
          icon: 'refresh',
          disabled: off || this.status.game.status === 'off',
          onClick: () => void this.act('restart'),
          attrs: { 'data-key': 'restart' },
        }),
      );
    }
    if (!list.length) return null;
    const busy = this.pending
      ? h('span', { class: 'sh-busy' }, `${ACTION_TEXT[this.pending].verb} …`)
      : null;
    return h('footer', { class: 'hz-game-actions' }, ...list, busy);
  }

  private async act(a: PowerAction): Promise<void> {
    if (this.pending) return;
    this.pending = a;
    this.setError(null);
    this.renderGame();
    const myGen = gen;
    const r = await call({
      method: 'POST',
      path: '/s/api/action',
      body: { action: a },
      guard: isShareStatus,
    });
    if (myGen !== gen || view !== this) return;
    this.pending = null;
    if (r.ok) {
      this.update(r.data);
      say(`${r.data.game.name} ${ACTION_TEXT[a].done}.`);
    } else {
      this.renderGame();
      fail(r.failure);
    }
  }
}

// ---- M26: a friend's overview -------------------------------------------------------------

function backButton(): HTMLButtonElement {
  return button({
    label: tm('allGames'),
    size: 'sm',
    variant: 'ghost',
    onClick: () => {
      cred.game = null;
      show({ kind: 'loading' });
      void start();
    },
  });
}

function openGame(key: string): void {
  cred.game = key;
  show({ kind: 'loading' });
  void start();
}

function friendGameTile(g: PortalGame): HTMLElement {
  const wl = FRIEND_WL_TEXT[g.whitelist];
  const out = h('div', { class: 'sh-slot', 'aria-live': 'polite' });
  const footer: HTMLButtonElement[] = [];
  if (canStart(g)) {
    const go = button({
      label: ACTION_TEXT.start.verb,
      variant: 'primary',
      size: 'sm',
      icon: 'play',
      attrs: { 'aria-label': tm('startName', { name: g.game.name }) },
    });
    go.addEventListener('click', () => void startFromPortal(g, go, out));
    footer.push(go);
  }
  footer.push(
    button({
      label: hasMore(g) ? tm('open') : tm('details'),
      size: 'sm',
      onClick: () => openGame(g.key),
      attrs: { 'aria-label': tm('openName', { name: g.game.name }) },
    }),
  );
  return tile({
    title: g.game.name,
    icon: 'gamepad',
    meta: [
      isSleeping(g.game)
        ? statusDot(g.game.status, tm('sleepingLong'), tm('sleepingShort'))
        : statusDot(g.game.status, g.game.statusText),
    ],
    body: [
      h('p', { class: 'sh-text' }, g.game.game + (g.game.version ? ` · ${g.game.version}` : '')),
      h('p', { class: 'sh-text' }, statusLine(g.game)),
      g.game.address ? addressBlock(g.game.address, g.game.name) : null,
      h(
        'p',
        { class: 'sh-text' },
        g.own
          ? tf('ownServer', { rights: rightsText(g.perms) })
          : tm('mayDo', { rights: rightsText(g.perms) }),
      ),
      wl ? h('p', { class: 'sh-text' }, wl) : null,
      out,
    ],
    footer,
  });
}

/**
 * M26c: the address players type in (click copies it) and a QR code (behind a toggle,
 * so the tiles stay calm). The QR code is always dark on light, so phones can scan it.
 */
function addressBlock(address: string, name: string): HTMLElement {
  const svg = qrSvg(address, tf('qrLabel', { name }));
  // The address button copies on click (one copy button only).
  const root = h('div', { class: 'sh-addr' }, addressButton(address));
  if (!svg) return root;
  const box = h('div', { class: 'sh-qr', 'data-theme': 'light', hidden: true }, svg);
  const qrBtn = button({ label: tf('qrButton'), size: 'sm', variant: 'ghost' });
  qrBtn.setAttribute('aria-expanded', 'false');
  qrBtn.addEventListener('click', () => {
    box.hidden = !box.hidden;
    qrBtn.setAttribute('aria-expanded', String(!box.hidden));
  });
  root.append(qrBtn);
  return h('div', { class: 'hz-form' }, root, box);
}

/**
 * M26c: on an own server the friend invites players without the admin: a text to share
 * (phone share menu, else copy) and, for Minecraft with whitelist, the player form.
 */
function ownInviteTile(g: PortalGame): HTMLElement | null {
  const text = inviteShareText(g);
  const players = canAddPlayers(g);
  if (!text && !players) return null;
  const out = h('div', { class: 'sh-slot', 'aria-live': 'polite' });
  const body: HTMLElement[] = [];
  if (text) {
    const share = button({ label: tf('share'), icon: 'link' });
    share.addEventListener('click', () => void shareInvite(text, out));
    body.push(
      h('p', { class: 'sh-text' }, tf('sendThis')),
      h('p', { class: 'sh-share-text' }, text),
      h('div', { class: 'hz-form-actions' }, share),
      out,
    );
  } else {
    body.push(h('p', { class: 'sh-text' }, tf('noAddress')));
  }
  if (players) body.push(whitelistForm(g.key, tf('addPlayer')));
  return tile({ title: tf('inviteTitle', { name: g.game.name }), icon: 'users', body });
}

async function shareInvite(text: string, out: HTMLElement): Promise<void> {
  if (typeof navigator.share === 'function') {
    try {
      await navigator.share({ text });
      return;
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
    }
  }
  const ok = await copy(text);
  out.replaceChildren(
    ok
      ? alertBox('ok', tf('copiedTitle'), tf('copiedText'))
      : alertBox('warn', tf('copyFailTitle'), tf('copyFailText')),
  );
}

/** M38: start a game right from the portal (same API and checks as on the game page). */
async function startFromPortal(
  g: PortalGame,
  btn: HTMLButtonElement,
  out: HTMLElement,
): Promise<void> {
  btn.disabled = true;
  out.replaceChildren(h('span', { class: 'sh-busy' }, `${ACTION_TEXT.start.verb} …`));
  const myGen = gen;
  const r = await request(
    { ...cred, game: g.key },
    { method: 'POST', path: '/s/api/action', body: { action: 'start' }, guard: isShareStatus },
  );
  if (myGen !== gen) return;
  btn.disabled = false;
  if (r.ok) {
    say(`${r.data.game.name} ${ACTION_TEXT.start.done}.`);
    void start();
  } else if (!fail(r.failure)) {
    out.replaceChildren(alertBox('crit', errorLine(r.failure)));
  }
}

function minecraftTile(o: FriendPortal): HTMLElement {
  const name = field(
    tm('mcName'),
    { autocomplete: 'off', maxlength: 16, spellcheck: 'false', value: o.minecraftName ?? '' },
    tm('mcHint'),
  );
  const submit = button({ label: tm('enter'), variant: 'primary', type: 'submit' });
  const form = h(
    'form',
    { class: 'hz-form', novalidate: true },
    name.root,
    h('div', { class: 'hz-form-actions' }, submit),
  );
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const v = name.input.value.trim();
    const err = playerError(v);
    name.setError(err);
    if (err) {
      name.input.focus();
      return;
    }
    submit.disabled = true;
    void call({
      method: 'POST',
      path: '/s/api/friend/minecraft',
      body: { player: v },
      guard: isFriendOverview,
    }).then((r) => {
      submit.disabled = false;
      if (r.ok) {
        say(tm('entered', { name: v }));
        void start();
      } else if (!fail(r.failure)) {
        name.setError(errorLine(r.failure));
      }
    });
  });
  return tile({ title: tm('whitelist'), icon: 'users', body: [form] });
}

/** One row per print job (own jobs only; no printer name, no other people). */
function printJobRows(
  jobs: SharePrintStatus['jobs'],
  onWithdraw?: (id: string) => void,
): HTMLElement[] {
  return jobs.map((j) => {
    const st = PRINT_STATE_TEXT[j.state];
    const extra =
      j.progress !== null
        ? ` · ${j.progress} %${j.remainingMin !== null ? tm('minLeft', { n: j.remainingMin }) : ''}`
        : '';
    let back: HTMLButtonElement | null = null;
    if (j.state === 'pending' && onWithdraw) {
      back = button({ label: tm('withdraw'), variant: 'ghost', size: 'sm' });
      back.addEventListener('click', () => onWithdraw(j.id));
    }
    return h(
      'div',
      { class: 'hz-row' },
      statusDot(st.status, st.text, st.text),
      h(
        'div',
        { class: 'hz-row-main' },
        h('span', { class: 'hz-row-name' }, j.fileName),
        h(
          'span',
          { class: 'hz-row-sub' },
          `${st.text} · ${formatWhen(new Date(j.createdAt))}${extra}`,
        ),
      ),
      back,
    );
  });
}

/** M38: the friend's print jobs and quota (M30). */
function portalPrintTile(p: NonNullable<FriendPortal['print']>): HTMLElement {
  const own = portalOwnPrint(p);
  if (own) return own;
  return tile({
    title: tm('yourPrintJobs'),
    icon: 'plug',
    body: [
      h('p', { class: 'sh-text' }, quotaText(p)),
      p.jobs.length
        ? h('div', { class: 'sh-requests' }, ...printJobRows(p.jobs))
        : h('p', { class: 'sh-text' }, tm('noPrintJobs')),
      h('p', { class: 'sh-text' }, p.own ? tm('printOwn') : tm('printViaGame')),
    ],
  });
}

/** M38: hosted projects shared with the friend (read only). */
function portalProjectsTile(projects: FriendPortal['projects']): HTMLElement {
  return tile({
    title: tm('sharedWithYou'),
    icon: 'link',
    body: [
      h(
        'div',
        { class: 'sh-requests' },
        ...projects.map((pr) => {
          const url = pr.url === null ? null : safeProjectUrl(pr.url);
          return h(
            'div',
            { class: 'hz-row' },
            statusDot(PROJECT_DOT[pr.status], pr.statusText, pr.statusText),
            h(
              'div',
              { class: 'hz-row-main' },
              h('span', { class: 'hz-row-name' }, pr.name),
              h(
                'span',
                { class: 'hz-row-sub' },
                tm('projectRow', {
                  status: pr.statusText,
                  until: untilText(pr.expiresAt, true),
                }),
              ),
              url
                ? h(
                    'a',
                    {
                      class: 'hz-row-sub',
                      href: url,
                      rel: 'noopener noreferrer',
                      target: '_blank',
                    },
                    url,
                  )
                : null,
            ),
          );
        }),
      ),
    ],
  });
}

/** M38: the friend's redeemed invitations (and, M39 Teil 2, redeeming a new one). */
function portalInvitesTile(p: FriendPortal): HTMLElement | null {
  const redeem = portalRedeemForm();
  if (!p.invitations.length && !redeem) return null;
  return tile({
    title: tm('yourInvites'),
    icon: 'users',
    body: [
      p.invitations.length
        ? h(
            'div',
            { class: 'sh-requests' },
            ...p.invitations.map((i) =>
              h(
                'div',
                { class: 'hz-row' },
                statusDot(
                  i.active ? 'ok' : 'off',
                  i.active ? tm('activeLow') : tm('endedLow'),
                  i.active ? tm('activeTag') : tm('endedTag'),
                ),
                h(
                  'div',
                  { class: 'hz-row-main' },
                  h('span', { class: 'hz-row-name' }, i.target),
                  h(
                    'span',
                    { class: 'hz-row-sub' },
                    tm('inviteRow', {
                      kind: INVITE_KIND_TEXT[i.kind],
                      when: formatWhen(new Date(i.redeemedAt)),
                      until: untilText(i.expiresAt, i.active),
                    }),
                  ),
                ),
              ),
            ),
          )
        : null,
      redeem,
    ],
  });
}

/** Only screen-changing failures (revoked, PIN, locked …) leave the portal. */
function failHard(f: Failure): boolean {
  return screenFor(f) ? fail(f) : false;
}

/**
 * M26b: "Server erstellen". Loaded after the portal; stays empty when the friend has no
 * quota (404). The friend never sees which server it lands on.
 */
function portalCreateSlot(): HTMLElement {
  const slot = h('div', { class: 'sh-slot' });
  const myGen = gen;
  void call({ path: '/s/api/friend/create', guard: isFriendCreateInfo }).then((r) => {
    if (myGen !== gen) return;
    if (r.ok) slot.replaceChildren(createTile(r.data, slot));
    else if (r.failure.error !== 'not_found' && !failHard(r.failure)) {
      slot.replaceChildren(
        tile({
          title: tf('createTitle'),
          icon: 'plus',
          body: [alertBox('warn', errorLine(r.failure))],
        }),
      );
    }
  });
  return slot;
}

function createRequestRows(requests: FriendCreateInfo['requests']): HTMLElement[] {
  return requests.map((q) => {
    const st = CREATE_STATE_TEXT[q.state];
    return h(
      'div',
      { class: 'hz-row' },
      statusDot(st.status, st.text),
      h(
        'div',
        { class: 'hz-row-main' },
        h('span', { class: 'hz-row-name' }, q.name),
        h(
          'span',
          { class: 'hz-row-sub' },
          tf('requestRow', {
            state: st.text,
            template: q.templateName,
            ram: q.memoryGb,
            when: formatWhen(new Date(q.createdAt)),
          }),
        ),
        q.reason ? h('span', { class: 'hz-row-sub' }, q.reason) : null,
      ),
    );
  });
}

function createTile(info: FriendCreateInfo, slot: HTMLElement): HTMLElement {
  const blocked = createBlocked(info);
  const body: HTMLElement[] = [h('p', { class: 'sh-text' }, createQuotaText(info.quota))];
  if (blocked) {
    body.push(alertBox('info', blocked));
  } else {
    body.push(createForm(info, slot));
  }
  body.push(
    info.requests.length
      ? h('div', { class: 'sh-requests' }, ...createRequestRows(info.requests))
      : h('p', { class: 'sh-text' }, tf('noOwnServers')),
  );
  return tile({ title: tf('createTitle'), icon: 'plus', body });
}

function createForm(info: FriendCreateInfo, slot: HTMLElement): HTMLFormElement {
  const game = select(
    tf('game'),
    info.templates.map((t) => ({ value: t.id, label: t.name })),
  );
  const gameErr = h('span', { class: 'hz-field-error', hidden: true });
  game.root.append(gameErr);
  const name = field(
    tf('name'),
    {
      autocomplete: 'off',
      autocapitalize: 'none',
      spellcheck: 'false',
      maxlength: 32,
    },
    tf('nameHint'),
  );
  const free = freeRamGb(info.quota);
  const ram = field(
    tf('ramGb'),
    {
      type: 'number',
      inputmode: 'numeric',
      min: 1,
      max: free,
      step: 1,
      value: String(suggestRamGb(info, game.el.value)),
    },
    tf('ramFree', { n: free }),
  );
  game.el.addEventListener('change', () => {
    ram.input.value = String(suggestRamGb(info, game.el.value));
  });
  const submit = button({ label: tf('createTitle'), variant: 'primary', type: 'submit' });
  const out = h('div', { class: 'sh-slot', 'aria-live': 'polite' });
  const form = h(
    'form',
    { class: 'hz-form', novalidate: true },
    game.root,
    name.root,
    ram.root,
    h(
      'p',
      { class: 'sh-text' },
      info.quota.approval === 'confirm' ? tf('approvalConfirm') : tf('approvalAuto'),
    ),
    h('div', { class: 'hz-form-actions' }, submit),
    out,
  );
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const { errors, body } = validateCreateForm(info, {
      templateId: game.el.value,
      name: name.input.value,
      memoryGb: ram.input.value,
    });
    gameErr.textContent = errors.templateId ?? '';
    gameErr.hidden = !errors.templateId;
    name.setError(errors.name ?? null);
    ram.setError(errors.memoryGb ?? null);
    if (!body) {
      (errors.name ? name.input : ram.input).focus();
      return;
    }
    submit.disabled = true;
    out.replaceChildren();
    const myGen = gen;
    void call({
      method: 'POST',
      path: '/s/api/friend/create',
      body,
      guard: isFriendCreateInfo,
    }).then((r) => {
      if (myGen !== gen) return;
      submit.disabled = false;
      if (r.ok) {
        say(
          info.quota.approval === 'confirm'
            ? tf('requested', { name: body.name })
            : tf('creating', { name: body.name }),
        );
        slot.replaceChildren(createTile(r.data, slot));
      } else if (!failHard(r.failure)) {
        out.replaceChildren(alertBox('crit', createErrorLine(r.failure)));
      }
    });
  });
  return form;
}

function friendScreen(o: FriendPortal): HTMLElement {
  document.title = tm('docTitle', { title: tm('yourPortal') });
  const games = o.games.length
    ? o.games.flatMap((g) => [friendGameTile(g), g.own ? ownInviteTile(g) : null])
    : [alertBox('info', tf('noGamesYet'), tf('noGamesYetText'))];
  return h(
    'main',
    { class: 'sh-page' },
    h(
      'header',
      { class: 'sh-head' },
      heading(tm('hello', { name: o.person })),
      h('p', { class: 'sh-sub' }, tm('portalSub')),
      o.quota ? h('p', { class: 'sh-quota' }, portalQuotaText(o.quota)) : null,
    ),
    ...games,
    // Only friends with a create quota ask for it (saves a call against the rate limit).
    o.quota ? portalCreateSlot() : null,
    o.print ? portalPrintTile(o.print) : null,
    o.projects.length ? portalProjectsTile(o.projects) : null,
    portalInvitesTile(o),
    wantsMinecraftName(o) ? minecraftTile(o) : null,
    // M45: only accounts whose role allows own servers ask for them.
    o.account.username !== null && o.account.servers > 0 ? portalServersSlot() : null,
    o.account.username === null ? makeAccountTile() : null,
    h(
      'div',
      { class: 'hz-form-actions' },
      button({
        label: tm('refresh'),
        size: 'sm',
        icon: 'refresh',
        onClick: () => void start(),
      }),
      sessionMode
        ? button({ label: ta('signOut'), size: 'sm', onClick: () => void signOut() })
        : null,
    ),
    o.account.username === null
      ? null
      : h(
          'p',
          { class: 'sh-foot' },
          o.account.role === null
            ? ta('signedIn', { user: o.account.username })
            : ta('signedInRole', { user: o.account.username, role: roleLabel(o.account) }),
        ),
    h(
      'p',
      { class: 'sh-foot' },
      tm('personalFoot', { person: o.person, expires: expiresText(o.expiresAt) }),
    ),
  );
}

/**
 * First call: the friend portal (M38). A share link answers 404 there and is a single game
 * (mode link). A friend's link with an open game polls that game's status.
 */
async function start(): Promise<void> {
  if (mode === 'link' || (mode === 'friend' && cred.game)) return loadStatus();
  const myGen = gen;
  const r = await call({ path: '/s/api/friend/portal', guard: isFriendPortal });
  if (myGen !== gen) return;
  if (r.ok) {
    mode = 'friend';
    show({ kind: 'friend', portal: r.data });
    return;
  }
  // M44: an ended session (expired, logged out by the admin) goes back to the login.
  if (sessionMode && r.failure.error === 'not_found') {
    clearSession();
    show({ kind: 'login', message: ta('sessionEnded') });
    return;
  }
  if (mode === 'unknown' && r.failure.error === 'not_found') {
    mode = 'link';
    return loadStatus();
  }
  if (r.failure.error === 'pin_wrong' || r.failure.error === 'locked') cred.pin = null;
  if (!fail(r.failure)) {
    mount(
      h(
        'main',
        { class: 'sh-page sh-narrow' },
        heading(tm('userLink')),
        alertBox('warn', errorLine(r.failure)),
      ),
      false,
    );
  }
}

function addressButton(address: string): HTMLButtonElement {
  const b = h(
    'button',
    { type: 'button', class: 'hz-addr', title: tm('copyAddr'), 'data-key': 'addr' },
    h('span', {}, address),
    icon('copy', 12),
  );
  b.addEventListener('click', () => {
    void copy(address).then((ok) => say(ok ? tm('copied', { address }) : tm('copyFailed')));
  });
  return b;
}

async function copy(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

// ---- console -----------------------------------------------------------------------------

class ConsolePart {
  readonly root: HTMLElement;
  private readonly body = h('pre', {
    class: 'hz-term-body sh-term-body',
    tabindex: '0',
    'aria-label': tm('console'),
    'aria-live': 'off',
  });
  private lines: ConsoleLine[] = [];
  lastId: string | undefined;

  constructor(canWrite: boolean, blocks = false) {
    const term = h(
      'div',
      // The terminal is always dark; its own subtree keeps status colours readable.
      { class: 'hz-term', 'data-theme': 'dark' },
      h(
        'div',
        { class: 'hz-term-head' },
        h('span', {}, tm('consoleHead')),
        h(
          'span',
          { class: 'hz-term-host' },
          canWrite ? tm('readWrite') : blocks ? tm('chatBlocks') : tm('readOnly'),
        ),
      ),
      this.body,
    );
    this.body.append(h('div', { class: 'hz-term-line hz-term-dim' }, tm('waitOutput')));
    this.root = tile({
      title: tm('console'),
      icon: 'terminal',
      body: [
        term,
        blocks ? blockList() : null,
        canWrite || blocks ? commandForm(() => scheduleConsole(0)) : null,
      ],
    });
  }

  add(incoming: readonly ConsoleLine[]): void {
    if (!incoming.length) return;
    const before = this.lines.length;
    this.lines = mergeLines(this.lines, incoming);
    this.lastId = this.lines[this.lines.length - 1]?.id ?? this.lastId;
    if (this.lines.length === before && before > 0) return;
    const nearBottom = this.body.scrollHeight - this.body.scrollTop - this.body.clientHeight < 40;
    this.body.replaceChildren(
      ...this.lines.map((l) =>
        h(
          'div',
          { class: l.kind === 'err' ? 'hz-term-line hz-term-err' : 'hz-term-line' },
          l.kind === 'cmd' ? h('span', { class: 'hz-term-prompt' }, '> ') : null,
          l.text,
        ),
      ),
    );
    if (nearBottom || before === 0) this.body.scrollTop = this.body.scrollHeight;
  }
}

function commandForm(onSent: () => void): HTMLElement {
  const input = h('input', {
    class: 'hz-input hz-input-mono',
    'aria-label': tm('command'),
    placeholder: tm('cmdPh'),
    autocomplete: 'off',
    autocapitalize: 'none',
    spellcheck: 'false',
    maxlength: 200,
  });
  const send = button({ label: tm('send'), type: 'submit', icon: 'terminal' });
  const out = h('div', { class: 'hz-field-hint sh-output', 'aria-live': 'polite' });
  const form = h(
    'form',
    { class: 'sh-console-form', novalidate: true },
    h(
      'div',
      { class: 'sh-console-line' },
      h('span', { class: 'sh-console-prompt', 'aria-hidden': 'true' }, '>'),
      input,
      send,
    ),
    out,
  );
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const err = commandError(input.value);
    if (err) {
      out.textContent = err;
      input.focus();
      return;
    }
    send.disabled = true;
    const myGen = gen;
    void call({
      method: 'POST',
      path: '/s/api/console',
      body: { command: input.value.trim() },
      guard: isOutputResponse,
    }).then((r) => {
      if (myGen !== gen) return;
      send.disabled = false;
      if (r.ok) {
        input.value = '';
        out.textContent = r.data.output ? tm('answer', { text: r.data.output }) : tm('sent');
        onSent();
      } else if (!fail(r.failure)) {
        out.textContent = errorLine(r.failure);
      }
      input.focus();
    });
  });
  return form;
}

/** M27: the commands this link may send; the server checks every command again. */
function blockList(): HTMLElement {
  const list = h('ul', { class: 'sh-blocks', 'aria-label': tm('allowedCmds') });
  const myGen = gen;
  void call({ path: '/s/api/console/blocks', guard: isBlocksResponse }).then((r) => {
    if (myGen !== gen || !r.ok) return;
    list.replaceChildren(
      ...r.data.blocks.map((b) =>
        h('li', {}, h('code', {}, b.usage), ` ${b.label}: ${b.description}`),
      ),
    );
  });
  return list;
}

/** M27: "Modpack für deinen Client" when the admin installed one. */
async function loadPack(slot: HTMLElement): Promise<void> {
  const myGen = gen;
  const r = await call({ path: '/s/api/modpack', guard: isModpackResponse });
  if (myGen !== gen || !r.ok || !r.data.pack) return;
  const link = safePackLink(r.data.pack.link);
  slot.replaceChildren(
    tile({
      title: tm('modpack'),
      icon: 'gamepad',
      body: [
        h('p', { class: 'sh-text' }, packText(r.data.pack)),
        h(
          'p',
          { class: 'sh-text' },
          link
            ? h('a', { href: link, target: '_blank', rel: 'noopener noreferrer' }, tm('openPack'))
            : tm('packHint'),
        ),
      ],
    }),
  );
}

function scheduleConsole(ms: number): void {
  if (consoleTimer) clearTimeout(consoleTimer);
  consoleTimer = setTimeout(() => void loadConsole(), ms);
}

async function loadConsole(): Promise<void> {
  const part = view?.consolePart ?? null;
  if (!part) return;
  const myGen = gen;
  const q = part.lastId ? `?after=${encodeURIComponent(part.lastId)}` : '';
  const r = await call({ path: `/s/api/console${q}`, guard: isConsoleResponse });
  if (myGen !== gen || !view) return;
  if (r.ok) part.add(r.data.lines);
  else if (r.failure.error === 'forbidden') return;
  else if (fail(r.failure)) return;
  scheduleConsole(CONSOLE_EVERY_MS);
}

// ---- whitelist ---------------------------------------------------------------------------

function whitelistTile(): HTMLElement {
  return tile({
    title: tm('whitelist'),
    icon: 'users',
    body: [whitelistForm(null, tm('playerName'))],
  });
}

/**
 * Add or remove a player on the whitelist. `gameKey` set: from the friend portal (M26c,
 * own server), the game goes along as X-Share-Game and only page-ending errors leave it.
 */
function whitelistForm(gameKey: string | null, label: string): HTMLFormElement {
  const player = field(
    label,
    {
      autocomplete: 'off',
      autocapitalize: 'none',
      spellcheck: 'false',
      maxlength: 16,
      placeholder: 'Steve',
    },
    tm('playerHint'),
  );
  const add = button({ label: tm('add'), type: 'submit', icon: 'plus' });
  const remove = button({ label: tm('remove'), variant: 'ghost' });
  const out = h('div', { class: 'sh-slot', 'aria-live': 'polite' });
  const run = (op: 'add' | 'remove'): void => {
    const name = player.input.value.trim();
    const err = playerError(name);
    player.setError(err);
    if (err) {
      player.input.focus();
      return;
    }
    add.disabled = remove.disabled = true;
    const myGen = gen;
    void request(gameKey ? { ...cred, game: gameKey } : cred, {
      method: 'POST',
      path: '/s/api/whitelist',
      body: { op, player: name },
      guard: isOutputResponse,
    }).then((r) => {
      if (myGen !== gen) return;
      add.disabled = remove.disabled = false;
      if (r.ok) {
        out.replaceChildren(
          alertBox(
            'ok',
            op === 'add' ? tm('wlAdded', { name }) : tm('wlRemoved', { name }),
            r.data.output || undefined,
          ),
        );
        player.input.value = '';
      } else if (!(gameKey ? failHard(r.failure) : fail(r.failure))) {
        out.replaceChildren(alertBox('crit', errorLine(r.failure)));
      }
    });
  };
  const form = h(
    'form',
    { class: 'hz-form', novalidate: true },
    player.root,
    h('div', { class: 'hz-form-actions' }, remove, add),
    out,
  );
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    run('add');
  });
  remove.addEventListener('click', () => run('remove'));
  return form;
}

// ---- M12: whitelist request -----------------------------------------------------------

class RequestPart {
  readonly root: HTMLElement;
  private readonly list = h('div', { class: 'sh-requests' });

  constructor(onStatus: (s: ShareStatus) => void) {
    const player = field(
      tm('playerName'),
      {
        autocomplete: 'off',
        autocapitalize: 'none',
        spellcheck: 'false',
        maxlength: 16,
        placeholder: 'Steve',
      },
      tm('reqHint'),
    );
    const send = button({ label: tm('sendRequest'), type: 'submit', icon: 'plus' });
    const out = h('div', { class: 'sh-slot', 'aria-live': 'polite' });
    const form = h(
      'form',
      { class: 'hz-form', novalidate: true },
      player.root,
      h('div', { class: 'hz-form-actions' }, send),
      out,
    );
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const name = player.input.value.trim();
      const err = playerError(name);
      player.setError(err);
      if (err) {
        player.input.focus();
        return;
      }
      send.disabled = true;
      const myGen = gen;
      void call({
        method: 'POST',
        path: '/s/api/whitelist-request',
        body: { player: name },
        guard: isShareStatus,
      }).then((r) => {
        if (myGen !== gen) return;
        send.disabled = false;
        if (r.ok) {
          player.input.value = '';
          out.replaceChildren(alertBox('ok', tm('reqSent', { name }), tm('adminNotified')));
          onStatus(r.data);
        } else if (r.failure.error === 'busy') {
          out.replaceChildren(alertBox('warn', tm('reqExists', { name })));
        } else if (!fail(r.failure)) {
          out.replaceChildren(alertBox('crit', errorLine(r.failure)));
        }
      });
    });
    this.root = tile({
      title: tm('toWhitelist'),
      icon: 'users',
      body: [form, this.list],
    });
  }

  render(requests: ShareStatus['whitelistRequests']): void {
    if (!requests.length) {
      this.list.replaceChildren();
      return;
    }
    this.list.replaceChildren(
      h('div', { class: 'hz-label' }, tm('yourRequests')),
      ...requests.map((r) => {
        const st = REQUEST_STATE_TEXT[r.state];
        return h(
          'div',
          { class: 'hz-row' },
          statusDot(st.status, st.text, st.text),
          h(
            'div',
            { class: 'hz-row-main' },
            h('span', { class: 'hz-row-name' }, r.player),
            h('span', { class: 'hz-row-sub' }, formatWhen(new Date(r.createdAt))),
          ),
        );
      }),
    );
  }
}

// ---- M30: print jobs ---------------------------------------------------------------------

/**
 * Send a sliced file to the 3D printer. It waits until the admin approves it (someone has
 * to clear the plate); the friend sees only their own jobs. Loaded once and after each
 * action (the share API budget is shared with the status poll), plus a refresh button.
 */
class PrintPart {
  readonly root: HTMLElement;
  /** M39 Teil 2: `/s/api/friend/print` for the friend's own print access. */
  private readonly base: string;
  private readonly list = h('div', { class: 'sh-requests' });
  private readonly quota = h('p', { class: 'sh-text' });
  private readonly out = h('div', { class: 'sh-slot', 'aria-live': 'polite' });

  constructor(base = '/s/api/print') {
    this.base = base;
    const pick = field(tm('file'), { type: 'file', accept: '.3mf,.gcode' }, tm('printHint'));
    const send = button({ label: tm('sendPrint'), type: 'submit', icon: 'plus' });
    const reload = button({ label: tm('refresh'), variant: 'ghost', icon: 'refresh' });
    const form = h(
      'form',
      { class: 'hz-form', novalidate: true },
      pick.root,
      h('div', { class: 'hz-form-actions' }, send, reload),
      this.out,
    );
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const file = pick.input.files?.[0];
      const err = file ? printFileError(file) : tm('pickFile');
      pick.setError(err);
      if (!file || err) return;
      send.disabled = true;
      this.out.replaceChildren(
        h('p', { class: 'sh-text' }, tm('uploading', { size: formatBytes(file.size) })),
      );
      const myGen = gen;
      void call({
        method: 'POST',
        path: `${this.base}?name=${encodeURIComponent(file.name)}`,
        file,
        guard: isSharePrintStatus,
      }).then((r) => {
        if (myGen !== gen) return;
        send.disabled = false;
        if (r.ok) {
          pick.input.value = '';
          this.out.replaceChildren(
            alertBox('ok', tm('fileSent', { name: file.name }), tm('adminNotified')),
          );
          say(tm('fileSent', { name: file.name }));
          this.render(r.data);
        } else if (!fail(r.failure)) {
          this.out.replaceChildren(alertBox('crit', printErrorLine(r.failure)));
        }
      });
    });
    reload.addEventListener('click', () => this.load());
    this.root = tile({
      title: tm('print3d'),
      icon: 'plug',
      body: [this.quota, form, this.list],
    });
    this.load();
  }

  load(): void {
    const myGen = gen;
    void call({ path: this.base, guard: isSharePrintStatus }).then((r) => {
      if (myGen !== gen) return;
      if (r.ok) this.render(r.data);
      // The public gateway does not forward print jobs (yet); the status poll still
      // catches a link that is really gone.
      else if (r.failure.error === 'not_found') {
        this.quota.textContent = tm('printTailnet');
      } else if (!fail(r.failure))
        this.out.replaceChildren(alertBox('crit', printErrorLine(r.failure)));
    });
  }

  private withdraw(id: string): void {
    const myGen = gen;
    void call({ method: 'DELETE', path: `${this.base}/${id}`, guard: isSharePrintStatus }).then(
      (r) => {
        if (myGen !== gen) return;
        if (r.ok) this.render(r.data);
        else if (!fail(r.failure)) {
          this.out.replaceChildren(alertBox('crit', printErrorLine(r.failure)));
        }
      },
    );
  }

  private render(s: SharePrintStatus): void {
    this.quota.textContent = s.available
      ? tp('quota', { used: s.usedThisWeek, max: s.perWeek })
      : tp('printOff');
    if (!s.jobs.length) {
      this.list.replaceChildren();
      return;
    }
    this.list.replaceChildren(
      h('div', { class: 'hz-label' }, tm('yourJobs')),
      ...s.jobs.map((j) => {
        const st = PRINT_STATE_TEXT[j.state];
        const extra =
          j.progress !== null
            ? ` · ${j.progress} %${j.remainingMin !== null ? tm('minLeft', { n: j.remainingMin }) : ''}`
            : '';
        let back: HTMLButtonElement | null = null;
        if (j.state === 'pending') {
          back = button({ label: tm('withdraw'), variant: 'ghost', size: 'sm' });
          back.addEventListener('click', () => this.withdraw(j.id));
        }
        return h(
          'div',
          { class: 'hz-row' },
          statusDot(st.status, st.text, st.text),
          h(
            'div',
            { class: 'hz-row-main' },
            h('span', { class: 'hz-row-name' }, j.fileName),
            h(
              'span',
              { class: 'hz-row-sub' },
              `${st.text} · ${formatWhen(new Date(j.createdAt))}${extra}`,
            ),
          ),
          back,
        );
      }),
    );
  }
}

// ---- M24: wish list ------------------------------------------------------------------------

/**
 * Friends suggest a mod, a setting or a new game and vote +1. Everything a friend wrote
 * (note, titles from the list) is set as text only, never as HTML.
 */
class WishPart {
  readonly root: HTMLElement;
  private readonly list = h('div', { class: 'sh-requests', 'aria-live': 'polite' });
  private readonly out = h('div', { class: 'sh-slot', 'aria-live': 'polite' });
  private readonly formSlot = h('div', {});
  private data: ShareWishes | null = null;

  constructor() {
    this.root = tile({
      title: tm('wishes'),
      icon: 'plus',
      body: [h('p', { class: 'sh-text' }, tm('wishIntro')), this.formSlot, this.out, this.list],
    });
    void this.load();
  }

  private async load(): Promise<void> {
    const myGen = gen;
    const r = await call({ path: '/s/api/wishes', guard: isShareWishes });
    if (myGen !== gen) return;
    if (r.ok) this.set(r.data, true);
    else if (!fail(r.failure)) this.out.replaceChildren(alertBox('warn', errorLine(r.failure)));
  }

  private set(d: ShareWishes, rebuildForm: boolean): void {
    this.data = d;
    if (rebuildForm)
      this.formSlot.replaceChildren(wishForm(d, this.out, (next) => this.set(next, false)));
    this.renderList();
  }

  private renderList(): void {
    const wishes = this.data?.wishes ?? [];
    if (!wishes.length) {
      this.list.replaceChildren(h('p', { class: 'sh-text' }, tm('noWishes')));
      return;
    }
    this.list.replaceChildren(
      h('div', { class: 'hz-label' }, tm('wishes')),
      ...wishes.map((w) => {
        const st = WISH_STATE_TEXT[w.state];
        const vote =
          w.state === 'open' && !w.own && !w.voted
            ? button({
                label: '+1',
                size: 'sm',
                attrs: { 'aria-label': `${w.label}: +1` },
                onClick: () => this.vote(w.id),
              })
            : null;
        return h(
          'div',
          { class: 'hz-row', 'data-testid': 'share-wish' },
          statusDot(st.status, st.text, st.text),
          h(
            'div',
            { class: 'hz-row-main' },
            h('span', { class: 'hz-row-name' }, w.label),
            h(
              'span',
              { class: 'hz-row-sub' },
              `${votesText(w.votes)} · ${formatWhen(new Date(w.createdAt))}${w.own ? tm('byYou') : ''}`,
            ),
            w.note ? h('span', { class: 'sh-text', 'data-testid': 'wish-note' }, w.note) : null,
            w.reply ? h('span', { class: 'sh-text' }, tm('answer', { text: w.reply })) : null,
          ),
          vote,
        );
      }),
    );
  }

  private vote(id: string): void {
    const myGen = gen;
    void call({
      method: 'POST',
      path: '/s/api/wishes/vote',
      body: { id },
      guard: isShareWishes,
    }).then((r) => {
      if (myGen !== gen) return;
      if (r.ok) this.set(r.data, false);
      else if (!fail(r.failure)) this.out.replaceChildren(alertBox('crit', errorLine(r.failure)));
    });
  }
}

type TargetReader = () => WishTarget | null;

function modPicker(detail: HTMLElement): TargetReader {
  let picked: { projectId: string; title: string } | null = null;
  const q = field(tm('searchMod'), {
    autocomplete: 'off',
    maxlength: 60,
    placeholder: tm('modPh'),
  });
  const hits = h('div', { class: 'sh-requests' });
  const find = button({ label: tm('search'), size: 'sm' });
  find.addEventListener('click', () => {
    const text = q.input.value.trim();
    q.setError(text.length < 2 ? tm('min2') : null);
    if (text.length < 2) return;
    find.disabled = true;
    const myGen = gen;
    void call({
      path: `/s/api/wishes/mods?q=${encodeURIComponent(text)}`,
      guard: isModHits,
    }).then((r) => {
      if (myGen !== gen) return;
      find.disabled = false;
      if (!r.ok) {
        if (!fail(r.failure)) hits.replaceChildren(alertBox('warn', errorLine(r.failure)));
        return;
      }
      if (!r.data.hits.length) {
        hits.replaceChildren(h('p', { class: 'sh-text' }, tm('nothingFound')));
        return;
      }
      hits.replaceChildren(
        ...r.data.hits.map((m) => {
          const pick = button({ label: m.title, size: 'sm', attrs: { 'aria-pressed': 'false' } });
          pick.addEventListener('click', () => {
            picked = { projectId: m.projectId, title: m.title };
            for (const b of hits.querySelectorAll('button')) {
              b.setAttribute('aria-pressed', b === pick ? 'true' : 'false');
            }
          });
          return h(
            'div',
            { class: 'hz-row' },
            h(
              'div',
              { class: 'hz-row-main' },
              pick,
              h('span', { class: 'hz-row-sub' }, m.description),
            ),
          );
        }),
      );
    });
  });
  detail.replaceChildren(q.root, h('div', { class: 'hz-form-actions' }, find), hits);
  return () => (picked ? { kind: 'mod', ...picked } : null);
}

function settingPicker(detail: HTMLElement, d: ShareWishes): TargetReader {
  const keySel = select(
    tm('setting'),
    d.options.settings.map((o) => ({ value: o.key, label: o.label })),
  );
  const valueSlot = h('div', {});
  let readValue: () => string = () => '';
  const showValue = (): void => {
    const opt = d.options.settings.find((o) => o.key === keySel.el.value);
    if (!opt) return;
    if (opt.type === 'select' || opt.type === 'boolean') {
      const choices =
        opt.type === 'boolean'
          ? [
              { value: 'true', label: tm('on') },
              { value: 'false', label: tm('off') },
            ]
          : opt.options;
      const v = select(tm('value'), choices);
      valueSlot.replaceChildren(v.root);
      readValue = () => v.el.value;
    } else {
      const v = field(tm('value'), {
        type: 'number',
        min: opt.min ?? undefined,
        max: opt.max ?? undefined,
        inputmode: 'numeric',
      });
      valueSlot.replaceChildren(v.root);
      readValue = () => v.input.value;
    }
  };
  keySel.el.addEventListener('change', showValue);
  showValue();
  detail.replaceChildren(keySel.root, valueSlot);
  return () => {
    const opt = d.options.settings.find((o) => o.key === keySel.el.value);
    const value = opt ? settingValue(opt, readValue()) : null;
    return opt && value !== null ? { kind: 'setting', key: opt.key, value } : null;
  };
}

function wishForm(
  d: ShareWishes,
  out: HTMLElement,
  onWishes: (next: ShareWishes) => void,
): HTMLElement {
  const kinds: { value: WishTarget['kind']; label: string }[] = [
    ...(d.options.mods ? [{ value: 'mod' as const, label: tm('mod') }] : []),
    ...(d.options.settings.length ? [{ value: 'setting' as const, label: tm('setting') }] : []),
    ...(d.options.templates.length ? [{ value: 'game' as const, label: tm('newGame') }] : []),
  ];
  if (!kinds.length) return h('p', { class: 'sh-text' }, tm('nothingToWish'));
  const kindSel = select(tm('whatWish'), kinds);
  const detail = h('div', { class: 'hz-form' });
  let target: TargetReader = () => null;
  const showKind = (): void => {
    const kind = kindSel.el.value as WishTarget['kind'];
    if (kind === 'mod') target = modPicker(detail);
    else if (kind === 'setting') target = settingPicker(detail, d);
    else {
      const tplSel = select(
        tm('game'),
        d.options.templates.map((t) => ({ value: t.id, label: t.name })),
      );
      detail.replaceChildren(tplSel.root);
      target = () => (tplSel.el.value ? { kind: 'game', templateId: tplSel.el.value } : null);
    }
  };
  kindSel.el.addEventListener('change', showKind);
  showKind();

  const note = field(
    tm('why'),
    { autocomplete: 'off', maxlength: WISH_NOTE_MAX },
    tm('whyHint', { n: WISH_NOTE_MAX }),
  );
  const send = button({ label: tm('sendWish'), type: 'submit', icon: 'plus' });
  const form = h(
    'form',
    { class: 'hz-form', novalidate: true },
    kindSel.root,
    detail,
    note.root,
    h('div', { class: 'hz-form-actions' }, send),
  );
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const text = note.input.value.trim();
    const err = wishNoteError(text);
    note.setError(err);
    if (err) return;
    const t = target();
    if (!t) {
      out.replaceChildren(alertBox('warn', tm('pickWish')));
      return;
    }
    send.disabled = true;
    const myGen = gen;
    void call({
      method: 'POST',
      path: '/s/api/wishes',
      body: { target: t, note: text },
      guard: isShareWishes,
    }).then((r) => {
      if (myGen !== gen) return;
      send.disabled = false;
      if (r.ok) {
        note.input.value = '';
        out.replaceChildren(alertBox('ok', tm('wishSent'), tm('adminNotified')));
        onWishes(r.data);
        return;
      }
      const line = wishError(r.failure);
      if (line) out.replaceChildren(alertBox('warn', line));
      else if (!fail(r.failure)) out.replaceChildren(alertBox('crit', errorLine(r.failure)));
    });
  });
  return form;
}

let selectN = 0;

/** A labelled <select> with hz-field markup; option texts are set as text. */
function select(
  label: string,
  options: { value: string; label: string }[],
): { root: HTMLDivElement; el: HTMLSelectElement } {
  const id = `sh-s${++selectN}`;
  const el = h('select', { id, class: 'hz-input' });
  for (const o of options) el.append(h('option', { value: o.value }, o.label));
  const root = h(
    'div',
    { class: 'hz-field' },
    h('label', { class: 'hz-field-label', for: id }, label),
    el,
  );
  return { root, el };
}

// ---- M12: world download ------------------------------------------------------------------

function worldTile(gameName: () => string): HTMLElement {
  const get = button({ label: tm('worldDl'), icon: 'cloud' });
  const out = h('div', { class: 'sh-slot', 'aria-live': 'polite' });
  const progress = h('p', { class: 'sh-text', hidden: true });
  get.addEventListener('click', () => {
    get.disabled = true;
    out.replaceChildren();
    progress.hidden = false;
    progress.textContent = tm('packing');
    const myGen = gen;
    let last = 0;
    void download(cred, '/s/api/world', (loaded, total) => {
      // Update the line at most every 256 KB, not on every chunk.
      if (loaded - last < 256 * 1024 && loaded !== total) return;
      last = loaded;
      progress.textContent = tm('loadingProgress', { progress: progressText(loaded, total) });
    }).then((r) => {
      if (myGen !== gen) return;
      get.disabled = false;
      progress.hidden = true;
      if (r.ok) {
        const name = downloadName(r.data.disposition, gameName());
        saveBlob(r.data.blob, name);
        out.replaceChildren(
          alertBox(
            'ok',
            tm('saved', { name }),
            tm('savedText', { size: progressText(r.data.blob.size, null) }),
          ),
        );
        say(tm('saved', { name }));
      } else if (!fail(r.failure)) {
        out.replaceChildren(alertBox('crit', downloadErrorLine(r.failure)));
      }
    });
  });
  return tile({
    title: tm('world'),
    icon: 'cloud',
    body: [
      h('p', { class: 'sh-text' }, tm('worldText')),
      h('div', { class: 'hz-form-actions' }, get),
      progress,
      out,
    ],
  });
}

/** Saves a Blob as a file through a temporary object URL (no token in any URL). */
function saveBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = h('a', { href: url, download: name, hidden: true });
  document.body.append(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

// ---- M39 Teil 2: invitation page (/s/e/<token>) and redeeming on the portal -------------

function inviteMessage(title: string, text: string): void {
  document.title = tm('inviteDoc', { title });
  mount(
    h('main', { class: 'sh-page sh-narrow' }, heading(title), alertBox('warn', title, text)),
    true,
  );
}

async function startInvite(): Promise<void> {
  const r = await call({ path: '/s/api/invite', guard: isInviteInfo });
  if (r.ok) {
    mount(inviteScreen(r.data), false);
    return;
  }
  const m = inviteFailure(r.failure);
  inviteMessage(m.title, m.text);
}

function inviteScreen(i: InviteInfo): HTMLElement {
  // A registration link only makes the account: "Registrieren", no redeem hint.
  const register = i.kind === 'account';
  const title = register ? tm('register') : tm('invitation');
  document.title = title;
  const name = field(
    tm('yourName'),
    { autocomplete: 'off', maxlength: 40, value: i.label },
    tm('nameHint'),
  );
  // M44: the invitation makes a lasting account.
  const acc = accountFields(true);
  const submit = button({
    label: register ? tm('createAccount') : tm('accept'),
    variant: 'primary',
    type: 'submit',
    icon: 'check',
  });
  const out = h('div', { class: 'sh-slot', 'aria-live': 'polite' });
  const form = h(
    'form',
    { class: 'hz-form', novalidate: true },
    name.root,
    h('p', { class: 'sh-text' }, ta('inviteAccount')),
    ...acc.roots,
    h('div', { class: 'hz-form-actions' }, submit),
    out,
  );
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const v = name.input.value.trim();
    const err = personError(v);
    name.setError(err);
    if (err) {
      name.input.focus();
      return;
    }
    const a = acc.check();
    if (!a) return;
    submit.disabled = true;
    void call({
      method: 'POST',
      path: '/s/api/invite/accept',
      body: { name: v, username: a.username, password: a.password },
      guard: isAccountSession,
    }).then((r) => {
      submit.disabled = false;
      if (r.ok) {
        signedIn(r.data);
        return;
      }
      if (r.failure.error === 'username_taken') {
        acc.username?.setError(errorLine(r.failure));
        acc.username?.input.focus();
        return;
      }
      const m = inviteFailure(r.failure);
      if (m.final) inviteMessage(m.title, m.text);
      else out.replaceChildren(alertBox('crit', m.title, m.text));
    });
  });
  return h(
    'main',
    { class: 'sh-page sh-narrow' },
    heading(title),
    tile({
      title: tm('forLabel', { name: i.label }),
      icon: 'users',
      body: [
        h('p', { class: 'sh-text' }, inviteWhat(i)),
        ...(inviteRole(i) === null ? [] : [h('p', { class: 'sh-text' }, inviteRole(i) ?? '')]),
        h('p', { class: 'sh-text' }, inviteTerms(i)),
        form,
        ...(register ? [] : [h('p', { class: 'sh-text' }, tm('haveLink'))]),
      ],
    }),
  );
}

// ---- M44: accounts (login, own password, logout) ------------------------------------------

interface AccountFields {
  roots: HTMLElement[];
  username: ReturnType<typeof field> | null;
  /** Checked values, or null (errors shown, focus on the first wrong field). */
  check(): { username?: string; password: string } | null;
}

/** User name (optional) and password twice, checked like the core. */
function accountFields(withUsername: boolean): AccountFields {
  const username = withUsername
    ? field(
        ta('username'),
        {
          autocomplete: 'username',
          autocapitalize: 'none',
          spellcheck: 'false',
          maxlength: 32,
          required: true,
        },
        ta('usernameHint'),
      )
    : null;
  const pw = field(
    ta('password'),
    { type: 'password', autocomplete: 'new-password', maxlength: 128, required: true },
    ta('passwordHint'),
  );
  const pw2 = field(ta('passwordRepeat'), {
    type: 'password',
    autocomplete: 'new-password',
    maxlength: 128,
    required: true,
  });
  return {
    roots: username ? [username.root, pw.root, pw2.root] : [pw.root, pw2.root],
    username,
    check() {
      const u = username ? username.input.value.trim().toLowerCase() : undefined;
      const uErr = u === undefined ? null : usernameError(u);
      username?.setError(uErr);
      const pErr = passwordError(pw.input.value, pw2.input.value);
      pw.setError(pErr === ta('passwordMismatch') ? null : pErr);
      pw2.setError(pErr === ta('passwordMismatch') ? pErr : null);
      if (uErr) {
        username?.input.focus();
        return null;
      }
      if (pErr) {
        (pErr === ta('passwordMismatch') ? pw2 : pw).input.focus();
        return null;
      }
      return { ...(u === undefined ? {} : { username: u }), password: pw.input.value };
    },
  };
}

/** Keeps the session and opens the portal on /s/login (the link leaves the address bar). */
function signedIn(s: StoredSession): void {
  saveSession(s);
  if (window.location.pathname === LOGIN_PATH) {
    cred.token = s.token;
    cred.pin = null;
    cred.game = null;
    sessionMode = true;
    mode = 'unknown';
    show({ kind: 'loading' });
    void start();
    return;
  }
  window.location.replace(LOGIN_PATH);
}

async function signOut(): Promise<void> {
  await call({
    method: 'POST',
    path: '/s/api/account/logout',
    body: {},
    guard: (x): x is { ok: true } => typeof x === 'object' && x !== null,
  });
  clearSession();
  cred.token = '';
  sessionMode = false;
  show({ kind: 'login', message: null });
}

function loginScreen(message: string | null): HTMLElement {
  document.title = tm('docTitle', { title: ta('loginTitle') });
  const user = field(ta('username'), {
    autocomplete: 'username',
    autocapitalize: 'none',
    spellcheck: 'false',
    maxlength: 32,
    required: true,
  });
  const pw = field(ta('password'), {
    type: 'password',
    autocomplete: 'current-password',
    maxlength: 128,
    required: true,
  });
  const submit = button({ label: ta('signIn'), variant: 'primary', type: 'submit', icon: 'lock' });
  const out = h(
    'div',
    { class: 'sh-slot', 'aria-live': 'polite' },
    message ? alertBox('warn', message) : null,
  );
  const form = h(
    'form',
    { class: 'hz-form', novalidate: true },
    user.root,
    pw.root,
    h('div', { class: 'hz-form-actions' }, submit),
    out,
  );
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const u = user.input.value.trim().toLowerCase();
    if (!u || !pw.input.value) {
      (u ? pw : user).input.focus();
      return;
    }
    submit.disabled = true;
    void request(
      { token: '', pin: null, game: null },
      {
        method: 'POST',
        path: '/s/api/account/login',
        body: { username: u, password: pw.input.value },
        guard: isAccountSession,
      },
    ).then((r) => {
      submit.disabled = false;
      if (r.ok) {
        signedIn(r.data);
        return;
      }
      pw.input.value = '';
      const f = r.failure;
      const line =
        f.error === 'invalid_input'
          ? errorLine({ ...f, error: 'login_failed' })
          : f.error === 'locked'
            ? ta('lockedUntil', {
                time: formatWhen(new Date(Date.now() + (f.retryAfter ?? 900) * 1000)),
              })
            : (messageFor(screenFor(f) ?? { kind: 'loading' })?.title ?? errorLine(f));
      out.replaceChildren(alertBox('crit', line));
      pw.input.focus();
    });
  });
  return h(
    'main',
    { class: 'sh-page sh-narrow' },
    heading(ta('loginTitle')),
    tile({
      title: ta('loginTile'),
      icon: 'lock',
      body: [
        h('p', { class: 'sh-text' }, ta('loginText')),
        form,
        h('p', { class: 'sh-text' }, ta('noAccount')),
      ],
    }),
  );
}

/** A form that calls account/setup with the personal link (and its PIN). */
function setupForm(withUsername: boolean, label: string): HTMLFormElement {
  const acc = accountFields(withUsername);
  const submit = button({ label, variant: 'primary', type: 'submit', icon: 'check' });
  const out = h('div', { class: 'sh-slot', 'aria-live': 'polite' });
  const form = h(
    'form',
    { class: 'hz-form', novalidate: true },
    ...acc.roots,
    h('div', { class: 'hz-form-actions' }, submit),
    out,
  );
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const a = acc.check();
    if (!a) return;
    submit.disabled = true;
    void call({
      method: 'POST',
      path: '/s/api/account/setup',
      body: a,
      guard: isAccountSession,
    }).then((r) => {
      submit.disabled = false;
      if (r.ok) {
        signedIn(r.data);
        return;
      }
      if (r.failure.error === 'username_taken') {
        acc.username?.setError(errorLine(r.failure));
        acc.username?.input.focus();
        return;
      }
      if (r.failure.error === 'login_required') {
        out.replaceChildren(
          alertBox('warn', ta('resetGone'), ta('resetGoneText')),
          button({ label: ta('toLogin'), onClick: () => window.location.replace(LOGIN_PATH) }),
        );
        return;
      }
      if (screenFor(r.failure) && r.failure.error !== 'not_found') {
        fail(r.failure);
        return;
      }
      out.replaceChildren(alertBox('crit', errorLine(r.failure)));
    });
  });
  return form;
}

/** The personal link of an account with a login: only a new password (reset link). */
function setupScreen(): HTMLElement {
  document.title = tm('docTitle', { title: ta('resetTitle') });
  return h(
    'main',
    { class: 'sh-page sh-narrow' },
    heading(ta('resetTitle')),
    tile({
      title: ta('resetTitle'),
      icon: 'lock',
      body: [h('p', { class: 'sh-text' }, ta('resetText')), setupForm(false, ta('setPassword'))],
      footer: [
        button({ label: ta('toLogin'), onClick: () => window.location.replace(LOGIN_PATH) }),
      ],
    }),
  );
}

/** Built-in roles in the page language, own roles as the admin named them. */
function roleLabel(a: FriendPortal['account']): string {
  if (a.roleId === 'guest') return ta('roleGuest');
  if (a.roleId === 'friend') return ta('roleFriend');
  if (a.roleId === 'trusted') return ta('roleTrusted');
  return a.role ?? '';
}

/** Portal of a friend without a login: make the lasting account. */
function makeAccountTile(): HTMLElement {
  return tile({
    title: ta('makeTitle'),
    icon: 'users',
    body: [h('p', { class: 'sh-text' }, ta('makeText')), setupForm(true, ta('make'))],
  });
}

// ---- M45: own servers ---------------------------------------------------------------

/** "Meine Server": loaded after the portal, like "Server erstellen". */
function portalServersSlot(): HTMLElement {
  const slot = h('div', { class: 'sh-slot' });
  const myGen = gen;
  void call({ path: '/s/api/account/servers', guard: isFriendServerList }).then((r) => {
    if (myGen !== gen) return;
    if (r.ok) slot.replaceChildren(serversTile(r.data, slot));
    else if (!failHard(r.failure)) {
      slot.replaceChildren(
        tile({ title: tsv('title'), icon: 'plus', body: [alertBox('warn', errorLine(r.failure))] }),
      );
    }
  });
  return slot;
}

function serverRow(s: FriendServerList['servers'][number], slot: HTMLElement): HTMLElement {
  const status = s.state === 'waiting' ? 'busy' : s.online ? 'ok' : 'off';
  const text = s.state === 'waiting' ? tsv('waiting') : s.online ? tsv('online') : tsv('offline');
  const sub =
    s.state === 'waiting'
      ? tsv('waiting')
      : [valuesLine(s), tsv('games', { n: s.games })].join(' · ');
  const actions = h('div', { class: 'hz-row-actions' });
  const ask = (): void => {
    actions.replaceChildren(
      h('span', { class: 'hz-row-sub' }, tsv('removeConfirm', { name: s.name })),
      button({ label: tsv('removeYes'), variant: 'danger', size: 'sm', onClick: () => remove() }),
      button({ label: tsv('cancel'), size: 'sm', onClick: () => reset() }),
    );
  };
  const reset = (): void => {
    actions.replaceChildren(button({ label: tsv('remove'), size: 'sm', onClick: ask }));
  };
  const remove = (): void => {
    for (const b of actions.querySelectorAll('button')) b.disabled = true;
    void call({
      method: 'POST',
      path: '/s/api/account/servers/remove',
      body: { id: s.id },
      guard: isFriendServerList,
    }).then((r) => {
      if (r.ok) {
        slot.replaceChildren(serversTile(r.data, slot));
        say(tsv('removed', { name: s.name }));
      } else if (!failHard(r.failure)) {
        reset();
        say(errorLine(r.failure));
      }
    });
  };
  reset();
  return h(
    'div',
    { class: 'hz-row' },
    statusDot(status, text),
    h(
      'div',
      { class: 'hz-row-main' },
      h('span', { class: 'hz-row-name' }, s.name),
      h('span', { class: 'hz-row-sub' }, sub),
    ),
    actions,
  );
}

function serversTile(list: FriendServerList, slot: HTMLElement): HTMLElement {
  const used = list.servers.length;
  const body: (HTMLElement | null)[] = [
    h('p', { class: 'sh-text' }, tsv('intro')),
    used === 0
      ? h('p', { class: 'sh-text' }, tsv('none'))
      : h('div', { class: 'hz-rows' }, ...list.servers.map((s) => serverRow(s, slot))),
  ];
  if (!list.ready) body.push(alertBox('info', tsv('notReady')));
  else if (used < list.max) body.push(serverAddForm(slot));
  return tile({
    title: tsv('title'),
    icon: 'plus',
    meta: [h('span', {}, tsv('count', { used, max: list.max }))],
    body,
  });
}

function serverAddForm(slot: HTMLElement): HTMLElement {
  const name = field(
    tsv('name'),
    { autocomplete: 'off', spellcheck: 'false', maxlength: 24, required: true },
    tsv('nameHint'),
  );
  const submit = button({ label: tsv('add'), type: 'submit', variant: 'primary', icon: 'plus' });
  const out = h('div', {});
  const form = h(
    'form',
    { class: 'hz-form', novalidate: true },
    name.root,
    h('div', { class: 'hz-form-actions' }, submit),
    out,
  );
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const v = serverName(name.input.value);
    name.setError(v === null ? tsv('nameRule') : null);
    if (v === null) {
      name.input.focus();
      return;
    }
    submit.disabled = true;
    void call({
      method: 'POST',
      path: '/s/api/account/servers',
      body: { name: v },
      guard: isFriendServerEnroll,
    }).then((r) => {
      submit.disabled = false;
      if (r.ok) {
        form.replaceChildren(commandBox(r.data.command, r.data.expiresAt, slot));
        return;
      }
      const line = serverFailure(r.failure);
      if (line !== null) name.setError(line);
      else if (!failHard(r.failure)) name.setError(errorLine(r.failure));
    });
  });
  return form;
}

/** The one-time command: shown once, never stored on the page. */
function commandBox(command: string, expiresAt: string, slot: HTMLElement): HTMLElement {
  const pre = h('pre', { class: 'hz-term-body sh-term-body', tabindex: '0' }, command);
  return h(
    'div',
    {},
    alertBox(
      'info',
      tsv('commandTitle'),
      tsv('commandText', { time: formatWhen(new Date(expiresAt)) }),
    ),
    pre,
    h(
      'div',
      { class: 'hz-form-actions' },
      button({
        label: tsv('copy'),
        variant: 'primary',
        icon: 'copy',
        onClick: () => void copy(command).then((ok) => say(ok ? tsv('copied') : tsv('copyFailed'))),
      }),
      button({
        label: tm('refresh'),
        icon: 'refresh',
        onClick: () => {
          slot.replaceChildren(portalServersSlot());
        },
      }),
    ),
  );
}

/** M39 Teil 2: "Einladungslink einlösen" on the portal of an existing friend. */
function portalRedeemForm(): HTMLElement | null {
  const link = field(
    tm('redeemLabel'),
    { autocomplete: 'off', spellcheck: 'false', maxlength: 300 },
    tm('redeemHint'),
  );
  const submit = button({ label: tm('redeem'), type: 'submit', icon: 'plus' });
  const form = h(
    'form',
    { class: 'hz-form', novalidate: true },
    link.root,
    h('div', { class: 'hz-form-actions' }, submit),
  );
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const invite = inviteTokenFromText(link.input.value);
    link.setError(invite ? null : tm('notInvite'));
    if (!invite) {
      link.input.focus();
      return;
    }
    submit.disabled = true;
    void call({
      method: 'POST',
      path: '/s/api/friend/invite',
      body: { invite },
      guard: isFriendPortal,
    }).then((r) => {
      submit.disabled = false;
      if (r.ok) {
        show({ kind: 'friend', portal: r.data });
        say(tm('redeemed'));
        return;
      }
      // 404/410 here are about the invitation (the own link was checked just before).
      const m = inviteFailure(r.failure);
      if (m.final || !fail(r.failure)) link.setError(m.title);
    });
  });
  return form;
}

/** M39 Teil 2: the friend's own print access with upload (tailnet only). */
function portalOwnPrint(p: NonNullable<FriendPortal['print']>): HTMLElement | null {
  if (!p.own || !p.canUpload) return null;
  return new PrintPart('/s/api/friend/print').root;
}

// ---- polling -----------------------------------------------------------------------------

/**
 * Handles a failed request. Returns true when it replaced the page (revoked, expired,
 * PIN, locked …); otherwise the ready page shows the line and keeps polling.
 */
function fail(f: Failure): boolean {
  const next = screenFor(f);
  if (next) {
    if (next.kind === 'pin' && !next.wrong && cred.pin) {
      // The PIN we had is no longer accepted (e.g. link changed): ask again.
      cred.pin = null;
    }
    show(next);
    return true;
  }
  if (view) view.setError(errorLine(f));
  else mount(messageScreen({ kind: 'invalid' }), true);
  return false;
}

async function loadStatus(): Promise<void> {
  if (statusTimer) clearTimeout(statusTimer);
  statusTimer = null;
  if (view?.busy) {
    statusTimer = setTimeout(() => void loadStatus(), STATUS_EVERY_MS);
    return;
  }
  const myGen = gen;
  const r = await call({ path: '/s/api/status', guard: isShareStatus });
  if (myGen !== gen) return;
  if (r.ok) {
    view?.setError(null);
    show({ kind: 'ready', status: r.data });
  } else {
    if (r.failure.error === 'pin_wrong' || r.failure.error === 'locked') cred.pin = null;
    if (!view && !screenFor(r.failure)) {
      // Nothing to show yet: say what is wrong and try again.
      mount(
        h(
          'main',
          { class: 'sh-page sh-narrow' },
          heading(tm('userLink')),
          alertBox('warn', errorLine(r.failure)),
        ),
        false,
      );
    } else if (fail(r.failure)) {
      return;
    }
  }
  if (!isFinal(screen) && screen.kind !== 'pin' && screen.kind !== 'locked') {
    statusTimer = setTimeout(() => void loadStatus(), STATUS_EVERY_MS);
  }
}

// ---- start -------------------------------------------------------------------------------

append(app, [live]);
const inviteToken = inviteTokenFromPath(window.location.pathname);
if (inviteToken) {
  // M39 Teil 2: an invitation (/s/e/<token>).
  cred.token = inviteToken;
  show({ kind: 'loading' });
  void startInvite();
} else if (isLoginPath(window.location.pathname)) {
  // M44: the account login. A stored session opens the portal directly.
  const session = loadSession();
  if (session) {
    cred.token = session.token;
    sessionMode = true;
    show({ kind: 'loading' });
    void start();
  } else {
    show({ kind: 'login', message: null });
  }
} else if (!token) {
  show({ kind: 'invalid' });
} else {
  show({ kind: 'loading' });
  // Friend overview first; a plain share link answers 404 there (start() then polls it).
  void start();
}
