import {
  isPaletteQuestion,
  parsePaletteIntent,
  type ContainerSummary,
  type GameSummary,
  type HaState,
  type Modules,
  type PaletteVerb,
  type RepoSummary,
  type ServerSummary,
  type Suggestion,
} from '@hz/shared';
import { useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useId, useMemo, useState, type KeyboardEvent, type ReactElement } from 'react';
import { Button, Icon, type IconName } from '@hz/ui';
import { Dialog } from '../components/Dialog.js';
import { FormError } from '../components/FormError.js';
import { isApiError } from '../lib/api.js';
import { containersKey, runContainerAction } from '../lib/containers.js';
import { useContainers, useGames, useRepos, useServers } from '../lib/data.js';
import { errorText } from '../lib/errors.js';
import { findGameContainer, gameAction, gamesKey, isGameRunning } from '../lib/games.js';
import { reposKey, startDeploy } from '../lib/github.js';
import { haStateKey, isOn, itemUsable, withPending } from '../lib/ha.js';
import { pendingToggles, runToggle } from '../lib/haActions.js';
import { ALL_MODULES_ON, visibleNavItems } from '../lib/modules.js';
import { askPalette } from '../lib/suggestions.js';
import { ApplyDialog } from '../pages/suggestions/SuggestionRow.js';
import { aiErrorText } from '../pages/suggestions/SuggestionsPage.js';
import { showErrorToast } from './AlertToasts.js';
import { navItems, settingsItem, shortcutLabel } from '../nav.js';
import { tr, useT } from '../i18n/dict.js';
import { navDict } from '../i18n/shell.js';
import { pageMetaDict, paletteDict } from './i18n.js';

const t = tr(paletteDict);
const pm = tr(pageMetaDict);
const nav = tr(navDict);

/** A fixed page action whose label follows the language (getters, read when listed). */
function pageAction(id: string, label: () => string, to: string, icon: IconName): PaletteCommand {
  return {
    id,
    get label() {
      return label();
    },
    to,
    icon,
    get hint() {
      return t('page');
    },
  };
}

export interface PaletteConfirm {
  /** Question in the confirm view, status first: "minecraft neu starten?" */
  title: string;
  text: string;
  /** Button label (verb in the infinitive). */
  action: string;
}

export interface PaletteCommand {
  id: string;
  label: string;
  /** Navigation target; ignored when `run` is set. */
  to: string;
  /** Action instead of navigation. A rejected promise shows its error in the palette. */
  run?: (() => Promise<unknown>) | undefined;
  /** Destructive or disruptive actions ask first. */
  confirm?: PaletteConfirm | undefined;
  icon?: IconName | undefined;
  hint?: string | undefined;
}

/** Pages: always listed, also with an empty query. Switched-off modules are left out. */
export function pageCommands(modules: Modules = ALL_MODULES_ON): PaletteCommand[] {
  return [
    ...visibleNavItems(navItems, modules).map((it, i) => ({
      id: it.id,
      label: it.label,
      to: it.href ?? '/',
      icon: it.icon,
      hint: shortcutLabel(it, i) || undefined,
    })),
    { id: settingsItem.id, label: settingsItem.label, to: settingsItem.href },
  ];
}

/** All pages with every module on. */
export const paletteCommands: PaletteCommand[] = pageCommands();

/** Fixed actions that only show up while searching. */
export const staticActions: PaletteCommand[] = [
  pageAction('wall', () => t('openWall'), '/wall', 'wifi'),
  // M39 Komfort (pages without a nav entry).
  pageAction('problems', () => pm('problems'), '/problems', 'bell'),
  pageAction('cleanup', () => pm('cleanup'), '/cleanup', 'container'),
  pageAction('update-assistant', () => pm('updateAssistant'), '/update-assistant', 'refresh'),
];

/**
 * "Licht Wohnzimmer ausschalten": one command per overview switch while HA is
 * connected. They only show up while searching, so the empty palette stays a page list.
 */
