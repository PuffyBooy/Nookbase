import type { ContainerSummary, Deploy, StackJob } from '@hz/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState, type ReactElement, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { Alert, Button, StatusDot, Tile } from '@hz/ui';
import { FormError } from '../../components/FormError.js';
import { SelectField } from '../../components/SelectField.js';
import { useContainers, useRepos, useServers } from '../../lib/data.js';
import { errorText } from '../../lib/errors.js';
import { formatWhen } from '../../lib/format.js';
import { fetchDeploy } from '../../lib/github.js';
import { deployRelease, fetchReleases, fetchRuns } from '../../lib/githubExt.js';
import {
  fetchRevisions,
  fetchTags,
  filterTags,
  jobStatus,
  previewImages,
  saveRevision,
  shortImage,
  startStackJob,
  tagOf,
  withTag,
} from '../../lib/stackRevisions.js';
import {
  availableText,
  checkUpdate,
  fetchUpdates,
  hasUpdate,
  osText,
  RUN_STATUS,
  updateNow,
} from '../../lib/updates.js';
import { useModules } from '../../lib/useModules.js';

/**
 * M39 Update-Assistent (docs/M39-KOMFORT-PLAN.md): a guided flow over the existing
 * routes of M24 (stack versions), M17 (agent/OS updates) and M25 (releases). Every
 * step says what happens before its button; nothing starts by itself. The health
 * gate and the automatic rollback are the ones of those routes.
 */

export interface StepDef {
  title: string;
  /** "Was passiert:" shown before the step's button. */
  what: string;
}

export const STACK_STEPS: readonly StepDef[] = [
  { title: 'Stack wählen', what: 'Nur Auswahl. Es ändert sich nichts.' },
  {
    title: 'Version wählen',
    what: 'Die Zentrale fragt die Registry nach den Tags der Images. Es ändert sich nichts.',
  },
  {
    title: 'Vorschau',
    what: 'Die Zentrale vergleicht die laufenden Images mit der Auswahl. Es ändert sich nichts.',
  },
  {
    title: 'Stand sichern',
    what: 'Der aktuelle Stand (Compose-Dateien und Image-Digests) wird als Version gespeichert. Auf diese Version kann zurückgerollt werden.',
  },
  {
    title: 'Ausrollen',
    what: 'Die Zentrale zieht die neuen Images, startet die geänderten Container neu und wartet bis zu 3 Minuten, bis alle gesund sind (Health-Gate). Klappt das nicht, rollt sie automatisch auf den gesicherten Stand zurück.',
  },
  {
    title: 'Ergebnis',
    what: 'Zeigt, ob die neue Version läuft. Zurückrollen auf den gesicherten Stand geht hier mit einem Klick.',
  },
];

export const SYSTEM_STEPS: readonly StepDef[] = [
  { title: 'Server wählen', what: 'Nur Auswahl. Es ändert sich nichts.' },
  {
    title: 'Prüfen',
    what: 'Die Zentrale fragt nach der neuesten Version des Agents. Es ändert sich nichts.',
  },
  {
    title: 'Einspielen',
    what: 'Der Agent lädt das neue Image und startet sich neu; OS-Pakete werden mit dem Paketmanager aktualisiert. Meldet sich der Agent nicht gesund zurück, startet automatisch wieder die alte Version.',
  },
  { title: 'Ergebnis', what: 'Zeigt den Lauf mit alter und neuer Version.' },
];

export const RELEASE_STEPS: readonly StepDef[] = [
  { title: 'Repo und Ziel wählen', what: 'Nur Auswahl. Es ändert sich nichts.' },
  {
    title: 'Bauen und testen',
    what: 'Zeigt die letzten CI-Läufe des Repos. Die Zentrale startet hier nichts.',
  },
  { title: 'Release wählen', what: 'Nur Auswahl aus den Releases auf GitHub.' },
  {
    title: 'Ausrollen',
    what: 'Die Zentrale holt das Release auf den Zielserver, baut und startet es (Step-up). Werden die Container nicht gesund (Health-Gate), geht das Ziel automatisch auf den vorigen Stand zurück.',
  },
  {
    title: 'Ergebnis',
    what: 'Zeigt den Deploy. Zurückrollen: ein älteres Release wählen und ausrollen.',
  },
];

