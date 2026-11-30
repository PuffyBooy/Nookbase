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
  inviteTerms,
  inviteTokenFromPath,
  inviteTokenFromText,
  inviteWhat,
  isFriendPortal,
  isInviteAccepted,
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
  return h('main', { class: 'sh-page sh-narrow' }, h('p', { class: 'sh-sub' }, 'Lade …'));
}

function messageScreen(s: Screen): HTMLElement {
  const m = messageFor(s) ?? {
    tone: 'crit' as const,
    title: 'Link ungültig.',
    text: 'Prüf, ob der Link vollständig kopiert ist.',
  };
  document.title = `${m.title} · Benutzerlink`;
  return h(
    'main',
    { class: 'sh-page sh-narrow' },
    heading(m.title),
    alertBox(m.tone, m.title, m.text),
  );
}

function pinScreen(s: Extract<Screen, { kind: 'pin' }>): HTMLElement {
  document.title = 'PIN eingeben · Benutzerlink';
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
    'Die 4 Ziffern hast du zusammen mit dem Link bekommen.',
  );
  pin.setError(pinText(s));
  const submit = button({ label: 'Öffnen', variant: 'primary', type: 'submit', icon: 'lock' });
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
      pin.setError('Genau 4 Ziffern.');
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
    h('h1', { class: 'display sh-title' }, 'PIN eingeben'),
    tile({
      title: 'Benutzerlink mit PIN',
      icon: 'lock',
      body: [h('p', { class: 'sh-text' }, 'Dieser Link ist mit einer PIN geschützt.'), form],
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
    document.title = `${game.name} · Benutzerlink`;
    this.title.textContent = game.name;
    this.sub.textContent = statusLine(game);
    this.foot.textContent = `Benutzerlink für ${person} · ${expiresText(expiresAt)}`;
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
      : h('div', { class: 'sh-text' }, 'Keine Adresse hinterlegt.');
    const pl = g.players;
    const players = h(
      'div',
      { class: 'hz-game-players' },
      h('span', { class: 'hz-num' }, pl ? String(pl.online) : '0'),
      h('span', { class: 'hz-unit' }, `/${pl ? pl.max : 0}`),
      h('div', { class: 'hz-label' }, 'Spieler'),
    );
    const online =
      pl && pl.names.length
        ? h(
            'div',
            { class: 'hz-game-online', 'aria-label': 'Spieler online' },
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
          ? statusDot(g.status, 'Schläft – Starten weckt den Server', 'Schläft')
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
          label: 'Starten',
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
          label: 'Stoppen',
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
          label: 'Neu starten',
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
    label: 'Alle Gameserver',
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
      label: 'Starten',
      variant: 'primary',
      size: 'sm',
      icon: 'play',
      attrs: { 'aria-label': `${g.game.name} starten` },
    });
    go.addEventListener('click', () => void startFromPortal(g, go, out));
    footer.push(go);
  }
  footer.push(
    button({
      label: hasMore(g) ? 'Öffnen' : 'Details',
      size: 'sm',
      onClick: () => openGame(g.key),
      attrs: { 'aria-label': `${g.game.name} öffnen` },
    }),
  );
  return tile({
    title: g.game.name,
    icon: 'gamepad',
    meta: [
      isSleeping(g.game)
        ? statusDot(g.game.status, 'Schläft – Starten weckt den Server', 'Schläft')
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
          ? `Dein eigener Server · ${rightsText(g.perms)}`
          : `Du darfst: ${rightsText(g.perms)}`,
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
  const svg = qrSvg(address, `QR-Code der Adresse von ${name}`);
  // The address button copies on click (one copy button only).
  const root = h('div', { class: 'sh-addr' }, addressButton(address));
  if (!svg) return root;
  const box = h('div', { class: 'sh-qr', 'data-theme': 'light', hidden: true }, svg);
  const qrBtn = button({ label: 'QR-Code', size: 'sm', variant: 'ghost' });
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
    const share = button({ label: 'Teilen', icon: 'link' });
    share.addEventListener('click', () => void shareInvite(text, out));
    body.push(
      h('p', { class: 'sh-text' }, 'Schick das deinen Mitspielern:'),
      h('p', { class: 'sh-share-text' }, text),
      h('div', { class: 'hz-form-actions' }, share),
      out,
    );
  } else {
    body.push(
      h('p', { class: 'sh-text' }, 'Noch keine Adresse für Mitspieler. Frag den Admin danach.'),
    );
  }
  if (players) body.push(whitelistForm(g.key, 'Spielername eintragen'));
  return tile({ title: `Mitspieler einladen · ${g.game.name}`, icon: 'users', body });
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
      ? alertBox('ok', 'Text kopiert.', 'In WhatsApp, Discord oder SMS einfügen.')
      : alertBox('warn', 'Kopieren ging nicht.', 'Text oben markieren und kopieren.'),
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
    'Minecraft-Name',
    { autocomplete: 'off', maxlength: 16, spellcheck: 'false', value: o.minecraftName ?? '' },
    'Damit kommst du auf die Whitelist. Der Admin bestätigt das.',
  );
  const submit = button({ label: 'Eintragen', variant: 'primary', type: 'submit' });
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
        say(`${v} eingetragen.`);
        void start();
      } else if (!fail(r.failure)) {
        name.setError(errorLine(r.failure));
      }
    });
  });
  return tile({ title: 'Whitelist', icon: 'users', body: [form] });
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
        ? ` · ${j.progress} %${j.remainingMin !== null ? ` · noch ${j.remainingMin} min` : ''}`
        : '';
    let back: HTMLButtonElement | null = null;
    if (j.state === 'pending' && onWithdraw) {
      back = button({ label: 'Zurückziehen', variant: 'ghost', size: 'sm' });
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
    title: 'Deine Druckaufträge',
    icon: 'plug',
    body: [
      h('p', { class: 'sh-text' }, quotaText(p)),
      p.jobs.length
        ? h('div', { class: 'sh-requests' }, ...printJobRows(p.jobs))
        : h('p', { class: 'sh-text' }, 'Noch keine Druckaufträge.'),
      h(
        'p',
        { class: 'sh-text' },
        p.own
          ? 'Neue Aufträge sendest du über deinen Link im Heimnetz (Tailnet).'
          : 'Neue Aufträge sendest du beim Gameserver mit 3D-Druck, über den Link im Heimnetz.',
      ),
    ],
  });
}