export function haCommands(qc: QueryClient, state: HaState | undefined): PaletteCommand[] {
  if (!state) return [];
  const view = withPending(state, pendingToggles.snapshot());
  return view.items
    .filter((i) => i.kind === 'toggle' && i.overview && itemUsable(view, i) && !i.pending)
    .map((i) => {
      const on = isOn(i);
      return {
        id: `ha:${i.entityId}`,
        label: t(on ? 'switchOff' : 'switchOn', { name: i.label }),
        to: '/home',
        icon: 'power' as const,
        hint: on ? t('on') : t('off'),
        // Errors revert the switch and show a short toast.
        run: () =>
          runToggle(qc, i.entityId, !on).catch((err: unknown) =>
            showErrorToast(t('notSwitched', { name: i.label }), errorText(err)),
          ),
      };
    });
}

/** Servers: detail page and "Konsole <server>" where the console is allowed. */
export function serverCommands(servers: readonly ServerSummary[]): PaletteCommand[] {
  return servers.flatMap((s) => {
    const out: PaletteCommand[] = [
      {
        id: `server:${s.id}`,
        label: s.name,
        to: `/servers/${encodeURIComponent(s.id)}`,
        icon: 'server',
        hint: pm('server'),
      },
    ];
    if (s.allowTerminal && s.connected) {
      out.push({
        id: `console:${s.id}`,
        label: t('console', { name: s.name }),
        to: `/console?server=${encodeURIComponent(s.id)}`,
        icon: 'terminal',
        hint: t('consoleHint'),
      });
    }
    return out;
  });
}

/** Containers: logs and restart (asks first). Game containers are handled as games. */
export function containerCommands(
  qc: QueryClient,
  containers: readonly ContainerSummary[],
): PaletteCommand[] {
  return containers.flatMap((c) => [
    {
      id: `container-logs:${c.id}`,
      label: t('containerLogs', { name: c.name }),
      to: `/containers/${encodeURIComponent(c.id)}/logs`,
      icon: 'container' as const,
      hint: c.serverName,
    },
    {
      id: `container-restart:${c.id}`,
      label: t('restart', { name: c.name }),
      to: '/containers',
      icon: 'refresh' as const,
      hint: c.serverName,
      confirm: {
        title: t('restartContainerQ', { name: c.name, server: c.serverName }),
        text: t('restartContainerText'),
        action: t('restartAction'),
      },
      run: async () => {
        await runContainerAction(c.id, 'restart');
        await qc.invalidateQueries({ queryKey: containersKey });
      },
    },
  ]);
}

/** Games: start when stopped; stop and restart (ask first) when running. */
export function gameCommands(qc: QueryClient, games: readonly GameSummary[]): PaletteCommand[] {
  return games.flatMap((g) => {
    const act = (action: 'start' | 'stop' | 'restart') => async () => {
      await gameAction(g.id, action);
      await qc.invalidateQueries({ queryKey: gamesKey });
    };
    const page: PaletteCommand = {
      id: `game:${g.id}`,
      label: g.name,
      to: `/games/${encodeURIComponent(g.id)}`,
      icon: 'gamepad',
      hint: nav('games'),
    };
    if (!isGameRunning(g)) {
      return [
        page,
        {
          id: `game-start:${g.id}`,
          label: t('start', { name: g.name }),
          to: '/games',
          icon: 'play',
          hint: g.serverName,
          run: act('start'),
        },
      ];
    }
    return [
      page,
      {
        id: `game-restart:${g.id}`,
        label: t('restart', { name: g.name }),
        to: '/games',
        icon: 'refresh',
        hint: g.serverName,
        confirm: {
          title: t('restartQ', { name: g.name }),
          text: t('restartGameText'),
          action: t('restartAction'),
        },
        run: act('restart'),
      },
      {
        id: `game-stop:${g.id}`,
        label: t('stop', { name: g.name }),
        to: '/games',
        icon: 'stop',
        hint: g.serverName,
        confirm: {
          title: t('stopQ', { name: g.name }),
          text: t('stopGameText'),
          action: t('stopAction'),
        },
        run: act('stop'),
      },
    ];
  });
}