type Track = 'stack' | 'system' | 'release';

/** Deploy states in German, with shape and text. */
export const DEPLOY_STATUS: Record<
  Deploy['status'],
  { status: 'ok' | 'crit' | 'off' | 'busy'; label: string }
> = {
  queued: { status: 'busy', label: 'wartet' },
  running: { status: 'busy', label: 'läuft' },
  ok: { status: 'ok', label: 'ausgerollt' },
  failed: { status: 'crit', label: 'fehlgeschlagen, vorheriger Stand läuft' },
  cancelled: { status: 'off', label: 'abgebrochen' },
};

export function UpdateAssistantPage(): ReactElement {
  const modules = useModules();
  const [params] = useSearchParams();
  const serverId = params.get('server') ?? undefined;
  const [track, setTrack] = useState<Track>('stack');
  const options = [
    { value: 'stack', label: 'Stack (Images eines Compose-Projekts)' },
    { value: 'system', label: 'Agent und Betriebssystem eines Servers' },
    ...(modules.github ? [{ value: 'release', label: 'Release eines GitHub-Repos' }] : []),
  ];
  return (
    <div className="app-stack">
      <div className="hz-grid app-grid">
        <Tile title="Update-Assistent" icon="refresh" span={4}>
          <SelectField
            label="Was aktualisieren?"
            value={track}
            options={options}
            onChange={(e) => setTrack(e.target.value as Track)}
          />
          <p className="app-text">
            Schritt für Schritt, jeder Schritt sagt vorher, was passiert. Nichts startet von selbst.
          </p>
        </Tile>
      </div>
      {track === 'stack' ? <StackTrack key="stack" serverId={serverId} /> : null}
      {track === 'system' ? <SystemTrack key="system" serverId={serverId} /> : null}
      {track === 'release' && modules.github ? <ReleaseTrack key="release" /> : null}
    </div>
  );
}

/** The step list: done, now, open, each with its "Was passiert" (tested in m39.test.tsx). */
export function StepList({
  steps,
  current,
  children,
}: {
  steps: readonly StepDef[];
  current: number;
  children: ReactNode;
}): ReactElement {
  return (
    <div className="hz-grid app-grid">
      <Tile title={`Schritt ${current + 1} von ${steps.length}`} span={4}>
        <ol className="app-stack app-wizard" aria-label="Schritte">
          {steps.map((s, i) => (
            <li
              key={s.title}
              className="hz-row"
              data-testid="wizard-step"
              data-state={i < current ? 'done' : i === current ? 'now' : 'open'}
              aria-current={i === current ? 'step' : undefined}
            >
              <StatusDot
                status={i < current ? 'ok' : i === current ? 'busy' : 'off'}
                label={i < current ? 'FERTIG' : i === current ? 'JETZT' : 'OFFEN'}
              />
              <div className="hz-row-main">
                <span className="hz-row-name">{s.title}</span>
                {i === current ? (
                  <p className="app-text" data-testid="wizard-what">
                    Was passiert: {s.what}
                  </p>
                ) : null}
              </div>
            </li>
          ))}
        </ol>
        <div className="app-stack" data-testid="wizard-panel">
          {children}
        </div>
      </Tile>
    </div>
  );
}

function Nav({
  back,
  next,
  nextLabel = 'Weiter',
  disabled,
  primary,
}: {
  back?: (() => void) | undefined;
  next?: (() => void) | undefined;
  nextLabel?: string;
  disabled?: boolean;
  primary?: boolean;
}): ReactElement {
  return (
    <div className="app-actions">
      {back ? <Button onClick={back}>Zurück</Button> : null}
      {next ? (
        <Button variant={primary ? 'primary' : 'secondary'} disabled={disabled} onClick={next}>
          {nextLabel}
        </Button>
      ) : null}
    </div>
  );
}

// ---- Stack (M24) ----------------------------------------------------------------------

interface StackChoice {
  key: string;
  serverId: string;
  serverName: string;
  project: string;
  services: { service: string; image: string }[];
}