/** M38: hosted projects shared with the friend (read only). */
function portalProjectsTile(projects: FriendPortal['projects']): HTMLElement {
  return tile({
    title: 'Mit dir geteilt',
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
                `Projekt · ${pr.statusText} · ${untilText(pr.expiresAt, true)}`,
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
    title: 'Deine Einladungen',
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
                  i.active ? 'aktiv' : 'beendet',
                  i.active ? 'Aktiv' : 'Beendet',
                ),
                h(
                  'div',
                  { class: 'hz-row-main' },
                  h('span', { class: 'hz-row-name' }, i.target),
                  h(
                    'span',
                    { class: 'hz-row-sub' },
                    `${INVITE_KIND_TEXT[i.kind]} · eingelöst ${formatWhen(new Date(i.redeemedAt))} · ${untilText(i.expiresAt, i.active)}`,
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
          title: 'Server erstellen',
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
          `${st.text} · ${q.templateName} · ${q.memoryGb} GB · ${formatWhen(new Date(q.createdAt))}`,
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
      : h('p', { class: 'sh-text' }, 'Noch keine eigenen Server.'),
  );
  return tile({ title: 'Server erstellen', icon: 'plus', body });
}

function createForm(info: FriendCreateInfo, slot: HTMLElement): HTMLFormElement {
  const game = select(
    'Spiel',
    info.templates.map((t) => ({ value: t.id, label: t.name })),
  );
  const gameErr = h('span', { class: 'hz-field-error', hidden: true });
  game.root.append(gameErr);
  const name = field(
    'Name',
    {
      autocomplete: 'off',
      autocapitalize: 'none',
      spellcheck: 'false',
      maxlength: 32,
    },
    'So heißt dein Server, z. B. meine-welt.',
  );
  const free = freeRamGb(info.quota);
  const ram = field(
    'RAM in GB',
    {
      type: 'number',
      inputmode: 'numeric',
      min: 1,
      max: free,
      step: 1,
      value: String(suggestRamGb(info, game.el.value)),
    },
    `Höchstens ${free} GB frei.`,
  );
  game.el.addEventListener('change', () => {
    ram.input.value = String(suggestRamGb(info, game.el.value));
  });
  const submit = button({ label: 'Server erstellen', variant: 'primary', type: 'submit' });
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
      info.quota.approval === 'confirm'
        ? 'Der Admin bestätigt jeden neuen Server. Du siehst hier, wann er fertig ist.'
        : 'Der Server wird sofort erstellt.',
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
            ? `${body.name} angefragt. Der Admin bestätigt.`
            : `${body.name} wird erstellt.`,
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
  document.title = 'Dein Portal · Benutzerlink';
  const games = o.games.length
    ? o.games.flatMap((g) => [friendGameTile(g), g.own ? ownInviteTile(g) : null])
    : [alertBox('info', 'Noch kein Gameserver.', 'Sobald du einen hast, steht er hier.')];
  return h(
    'main',
    { class: 'sh-page' },
    h(
      'header',
      { class: 'sh-head' },
      heading(`Hallo ${o.person}`),
      h('p', { class: 'sh-sub' }, 'Deine Gameserver, Druckaufträge und was mit dir geteilt ist'),
      o.quota ? h('p', { class: 'sh-quota' }, portalQuotaText(o.quota)) : null,
    ),
    ...games,
    // Only friends with a create quota ask for it (saves a call against the rate limit).
    o.quota ? portalCreateSlot() : null,
    o.print ? portalPrintTile(o.print) : null,
    o.projects.length ? portalProjectsTile(o.projects) : null,
    portalInvitesTile(o),
    wantsMinecraftName(o) ? minecraftTile(o) : null,
    h(
      'div',
      { class: 'hz-form-actions' },
      button({
        label: 'Aktualisieren',
        size: 'sm',
        icon: 'refresh',
        onClick: () => void start(),
      }),
    ),
    h(
      'p',
      { class: 'sh-foot' },
      `Persönlicher Link für ${o.person} · ${expiresText(o.expiresAt)} · Tipp: „Zum Startbildschirm hinzufügen“ speichert ihn.`,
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
        heading('Benutzerlink'),
        alertBox('warn', errorLine(r.failure)),
      ),
      false,
    );
  }
}

function addressButton(address: string): HTMLButtonElement {
  const b = h(
    'button',
    { type: 'button', class: 'hz-addr', title: 'Adresse kopieren', 'data-key': 'addr' },
    h('span', {}, address),
    icon('copy', 12),
  );
  b.addEventListener('click', () => {
    void copy(address).then((ok) =>
      say(
        ok ? `Adresse ${address} kopiert.` : 'Kopieren ging nicht. Adresse markieren und kopieren.',
      ),
    );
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
    'aria-label': 'Konsole',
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
        h('span', {}, 'konsole'),
        h(
          'span',
          { class: 'hz-term-host' },
          canWrite ? 'lesen und schreiben' : blocks ? 'Chat und feste Befehle' : 'nur lesen',
        ),
      ),
      this.body,
    );
    this.body.append(h('div', { class: 'hz-term-line hz-term-dim' }, 'Warte auf Ausgabe …'));
    this.root = tile({
      title: 'Konsole',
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
    'aria-label': 'Befehl',
    placeholder: 'z. B. list',
    autocomplete: 'off',
    autocapitalize: 'none',
    spellcheck: 'false',
    maxlength: 200,
  });
  const send = button({ label: 'Senden', type: 'submit', icon: 'terminal' });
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
        out.textContent = r.data.output ? `Antwort: ${r.data.output}` : 'Gesendet.';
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
  const list = h('ul', { class: 'sh-blocks', 'aria-label': 'Erlaubte Befehle' });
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
      title: 'Modpack',
      icon: 'gamepad',
      body: [
        h('p', { class: 'sh-text' }, packText(r.data.pack)),
        h(
          'p',
          { class: 'sh-text' },
          link
            ? h(
                'a',
                { href: link, target: '_blank', rel: 'noopener noreferrer' },
                'Pack auf Modrinth öffnen',
              )
            : 'Dieses Pack im Launcher (z. B. CurseForge-App) installieren, gleiche Version.',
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
  return tile({ title: 'Whitelist', icon: 'users', body: [whitelistForm(null, 'Spielername')] });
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
    'Genau so, wie er im Spiel heißt.',
  );
  const add = button({ label: 'Hinzufügen', type: 'submit', icon: 'plus' });
  const remove = button({ label: 'Entfernen', variant: 'ghost' });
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
            op === 'add'
              ? `${name} steht auf der Whitelist.`
              : `${name} ist von der Whitelist entfernt.`,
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
      'Spielername',
      {
        autocomplete: 'off',
        autocapitalize: 'none',
        spellcheck: 'false',
        maxlength: 16,
        placeholder: 'Steve',
      },
      'Genau so, wie er im Spiel heißt. Der Admin bestätigt die Anfrage.',
    );
    const send = button({ label: 'Anfrage senden', type: 'submit', icon: 'plus' });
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
          out.replaceChildren(
            alertBox('ok', `Anfrage für ${name} gesendet.`, 'Der Admin bekommt eine Meldung.'),
          );
          onStatus(r.data);
        } else if (r.failure.error === 'busy') {
          out.replaceChildren(alertBox('warn', `Für ${name} gibt es schon eine Anfrage.`));
        } else if (!fail(r.failure)) {
          out.replaceChildren(alertBox('crit', errorLine(r.failure)));
        }
      });
    });
    this.root = tile({
      title: 'Auf die Whitelist',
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
      h('div', { class: 'hz-label' }, 'Deine Anfragen'),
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
    const pick = field(
      'Datei',
      { type: 'file', accept: '.3mf,.gcode' },
      'Fertig geslict als .3mf oder .gcode, höchstens 200 MB. Der Admin gibt jeden Druck frei.',
    );
    const send = button({ label: 'Druckauftrag senden', type: 'submit', icon: 'plus' });
    const reload = button({ label: 'Aktualisieren', variant: 'ghost', icon: 'refresh' });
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
      const err = file ? printFileError(file) : 'Datei wählen.';
      pick.setError(err);
      if (!file || err) return;
      send.disabled = true;
      this.out.replaceChildren(h('p', { class: 'sh-text' }, `Lädt ${formatBytes(file.size)} …`));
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
            alertBox('ok', `${file.name} gesendet.`, 'Der Admin bekommt eine Meldung.'),
          );
          say(`${file.name} gesendet.`);
          this.render(r.data);
        } else if (!fail(r.failure)) {
          this.out.replaceChildren(alertBox('crit', printErrorLine(r.failure)));
        }
      });
    });
    reload.addEventListener('click', () => this.load());
    this.root = tile({
      title: '3D-Druck',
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
        this.quota.textContent = 'Druckaufträge gehen nur über den Link im Heimnetz (Tailnet).';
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
      ? `Diese Woche ${s.usedThisWeek} von ${s.perWeek} Aufträgen.`
      : 'Der 3D-Drucker nimmt gerade keine Aufträge an.';
    if (!s.jobs.length) {
      this.list.replaceChildren();
      return;
    }
    this.list.replaceChildren(
      h('div', { class: 'hz-label' }, 'Deine Aufträge'),
      ...s.jobs.map((j) => {
        const st = PRINT_STATE_TEXT[j.state];
        const extra =
          j.progress !== null
            ? ` · ${j.progress} %${j.remainingMin !== null ? ` · noch ${j.remainingMin} min` : ''}`
            : '';
        let back: HTMLButtonElement | null = null;
        if (j.state === 'pending') {
          back = button({ label: 'Zurückziehen', variant: 'ghost', size: 'sm' });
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
      title: 'Wünsche',
      icon: 'plus',
      body: [
        h(
          'p',
          { class: 'sh-text' },
          'Schlag eine Mod, eine Einstellung oder ein neues Spiel vor. Der Admin entscheidet.',
        ),
        this.formSlot,
        this.out,
        this.list,
      ],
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
      this.list.replaceChildren(h('p', { class: 'sh-text' }, 'Noch keine Wünsche.'));
      return;
    }
    this.list.replaceChildren(
      h('div', { class: 'hz-label' }, 'Wünsche'),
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
              `${votesText(w.votes)} · ${formatWhen(new Date(w.createdAt))}${w.own ? ' · von dir' : ''}`,
            ),
            w.note ? h('span', { class: 'sh-text', 'data-testid': 'wish-note' }, w.note) : null,
            w.reply ? h('span', { class: 'sh-text' }, `Antwort: ${w.reply}`) : null,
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
  const q = field('Mod suchen', { autocomplete: 'off', maxlength: 60, placeholder: 'Karte' });
  const hits = h('div', { class: 'sh-requests' });
  const find = button({ label: 'Suchen', size: 'sm' });
  find.addEventListener('click', () => {
    const text = q.input.value.trim();
    q.setError(text.length < 2 ? 'Mindestens 2 Zeichen.' : null);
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
        hits.replaceChildren(h('p', { class: 'sh-text' }, 'Nichts gefunden.'));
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
    'Einstellung',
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
              { value: 'true', label: 'an' },
              { value: 'false', label: 'aus' },
            ]
          : opt.options;
      const v = select('Wert', choices);
      valueSlot.replaceChildren(v.root);
      readValue = () => v.el.value;
    } else {
      const v = field('Wert', {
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
    ...(d.options.mods ? [{ value: 'mod' as const, label: 'Mod' }] : []),
    ...(d.options.settings.length ? [{ value: 'setting' as const, label: 'Einstellung' }] : []),
    ...(d.options.templates.length ? [{ value: 'game' as const, label: 'Neues Spiel' }] : []),
  ];
  if (!kinds.length) return h('p', { class: 'sh-text' }, 'Hier gibt es nichts zu wünschen.');
  const kindSel = select('Was wünschst du dir?', kinds);
  const detail = h('div', { class: 'hz-form' });
  let target: TargetReader = () => null;
  const showKind = (): void => {
    const kind = kindSel.el.value as WishTarget['kind'];
    if (kind === 'mod') target = modPicker(detail);
    else if (kind === 'setting') target = settingPicker(detail, d);
    else {
      const tplSel = select(
        'Spiel',
        d.options.templates.map((t) => ({ value: t.id, label: t.name })),
      );
      detail.replaceChildren(tplSel.root);
      target = () => (tplSel.el.value ? { kind: 'game', templateId: tplSel.el.value } : null);
    }
  };
  kindSel.el.addEventListener('change', showKind);
  showKind();

  const note = field(
    'Warum? (optional)',
    { autocomplete: 'off', maxlength: WISH_NOTE_MAX },
    `Höchstens ${WISH_NOTE_MAX} Zeichen. Der Admin sieht deinen Namen.`,
  );
  const send = button({ label: 'Wunsch senden', type: 'submit', icon: 'plus' });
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
      out.replaceChildren(alertBox('warn', 'Bitte zuerst auswählen, was du dir wünschst.'));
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
        out.replaceChildren(alertBox('ok', 'Wunsch gesendet.', 'Der Admin bekommt eine Meldung.'));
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
  const get = button({ label: 'Welt herunterladen', icon: 'cloud' });
  const out = h('div', { class: 'sh-slot', 'aria-live': 'polite' });
  const progress = h('p', { class: 'sh-text', hidden: true });
  get.addEventListener('click', () => {
    get.disabled = true;
    out.replaceChildren();
    progress.hidden = false;
    progress.textContent = 'Server packt die Welt …';
    const myGen = gen;
    let last = 0;
    void download(cred, '/s/api/world', (loaded, total) => {
      // Update the line at most every 256 KB, not on every chunk.
      if (loaded - last < 256 * 1024 && loaded !== total) return;
      last = loaded;
      progress.textContent = `Lädt … ${progressText(loaded, total)}`;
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
            `${name} gespeichert.`,
            `${progressText(r.data.blob.size, null)}. Nächster Download in 1 Stunde.`,
          ),
        );
        say(`${name} gespeichert.`);
      } else if (!fail(r.failure)) {
        out.replaceChildren(alertBox('crit', downloadErrorLine(r.failure)));
      }
    });
  });
  return tile({
    title: 'Welt',
    icon: 'cloud',
    body: [
      h(
        'p',
        { class: 'sh-text' },
        'Die Welt als tar.zst. Höchstens 1× pro Stunde, kann mehrere GB groß sein. Die Seite lädt sie zuerst ganz, dann speichert der Browser die Datei.',
      ),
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
  document.title = `${title} · Einladung`;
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
  document.title = 'Einladung';
  const name = field(
    'Dein Name',
    { autocomplete: 'off', maxlength: 40, value: i.label },
    'So sieht dich der Admin.',
  );
  const submit = button({ label: 'Annehmen', variant: 'primary', type: 'submit', icon: 'check' });
  const out = h('div', { class: 'sh-slot', 'aria-live': 'polite' });
  const form = h(
    'form',
    { class: 'hz-form', novalidate: true },
    name.root,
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
    submit.disabled = true;
    void call({
      method: 'POST',
      path: '/s/api/invite/accept',
      body: { name: v },
      guard: isInviteAccepted,
    }).then((r) => {
      submit.disabled = false;
      if (r.ok) {
        mount(acceptedScreen(r.data.token), true);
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
    heading('Einladung'),
    tile({
      title: `Für ${i.label}`,
      icon: 'users',
      body: [
        h('p', { class: 'sh-text' }, inviteWhat(i)),
        h('p', { class: 'sh-text' }, inviteTerms(i)),
        form,
        h(
          'p',
          { class: 'sh-text' },
          'Schon einen persönlichen Link? Dann öffne ihn und füge diese Einladung dort unter „Einladungslink einlösen“ ein.',
        ),
      ],
    }),
  );
}

/** The new friend's own link, shown once; then the portal opens on it. */
function acceptedScreen(friendToken: string): HTMLElement {
  document.title = 'Willkommen · Benutzerlink';
  const path = `/s/${friendToken}`;
  const url = `${window.location.origin}${path}`;
  const go = button({ label: 'Zu deinem Portal', variant: 'primary', icon: 'play' });
  go.addEventListener('click', () => window.location.replace(path));
  return h(
    'main',
    { class: 'sh-page sh-narrow' },
    heading('Willkommen'),
    alertBox(
      'warn',
      'Dein persönlicher Link wird nur jetzt angezeigt.',
      'Speicher ihn (am besten „Zum Startbildschirm hinzufügen“). Die Einladung gilt nicht mehr.',
    ),
    tile({
      title: 'Dein persönlicher Link',
      icon: 'link',
      body: [addressButton(url)],
      footer: [go],
    }),
  );
}

/** M39 Teil 2: "Einladungslink einlösen" on the portal of an existing friend. */
function portalRedeemForm(): HTMLElement | null {
  const link = field(
    'Einladungslink einlösen',
    { autocomplete: 'off', spellcheck: 'false', maxlength: 300 },
    'Den Link aus der Einladung hier einfügen. Das Recht kommt zu deinem Link dazu.',
  );
  const submit = button({ label: 'Einlösen', type: 'submit', icon: 'plus' });
  const form = h(
    'form',
    { class: 'hz-form', novalidate: true },
    link.root,
    h('div', { class: 'hz-form-actions' }, submit),
  );
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const invite = inviteTokenFromText(link.input.value);
    link.setError(invite ? null : 'Das ist kein Einladungslink.');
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
        say('Einladung eingelöst.');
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
          heading('Benutzerlink'),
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
} else if (!token) {
  show({ kind: 'invalid' });
} else {
  show({ kind: 'loading' });
  // Friend overview first; a plain share link answers 404 there (start() then polls it).
  void start();
}