function repoName(fullName: string): string {
  return fullName.split('/').pop() ?? fullName;
}

/** "my-app deployen" (one target) or "my-app auf heimserver deployen". */
export function repoCommands(qc: QueryClient, repos: readonly RepoSummary[]): PaletteCommand[] {
  return repos.flatMap((r) => {
    const name = repoName(r.fullName);
    const page: PaletteCommand = {
      id: `repo:${r.id}`,
      label: name,
      to: `/github/${encodeURIComponent(r.id)}`,
      icon: 'git',
      hint: pm('repo'),
    };
    const deploys = r.targets
      .filter((tg) => tg.headSha && !tg.deploying)
      .map((tg): PaletteCommand => ({
        id: `deploy:${tg.id}`,
        label:
          r.targets.length > 1
            ? t('deployOn', { name, server: tg.serverName })
            : t('deploy', { name }),
        to: `/github/${encodeURIComponent(r.id)}`,
        icon: 'git',
        hint: tg.serverName,
        confirm: {
          title: t('deployQ', { name, server: tg.serverName }),
          text:
            t('deployText', {
              sha: tg.headSha?.slice(0, 7) ?? '',
              branch: tg.branch,
              path: tg.path,
            }) + (tg.behind ? t('deployBehind', { n: tg.behind }) : ''),
          action: t('deployAction'),
        },
        run: async () => {
          await startDeploy(tg.id, { sha: tg.headSha ?? undefined });
          await qc.invalidateQueries({ queryKey: reposKey });
        },
      }));
    return [page, ...deploys];
  });
}

export function withoutGames(
  containers: readonly ContainerSummary[],
  games: readonly GameSummary[],
): ContainerSummary[] {
  const own = new Set(games.map((g) => findGameContainer(g, containers)?.id));
  // Containers with the label homelab.game belong to a game server, known or not.
  return containers.filter((c) => c.game == null && !own.has(c.id));
}

export function filterCommands(commands: PaletteCommand[], query: string): PaletteCommand[] {
  const q = query.trim().toLowerCase();
  if (!q) return commands;
  const words = q.split(/\s+/);
  return commands.filter((c) => {
    const hay = `${c.label} ${c.hint ?? ''}`.toLowerCase();
    return words.every((w) => hay.includes(w)) || (!c.run && c.to.toLowerCase().includes(q));
  });
}

/** Command id prefixes per fixed-command verb ("starte minecraft" -> game-start:…). */
const VERB_PREFIXES: Record<PaletteVerb, readonly string[]> = {
  start: ['game-start:'],
  stop: ['game-stop:'],
  restart: ['game-restart:', 'container-restart:'],
  logs: ['container-logs:'],
  console: ['console:'],
  open: ['game:', 'server:', 'repo:'],
};

/**
 * The fixed-command parser (no AI, no request): "starte minecraft" puts the matching
 * action first, also when the plain word search finds nothing ("starte neu valheim").
 */
export function intentCommands(commands: PaletteCommand[], query: string): PaletteCommand[] {
  const intent = parsePaletteIntent(query);
  if (!intent) return [];
  const words = intent.subject.split(' ').filter(Boolean);
  return commands.filter((c) => {
    if (!VERB_PREFIXES[intent.verb].some((p) => c.id.startsWith(p))) return false;
    const label = c.label.toLowerCase();
    return words.every((w) => label.includes(w));
  });
}

/** Results: fixed commands from the parser first, then the word search. */
export function paletteResults(commands: PaletteCommand[], query: string): PaletteCommand[] {
  const fixed = intentCommands(commands, query);
  const seen = new Set(fixed.map((c) => c.id));
  return [...fixed, ...filterCommands(commands, query).filter((c) => !seen.has(c.id))];
}