/** Compose projects the Zentrale manages (only those have versions and the health gate). */
export function stacksOf(containers: readonly ContainerSummary[]): StackChoice[] {
  const map = new Map<string, StackChoice>();
  for (const c of containers) {
    if (!c.composeManaged || !c.composeProject || !c.composeService || c.game) continue;
    const key = `${c.serverId}/${c.composeProject}`;
    const s = map.get(key) ?? {
      key,
      serverId: c.serverId,
      serverName: c.serverName,
      project: c.composeProject,
      services: [],
    };
    if (!s.services.some((x) => x.service === c.composeService)) {
      s.services.push({ service: c.composeService, image: c.image });
    }
    map.set(key, s);
  }
  return [...map.values()].sort((a, b) => a.key.localeCompare(b.key));
}

function StackTrack({ serverId }: { serverId: string | undefined }): ReactElement {
  const containers = useContainers();
  const stacks = stacksOf(containers.data ?? []);
  const [step, setStep] = useState(0);
  const [key, setKey] = useState<string>('');
  const [images, setImages] = useState<Record<string, string>>({});
  const [revisionId, setRevisionId] = useState<string | null>(null);
  const chosenKey = key || stacks.find((s) => !serverId || s.serverId === serverId)?.key || '';
  const stack = stacks.find((s) => s.key === chosenKey);
  const changed = stack
    ? Object.fromEntries(
        Object.entries(images).filter(
          ([svc, ref]) => stack.services.find((x) => x.service === svc)?.image !== ref,
        ),
      )
    : {};

  const save = useMutation({
    mutationFn: () => (stack ? saveRevision(stack.serverId, stack.project) : Promise.reject()),
    onSuccess: (r) => {
      setRevisionId(r.id);
      setStep(4);
    },
  });
  const roll = useMutation({
    mutationFn: () =>
      stack
        ? startStackJob(stack.serverId, stack.project, { kind: 'images', images: changed })
        : Promise.reject(),
    onSuccess: () => setStep(5),
  });
  const back = useMutation({
    mutationFn: () =>
      stack && revisionId
        ? startStackJob(stack.serverId, stack.project, { kind: 'switch', revisionId })
        : Promise.reject(),
  });

  if (!containers.data) return <p className="app-empty">Lade …</p>;
  if (stacks.length === 0) {
    return (
      <Alert tone="info" title="Keine Stacks der Zentrale gefunden.">
        Der Assistent arbeitet mit Compose-Projekten unter /opt/homelab (aus Vorlagen oder Apps).
      </Alert>
    );
  }
  return (
    <StepList steps={STACK_STEPS} current={step}>
      {step === 0 ? (
        <>
          <SelectField
            label="Stack"
            value={chosenKey}
            options={stacks.map((s) => ({
              value: s.key,
              label: `${s.project} auf ${s.serverName}`,
            }))}
            onChange={(e) => {
              setKey(e.target.value);
              setImages({});
            }}
          />
          <Nav next={() => setStep(1)} disabled={!stack} />
        </>
      ) : null}
      {step === 1 && stack ? (
        <>
          {stack.services.map((s) => (
            <TagPicker
              key={s.service}
              serverId={stack.serverId}
              project={stack.project}
              service={s.service}
              current={s.image}
              value={images[s.service] ?? s.image}
              onChange={(ref) => setImages((m) => ({ ...m, [s.service]: ref }))}
            />
          ))}
          <Nav
            back={() => setStep(0)}
            next={() => setStep(2)}
            disabled={Object.keys(changed).length === 0}
          />
        </>
      ) : null}
      {step === 2 && stack ? (
        <StackPreview
          stack={stack}
          images={changed}
          onBack={() => setStep(1)}
          onNext={() => setStep(3)}
        />
      ) : null}
      {step === 3 ? (
        <>
          {save.error ? <FormError title={errorText(save.error)} /> : null}
          <Nav
            back={() => setStep(2)}
            next={() => save.mutate()}
            nextLabel={save.isPending ? 'Sichert …' : 'Stand sichern'}
            disabled={save.isPending}
          />
        </>
      ) : null}
      {step === 4 ? (
        <>
          {roll.error ? <FormError title={errorText(roll.error)} /> : null}
          <Nav
            next={() => roll.mutate()}
            nextLabel={roll.isPending ? 'Startet …' : 'Ausrollen'}
            disabled={roll.isPending}
            primary
          />
        </>
      ) : null}
      {step === 5 && stack ? (
        <>
          <StackResult serverId={stack.serverId} project={stack.project} />
          {back.error ? <FormError title={errorText(back.error)} /> : null}
          {back.data ? <JobLine job={back.data} /> : null}
          {revisionId && !back.data ? (
            <>
              <p className="app-text">
                Was passiert beim Zurückrollen: Die Zentrale stellt den gesicherten Stand wieder her
                und prüft ihn mit demselben Health-Gate.
              </p>
              <Nav
                next={() => back.mutate()}
                nextLabel="Auf gesicherten Stand zurückrollen"
                disabled={back.isPending}
              />
            </>
          ) : null}
        </>
      ) : null}
    </StepList>
  );
}