/** Id of the "KI fragen" row; picking it asks the AI, nothing else. */
export const AI_ASK_ID = 'ai:ask';

/** "KI fragen" shows up for questions and when nothing else matches (module ai only). */
export function showAiRow(query: string, hits: number, aiOn: boolean): boolean {
  if (!aiOn) return false;
  const q = query.trim();
  if (q.length < 3 || parsePaletteIntent(q) !== null) return false;
  return isPaletteQuestion(q) || hits === 0;
}

export interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  onRun: (to: string) => void;
  /** Optional modules; pages and actions of switched-off ones are left out. */
  modules?: Modules | undefined;
}

export function CommandPalette({
  open,
  onClose,
  onRun,
  modules = ALL_MODULES_ON,
}: CommandPaletteProps): ReactElement {
  return (
    <Dialog open={open} onClose={onClose} label={t('palette')} className="hz-palette">
      <PaletteBody onClose={onClose} onRun={onRun} modules={modules} />
    </Dialog>
  );
}

const MAX_RESULTS = 50;

function PaletteBody({
  onClose,
  onRun,
  modules,
}: Omit<CommandPaletteProps, 'open' | 'modules'> & { modules: Modules }): ReactElement {
  const t = useT(paletteDict);
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const [confirm, setConfirm] = useState<PaletteCommand | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const listId = useId();
  const qc = useQueryClient();
  const [ha] = useState(() =>
    modules.homeassistant ? haCommands(qc, qc.getQueryData<HaState>(haStateKey)) : [],
  );
  // Loaded while the palette is open, so "minecraft neu starten" works from any page.
  const servers = useServers();
  const containers = useContainers();
  const games = useGames(modules.games);
  const repos = useRepos(modules.github);
  const pages = useMemo(() => pageCommands(modules), [modules]);
  const gameList = modules.games ? games.data : undefined;
  const repoList = modules.github ? repos.data : undefined;

  const actions = useMemo(
    () => [
      ...staticActions,
      ...serverCommands(servers.data ?? []),
      ...gameCommands(qc, gameList ?? []),
      ...repoCommands(qc, repoList ?? []),
      // Game containers are listed as games.
      ...containerCommands(qc, withoutGames(containers.data ?? [], gameList ?? [])),
      ...ha,
    ],
    [qc, servers.data, containers.data, gameList, repoList, ha],
  );
  const results = useMemo(() => {
    const hits = (query.trim() ? paletteResults([...pages, ...actions], query) : pages).slice(
      0,
      MAX_RESULTS,
    );
    if (!showAiRow(query, hits.length, modules.ai)) return hits;
    const ai: PaletteCommand = {
      id: AI_ASK_ID,
      label: t('askAi', { q: query.trim() }),
      to: '',
      hint: t('ai'),
    };
    // A question goes first, otherwise the AI row is the last resort.
    return isPaletteQuestion(query) ? [ai, ...hits] : [...hits, ai];
  }, [query, actions, pages, modules.ai]);
  // The AI is only asked on a click (or Enter) on the "KI fragen" row.
  const ask = useMutation({ mutationFn: askPalette });
  const [asked, setAsked] = useState<string | null>(null);
  const [applying, setApplying] = useState<Suggestion | null>(null);
  const current = Math.min(index, Math.max(results.length - 1, 0));
  const active = results[current];

  async function execute(cmd: PaletteCommand): Promise<void> {
    if (!cmd.run) {
      onClose();
      onRun(cmd.to);
      return;
    }
    if (!cmd.confirm) {
      onClose();
      void cmd.run().catch(() => undefined);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await cmd.run();
      onClose();
      onRun(cmd.to);
    } catch (err) {
      setBusy(false);
      if (!isApiError(err, 'step_up_required')) setError(errorText(err));
    }
  }

  function pick(cmd: PaletteCommand | undefined): void {
    if (!cmd) return;
    if (cmd.id === AI_ASK_ID) {
      const text = query.trim();
      setAsked(text);
      ask.mutate(text);
      return;
    }
    if (cmd.run && cmd.confirm) {
      setConfirm(cmd);
      setError(null);
      return;
    }
    void execute(cmd);
  }

  function onKeyDown(e: KeyboardEvent<HTMLInputElement>): void {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (results.length === 0) return;
      const step = e.key === 'ArrowDown' ? 1 : -1;
      setIndex((current + step + results.length) % results.length);
    } else if (e.key === 'Home' && results.length) {
      e.preventDefault();
      setIndex(0);
    } else if (e.key === 'End' && results.length) {
      e.preventDefault();
      setIndex(results.length - 1);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      pick(active);
    }
  }

  if (confirm?.confirm) {
    const c = confirm.confirm;
    return (
      <div className="hz-dialog-body app-palette-confirm" data-testid="palette-confirm">
        <h2 className="hz-dialog-head">{c.title}</h2>
        <p className="hz-dialog-text">{c.text}</p>
        {error ? <FormError title={error} /> : null}
        <div className="hz-dialog-foot">
          <Button onClick={() => setConfirm(null)} data-autofocus="">
            {t('cancel')}
          </Button>
          <Button variant="danger" disabled={busy} onClick={() => void execute(confirm)}>
            {busy ? t('running') : c.action}
          </Button>
        </div>
      </div>
    );
  }

  if (applying) return <ApplyDialog s={applying} onClose={() => setApplying(null)} />;

  if (asked !== null) {
    const a = ask.data;
    return (
      <div className="hz-dialog-body app-stack" data-testid="palette-ai">
        <h2 className="hz-dialog-head">{asked}</h2>
        {ask.isPending ? (
          <p className="app-empty" role="status">
            {t('thinking')}
          </p>
        ) : null}
        {ask.error ? <FormError title={aiErrorText(ask.error)} /> : null}
        {a ? <p className="app-text">{a.answer}</p> : null}
        {a?.suggestions.length ? (
          <div className="app-actions" aria-label={t('suggested')}>
            {a.suggestions.map((sug) => (
              <Button key={sug.id} size="sm" onClick={() => setApplying(sug)}>
                {sug.title} …
              </Button>
            ))}
          </div>
        ) : null}
        <div className="hz-dialog-foot">
          <Button
            onClick={() => {
              setAsked(null);
              ask.reset();
            }}
            data-autofocus=""
          >
            {t('back')}
          </Button>
        </div>
      </div>
    );
  }

  const optionId = (c: PaletteCommand): string => `${listId}-${c.id}`;

  return (
    <>
      <input
        className="hz-palette-input"
        type="text"
        role="combobox"
        aria-label={t('whereTo')}
        aria-expanded={true}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={active ? optionId(active) : undefined}
        placeholder={t('placeholder')}
        autoComplete="off"
        spellCheck={false}
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          setIndex(0);
        }}
        onKeyDown={onKeyDown}
        data-autofocus=""
      />
      {results.length ? (
        <ul className="hz-palette-list" role="listbox" id={listId} aria-label={t('targets')}>
          {results.map((c, i) => (
            <li
              key={c.id}
              id={optionId(c)}
              role="option"
              aria-selected={i === current}
              className="hz-palette-opt"
              onMouseMove={() => setIndex(i)}
              onClick={() => pick(c)}
            >
              {c.icon ? (
                <Icon name={c.icon} size={14} />
              ) : (
                <span className="hz-icon app-icon-gap" aria-hidden={true} />
              )}
              <span>{c.label}</span>
              <span className="hz-palette-group">{c.hint ?? ''}</span>
            </li>
          ))}
        </ul>
      ) : (
        <div className="hz-palette-empty" role="status" id={listId}>
          {t('noHit', { q: query.trim() })}
        </div>
      )}
      <div className="hz-palette-foot" aria-hidden={true}>
        <span>{t('keyPick')}</span>
        <span>{t('keyOpen')}</span>
        <span>{t('keyClose')}</span>
      </div>
    </>
  );
}