function TagPicker({
  serverId,
  project,
  service,
  current,
  value,
  onChange,
}: {
  serverId: string;
  project: string;
  service: string;
  current: string;
  value: string;
  onChange: (ref: string) => void;
}): ReactElement {
  const q = useQuery({
    queryKey: ['stack', serverId, project, 'tags', service],
    queryFn: ({ signal }) => fetchTags(serverId, project, service, signal),
    retry: false,
  });
  const now = tagOf(current) ?? 'latest';
  const tags = filterTags(q.data?.tags ?? [], '', 30).filter((t) => t !== now);
  return (
    <SelectField
      label={`${service} (jetzt ${shortImage(current)})`}
      value={value}
      options={[
        { value: current, label: `${now} (unverändert)` },
        ...tags.map((t) => ({ value: withTag(current, t), label: t })),
      ]}
      error={q.error ? errorText(q.error) : null}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}

function StackPreview({
  stack,
  images,
  onBack,
  onNext,
}: {
  stack: StackChoice;
  images: Record<string, string>;
  onBack: () => void;
  onNext: () => void;
}): ReactElement {
  const q = useQuery({
    queryKey: ['stack', stack.serverId, stack.project, 'preview', images],
    queryFn: () => previewImages(stack.serverId, stack.project, images),
    retry: false,
  });
  return (
    <>
      {q.error ? <FormError title={errorText(q.error)} /> : null}
      {q.data ? (
        <ul className="app-stack" aria-label="Änderungen">
          {q.data.changes.map((c) => (
            <li key={c.service} className="app-text">
              {c.service}: {shortImage(c.from)} → {shortImage(c.to)}
            </li>
          ))}
          {q.data.warnings.map((w) => (
            <li key={w}>
              <Alert tone="warn" title={w} />
            </li>
          ))}
        </ul>
      ) : null}
      <Nav back={onBack} next={onNext} disabled={!q.data} />
    </>
  );
}

function JobLine({ job }: { job: StackJob }): ReactElement {
  const s = jobStatus(job);
  return (
    <div className="hz-row" data-testid="wizard-result">
      <StatusDot status={s.status} label={s.label} />
      <span className="hz-row-name">{s.label}</span>
    </div>
  );
}

function StackResult({ serverId, project }: { serverId: string; project: string }): ReactElement {
  const q = useQuery({
    queryKey: ['stack', serverId, project, 'revisions', 'assistant'],
    queryFn: ({ signal }) => fetchRevisions(serverId, project, signal),
    refetchInterval: (query) => (query.state.data?.job?.status === 'running' ? 3000 : false),
  });
  if (q.error) return <FormError title={errorText(q.error)} />;
  if (!q.data?.job) return <p className="app-empty">Lade …</p>;
  return <JobLine job={q.data.job} />;
}

// ---- Agent / OS (M17) -------------------------------------------------------------------

function SystemTrack({ serverId }: { serverId: string | undefined }): ReactElement {
  const servers = useServers();
  const list = (servers.data ?? []).filter((s) => s.connected);
  const [step, setStep] = useState(0);
  const [id, setId] = useState('');
  const [target, setTarget] = useState<'agent' | 'os'>('agent');
  const [runId, setRunId] = useState<string | null>(null);
  const chosen = id || list.find((s) => s.id === serverId)?.id || list[0]?.id || '';
  const updates = useQuery({
    queryKey: ['updates', 'assistant'],
    queryFn: ({ signal }) => fetchUpdates(signal),
    refetchInterval: step === 3 ? 3000 : false,
  });
  const check = useMutation({ mutationFn: () => checkUpdate(chosen, 'agent') });
  const run = useMutation({
    mutationFn: () => updateNow(chosen, target),
    onSuccess: (r) => {
      setRunId(r.runId);
      setStep(3);
    },
  });
  const state = updates.data?.servers.find((s) => s.serverId === chosen);
  const r = runId ? updates.data?.runs.find((x) => x.id === runId) : undefined;

  if (!servers.data) return <p className="app-empty">Lade …</p>;
  if (list.length === 0) return <Alert tone="info" title="Kein Server ist gerade verbunden." />;
  return (
    <StepList steps={SYSTEM_STEPS} current={step}>
      {step === 0 ? (
        <>
          <SelectField
            label="Server"
            value={chosen}
            options={list.map((s) => ({ value: s.id, label: s.name }))}
            onChange={(e) => {
              setId(e.target.value);
              check.reset();
            }}
          />
          <SelectField
            label="Was"
            value={target}
            options={[
              { value: 'agent', label: 'Agent' },
              { value: 'os', label: 'OS-Pakete' },
            ]}
            onChange={(e) => {
              setTarget(e.target.value === 'os' ? 'os' : 'agent');
              check.reset();
            }}
          />
          <Nav next={() => setStep(1)} disabled={!chosen} />
        </>
      ) : null}
      {step === 1 ? (
        <>
          {target === 'agent' ? (
            <>
              {check.data ? (
                <p className="app-text" data-testid="wizard-check">
                  {hasUpdate(check.data) ? availableText(check.data) : 'Der Agent ist aktuell.'}
                </p>
              ) : null}
              {check.error ? <FormError title={errorText(check.error)} /> : null}
              <Nav
                back={() => setStep(0)}
                next={check.data ? () => setStep(2) : () => check.mutate()}
                nextLabel={check.data ? 'Weiter' : check.isPending ? 'Prüft …' : 'Jetzt prüfen'}
                disabled={check.isPending}
              />
            </>
          ) : (
            <>
              <p className="app-text">{osText(state?.os ?? null)}</p>
              <Nav back={() => setStep(0)} next={() => setStep(2)} />
            </>
          )}
        </>
      ) : null}
      {step === 2 ? (
        <>
          {run.error ? <FormError title={errorText(run.error)} /> : null}
          <Nav
            back={() => setStep(1)}
            next={() => run.mutate()}
            nextLabel={run.isPending ? 'Startet …' : 'Einspielen'}
            disabled={run.isPending}
            primary
          />
        </>
      ) : null}
      {step === 3 ? (
        r ? (
          <div className="hz-row" data-testid="wizard-result">
            <StatusDot status={RUN_STATUS[r.status].status} label={RUN_STATUS[r.status].label} />
            <span className="hz-row-name">
              {RUN_STATUS[r.status].label}
              {r.from || r.to ? ` (${r.from ?? '—'} → ${r.to ?? '—'})` : ''}
            </span>
          </div>
        ) : (
          <p className="app-empty">Lade …</p>
        )
      ) : null}
    </StepList>
  );
}

// ---- Release (M25) ----------------------------------------------------------------------

function ReleaseTrack(): ReactElement {
  const repos = useRepos();
  const targets = (repos.data ?? []).flatMap((r) =>
    r.targets.map((t) => ({
      repoId: r.id,
      repo: r.fullName,
      targetId: t.id,
      server: t.serverName,
    })),
  );
  const [step, setStep] = useState(0);
  const [targetId, setTargetId] = useState('');
  const [tag, setTag] = useState('');
  const [deploy, setDeploy] = useState<Deploy | null>(null);
  const chosen = targets.find((t) => t.targetId === (targetId || targets[0]?.targetId));
  const runs = useQuery({
    queryKey: ['github', 'runs', chosen?.repoId, 'assistant'],
    queryFn: ({ signal }) => (chosen ? fetchRuns(chosen.repoId, signal) : Promise.resolve([])),
    enabled: step === 1 && !!chosen,
  });
  const releases = useQuery({
    queryKey: ['github', 'releases', chosen?.repoId, 'assistant'],
    queryFn: ({ signal }) =>
      chosen ? fetchReleases(chosen.repoId, signal) : Promise.reject(new Error('no repo')),
    enabled: step >= 2 && !!chosen,
  });
  const live = useQuery({
    queryKey: ['github', 'deploy', deploy?.id, 'assistant'],
    queryFn: ({ signal }) => (deploy ? fetchDeploy(deploy.id, signal) : Promise.reject()),
    enabled: step === 4 && !!deploy,
    refetchInterval: (q) => {
      const s = q.state.data?.deploy.status;
      return s === 'queued' || s === 'running' || !s ? 3000 : false;
    },
  });
  const roll = useMutation({
    mutationFn: () => (chosen ? deployRelease(chosen.targetId, tag) : Promise.reject()),
    onSuccess: (d) => {
      setDeploy(d);
      setStep(4);
    },
  });
  const list = (releases.data?.releases ?? []).filter((r) => !r.draft);
  const chosenTag = tag || list[0]?.tag || '';

  if (!repos.data) return <p className="app-empty">Lade …</p>;
  if (targets.length === 0) {
    return <Alert tone="info" title="Kein Repo mit Deploy-Ziel. Ziele legst du unter GitHub an." />;
  }
  const d = live.data?.deploy ?? deploy;
  return (
    <StepList steps={RELEASE_STEPS} current={step}>
      {step === 0 ? (
        <>
          <SelectField
            label="Repo und Ziel"
            value={chosen?.targetId ?? ''}
            options={targets.map((t) => ({
              value: t.targetId,
              label: `${t.repo} auf ${t.server}`,
            }))}
            onChange={(e) => setTargetId(e.target.value)}
          />
          <Nav next={() => setStep(1)} disabled={!chosen} />
        </>
      ) : null}
      {step === 1 ? (
        <>
          {runs.error ? <FormError title={errorText(runs.error)} /> : null}
          {(runs.data ?? []).slice(0, 5).map((r) => (
            <div className="hz-row" key={r.id}>
              <StatusDot status={r.ci} />
              <div className="hz-row-main">
                <span className="hz-row-name">{r.name}</span>
                <span className="hz-row-sub">
                  {r.branch} · {formatWhen(new Date(r.createdAt))}
                </span>
              </div>
            </div>
          ))}
          <Nav back={() => setStep(0)} next={() => setStep(2)} />
        </>
      ) : null}
      {step === 2 ? (
        <>
          {releases.error ? <FormError title={errorText(releases.error)} /> : null}
          {list.length ? (
            <SelectField
              label="Release"
              value={chosenTag}
              options={list.map((r) => ({ value: r.tag, label: `${r.tag} ${r.name}`.trim() }))}
              onChange={(e) => setTag(e.target.value)}
            />
          ) : releases.data ? (
            <p className="app-text">Noch kein Release. Releases legst du unter GitHub an.</p>
          ) : null}
          <Nav
            back={() => setStep(1)}
            next={() => {
              setTag(chosenTag);
              setStep(3);
            }}
            disabled={!chosenTag}
          />
        </>
      ) : null}
      {step === 3 ? (
        <>
          <p className="app-text">
            {tag} auf {chosen?.server}
          </p>
          {roll.error ? <FormError title={errorText(roll.error)} /> : null}
          <Nav
            back={() => setStep(2)}
            next={() => roll.mutate()}
            nextLabel={roll.isPending ? 'Startet …' : 'Ausrollen'}
            disabled={roll.isPending || !tag}
            primary
          />
        </>
      ) : null}
      {step === 4 && d ? (
        <>
          <div className="hz-row" data-testid="wizard-result">
            <StatusDot
              status={DEPLOY_STATUS[d.status].status}
              label={DEPLOY_STATUS[d.status].label}
            />
            <span className="hz-row-name">{d.summary ?? DEPLOY_STATUS[d.status].label}</span>
          </div>
          {chosen ? (
            <Link className="app-more" to={`/github/${chosen.repoId}`}>
              Deploy-Verlauf ansehen
            </Link>
          ) : null}
        </>
      ) : null}
    </StepList>
  );
}
