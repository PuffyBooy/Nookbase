import type {
  StackDiffLine,
  StackImages,
  StackPreviewResponse,
  StackRevision,
  StackTemplateDraftResponse,
} from '@hz/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState, type ReactElement } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import { Alert, Badge, Button, StatusDot, Tile } from '@hz/ui';
import { ConfirmDialog } from '../../components/ConfirmDialog.js';
import { Dialog } from '../../components/Dialog.js';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import { SelectField } from '../../components/SelectField.js';
import { useServers } from '../../lib/data.js';
import { dockerErrorText } from '../../lib/docker.js';
import { formatDateTime, plural } from '../../lib/format.js';
import { useModules } from '../../lib/useModules.js';
import {
  ADVICE_VERDICT,
  REVISION_REASON,
  diffPrefix,
  fetchRevisions,
  fetchTags,
  fetchTemplateDraft,
  fetchUpdateAdvice,
  filterTags,
  isPinned,
  jobStatus,
  previewImages,
  previewRevision,
  revisionStatus,
  saveRevision,
  saveTemplate,
  shortImage,
  stackPinnedKey,
  stackRevisionsKey,
  stackTagsKey,
  startStackJob,
  tagOf,
  withTag,
} from '../../lib/stackRevisions.js';
import { ContainersNav } from './ContainersNav.js';

type Tab = 'versions' | 'images';
const TABS: readonly { id: Tab; label: string }[] = [
  { id: 'versions', label: 'Versionen' },
  { id: 'images', label: 'Images' },
];

/**
 * /containers/stacks/:serverId/:project (SPEC 6.1c, M24): versions of a compose
 * stack, switching with health gate and automatic rollback, image tags with a
 * preview, pinning to digests and "Als Vorlage speichern".
 */
export function StackPage(): ReactElement | null {
  const { serverId = '', project = '' } = useParams();
  const [params, setParams] = useSearchParams();
  const tab: Tab = params.get('tab') === 'images' ? 'images' : 'versions';
  const servers = useServers();
  const server = servers.data?.find((s) => s.id === serverId);
  const q = useQuery({
    queryKey: stackRevisionsKey(serverId, project),
    queryFn: ({ signal }) => fetchRevisions(serverId, project, signal),
    retry: false,
    // While a switch runs (up, health gate up to 3 min) the state is polled.
    refetchInterval: (query) => (query.state.data?.job?.status === 'running' ? 2000 : false),
  });
  const [template, setTemplate] = useState(false);
  const qc = useQueryClient();
  const finished = q.data?.job?.finishedAt ?? null;
  // A finished job may pin or unpin: the badge in the container list follows.
  useEffect(() => {
    if (finished !== null) void qc.invalidateQueries({ queryKey: stackPinnedKey });
  }, [finished, qc]);
  if (!servers.data) return null;
  const offline = !server?.connected;
  const job = q.data?.job ?? null;
  const running = job?.status === 'running';
  const js = job ? jobStatus(job) : null;

  return (
    <div className="hz-grid app-grid">
      <div className="hz-span-4">
        <ContainersNav />
      </div>
      <Tile
        span={4}
        title={`Stack ${project}`}
        icon="container"
        count={server?.name ?? ''}
        actions={
          <Button
            size="sm"
            variant="ghost"
            disabled={offline && !q.data?.revisions.length}
            onClick={() => setTemplate(true)}
          >
            Als Vorlage speichern
          </Button>
        }
      >
        <nav className="app-settings-nav" aria-label={`Bereiche des Stacks ${project}`}>
          {TABS.map((t) => (
            <Link
              key={t.id}
              to={`?tab=${t.id}`}
              className="app-settings-link"
              aria-current={tab === t.id ? 'page' : undefined}
              onClick={(e) => {
                e.preventDefault();
                setParams({ tab: t.id });
              }}
            >
              {t.label}
            </Link>
          ))}
        </nav>
        {offline ? (
          <Alert tone="warn" title={`${server?.name ?? 'Server'}: Agent offline.`}>
            Versionen bleiben sichtbar, Wechseln geht erst wieder, wenn sich der Server meldet.
          </Alert>
        ) : null}
        {js ? (
          <p className="app-stack-job" aria-live="polite" data-testid="stack-job">
            <StatusDot status={js.status} label={js.label} />
          </p>
        ) : null}
        {q.error ? <FormError title={dockerErrorText(q.error)} /> : null}
      </Tile>
      {q.data && tab === 'versions' ? (
        <VersionsTile
          serverId={serverId}
          project={project}
          revisions={q.data.revisions}
          disabled={offline || running}
        />
      ) : null}
      {q.data && tab === 'images' ? (
        <ImagesTile
          serverId={serverId}
          project={project}
          latest={q.data.revisions[0] ?? null}
          disabled={offline || running}
        />
      ) : null}
      {template ? (
        <TemplateDialog serverId={serverId} project={project} onClose={() => setTemplate(false)} />
      ) : null}
    </div>
  );
}

interface StackProps {
  serverId: string;
  project: string;
  disabled: boolean;
}

/** Image lines before and after; + and - mark the change (not colour alone). */
export function DiffView({ lines }: { lines: readonly StackDiffLine[] }): ReactElement {
  return (
    <pre className="hz-mono app-diff" aria-label="Änderung der Images">
      {lines.map((l, i) => (
        <span key={i} className={`app-diff-line app-diff-${l.op}`}>
          {diffPrefix(l.op)} {l.text}
          {'\n'}
        </span>
      ))}
    </pre>
  );
}

function PreviewBody({ p }: { p: StackPreviewResponse }): ReactElement {
  return (
    <>
      <DiffView lines={p.diff} />
      {p.warnings.map((w) => (
        <Alert key={w} tone="warn" title={w} />
      ))}
      <p>
        {p.changes.length
          ? `${plural(p.changes.length, 'Dienst', 'Dienste')} bekommen ein anderes Image.`
          : 'Keine Änderung an den Images.'}{' '}
        Danach wartet die Zentrale bis zu 3 Min auf gesunde Container und holt sonst die letzte gute
        Version zurück. Volumes bleiben.
      </p>
    </>
  );
}

function useJob(serverId: string, project: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (what: Parameters<typeof startStackJob>[2]) =>
      startStackJob(serverId, project, what),
    onSuccess: () => qc.invalidateQueries({ queryKey: stackRevisionsKey(serverId, project) }),
  });
}

function VersionsTile({
  serverId,
  project,
  revisions,
  disabled,
}: StackProps & { revisions: readonly StackRevision[] }): ReactElement {
  const qc = useQueryClient();
  const save = useMutation({
    mutationFn: () => saveRevision(serverId, project),
    onSuccess: () => qc.invalidateQueries({ queryKey: stackRevisionsKey(serverId, project) }),
  });
  const [ask, setAsk] = useState<StackRevision | null>(null);
  const pv = useMutation({ mutationFn: (id: string) => previewRevision(serverId, project, id) });
  const job = useJob(serverId, project);

  function open(r: StackRevision): void {
    setAsk(r);
    job.reset();
    pv.mutate(r.id);
  }

  return (
    <Tile
      span={4}
      flush
      title="Versionen"
      icon="refresh"
      count={revisions.length}
      actions={
        <Button
          size="sm"
          variant="ghost"
          disabled={disabled || save.isPending}
          onClick={() => save.mutate()}
        >
          Version speichern
        </Button>
      }
    >
      {save.error ? (
        <div className="app-pad">
          <FormError title={dockerErrorText(save.error)} />
        </div>
      ) : null}
      {revisions.length === 0 ? (
        <p className="app-empty app-pad">
          Noch keine Version. Jede Aktualisierung und jeder Wechsel durch die Zentrale speichert
          eine.
        </p>
      ) : (
        <ul className="app-rows" aria-label={`Versionen von ${project}`}>
          {revisions.map((r, i) => {
            const st = revisionStatus(r);
            return (
              <li key={r.id} className="hz-row" data-testid="stack-revision">
                <div className="hz-row-main">
                  <span className="hz-row-name">
                    <StatusDot status={st.status} label={st.label} />
                    {formatDateTime(new Date(r.createdAt))}
                    <Badge>{REVISION_REASON[r.reason]}</Badge>
                    {i === 0 ? <Badge tone="info">aktuell</Badge> : null}
                  </span>
                  <span className="hz-row-sub hz-mono app-break">
                    {r.services.map((s) => `${s.service}: ${shortImage(s.image)}`).join(' · ')}
                  </span>
                </div>
                <div className="hz-row-actions">
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={disabled || i === 0}
                    aria-label={`Zu dieser Version wechseln: ${formatDateTime(new Date(r.createdAt))}`}
                    onClick={() => open(r)}
                  >
                    Zu dieser Version wechseln
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {ask ? (
        <ConfirmDialog
          title={`Stack ${project}: Version vom ${formatDateTime(new Date(ask.createdAt))}?`}
          action="Wechseln"
          busy={pv.isPending || job.isPending}
          error={pv.error ?? job.error}
          errorTextOf={dockerErrorText}
          onClose={() => setAsk(null)}
          onConfirm={() =>
            job.mutate({ kind: 'switch', revisionId: ask.id }, { onSuccess: () => setAsk(null) })
          }
        >
          {pv.data ? <PreviewBody p={pv.data} /> : <StatusDot status="busy" label="Vorschau …" />}
        </ConfirmDialog>
      ) : null}
    </Tile>
  );
}

function ImagesTile({
  serverId,
  project,
  latest,
  disabled,
}: StackProps & { latest: StackRevision | null }): ReactElement {
  const job = useJob(serverId, project);
  const [pick, setPick] = useState<string | null>(null);
  const [pin, setPin] = useState<'pin' | 'unpin' | null>(null);
  const services = latest?.services ?? [];
  const pinned = services.some((s) => isPinned(latest?.override?.[s.service] ?? s.image));
  return (
    <Tile
      span={4}
      flush
      title="Images"
      icon="cloud"
      count={services.length}
      actions={
        <>
          {pinned ? (
            <Button size="sm" variant="ghost" disabled={disabled} onClick={() => setPin('unpin')}>
              Festnageln lösen
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="ghost"
            disabled={disabled || !services.some((s) => s.digest)}
            onClick={() => setPin('pin')}
          >
            Auf Digest festnageln
          </Button>
        </>
      }
    >
      {!latest ? (
        <p className="app-empty app-pad">
          Noch keine Version gespeichert: unter „Versionen“ zuerst „Version speichern“.
        </p>
      ) : (
        <ul className="app-rows" aria-label={`Images von ${project}`}>
          {services.map((s) => (
            <li key={s.service} className="hz-row" data-testid="stack-service">
              <div className="hz-row-main">
                <span className="hz-row-name">
                  {s.service}
                  {isPinned(latest.override?.[s.service] ?? s.image) ? (
                    <Badge icon="lock">festgenagelt</Badge>
                  ) : null}
                </span>
                <span className="hz-row-sub hz-mono app-break">
                  {shortImage(s.image)}
                  {s.digest ? ` · ${s.digest.slice(7, 19)}` : ' · lokal gebaut'}
                </span>
              </div>
              <div className="hz-row-actions">
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={disabled}
                  aria-label={`Tag wechseln: ${s.service}`}
                  onClick={() => {
                    job.reset();
                    setPick(s.service);
                  }}
                >
                  Tag wechseln
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {pick && latest ? (
        <TagPicker
          serverId={serverId}
          project={project}
          service={pick}
          image={latest.services.find((s) => s.service === pick)?.image ?? ''}
          job={job}
          onClose={() => setPick(null)}
        />
      ) : null}
      {pin ? (
        <ConfirmDialog
          title={
            pin === 'pin' ? `Stack ${project} festnageln?` : `Stack ${project}: Festnageln lösen?`
          }
          action={pin === 'pin' ? 'Festnageln' : 'Lösen'}
          busy={job.isPending}
          error={job.error}
          errorTextOf={dockerErrorText}
          onClose={() => setPin(null)}
          onConfirm={() => job.mutate({ kind: pin }, { onSuccess: () => setPin(null) })}
        >
          {pin === 'pin'
            ? 'Jeder Dienst läuft danach genau auf dem Image (Digest), das er jetzt hat. Aktualisieren holt dann nichts Neues mehr, bis du das Festnageln löst.'
            : 'Die Dienste nehmen wieder die Images aus der Compose-Datei des Stacks.'}{' '}
          Health-Gate und Rollback gelten wie bei jedem Wechsel.
        </ConfirmDialog>
      ) : null}
    </Tile>
  );
}

function TagPicker({
  serverId,
  project,
  service,
  image,
  job,
  onClose,
}: {
  serverId: string;
  project: string;
  service: string;
  image: string;
  job: ReturnType<typeof useJob>;
  onClose: () => void;
}): ReactElement {
  const [filter, setFilter] = useState('');
  const current = tagOf(image) ?? 'latest';
  const [tag, setTag] = useState(current);
  const tags = useQuery({
    queryKey: stackTagsKey(serverId, project, service),
    queryFn: ({ signal }) => fetchTags(serverId, project, service, signal),
    retry: false,
  });
  const next = withTag(image, tag);
  const images: StackImages = { [service]: next };
  const pv = useMutation({ mutationFn: () => previewImages(serverId, project, images) });
  const aiOn = useModules().ai;
  const advice = useMutation({
    mutationFn: () => fetchUpdateAdvice(serverId, project, service, tag),
  });
  const shown = tags.data ? filterTags(tags.data.tags, filter) : [];
  const options = (shown.includes(tag) ? shown : [tag, ...shown]).map((t) => ({
    value: t,
    label: t === current ? `${t} (jetzt)` : t,
  }));
  return (
    <Dialog open onClose={onClose} title={`${service}: Tag wechseln`} className="app-dialog-wide">
      <div className="hz-dialog-body">
        <p className="hz-mono app-break">{shortImage(image)}</p>
        {tags.isLoading ? <StatusDot status="busy" label="Lade Tags aus der Registry …" /> : null}
        {tags.error ? <FormError title={dockerErrorText(tags.error)} /> : null}
        {tags.data ? (
          <>
            <Field
              label="Tags filtern"
              value={filter}
              mono
              onChange={(e) => setFilter(e.target.value)}
              hint={
                tags.data.truncated
                  ? 'Sehr viele Tags: nur die neuesten sind in der Liste.'
                  : `${tags.data.tags.length} Tags von ${tags.data.registry}`
              }
            />
            <SelectField
              label="Neuer Tag"
              value={tag}
              options={options}
              onChange={(e) => {
                setTag(e.target.value);
                pv.reset();
                advice.reset();
              }}
            />
          </>
        ) : null}
        {aiOn && tag !== current ? (
          <div className="app-stack">
            {advice.data ? (
              <Alert
                tone={
                  advice.data.verdict === 'yes'
                    ? 'ok'
                    : advice.data.verdict === 'no'
                      ? 'warn'
                      : 'info'
                }
                title={`${ADVICE_VERDICT[advice.data.verdict]} (KI, aus den Release-Notizen)`}
              >
                <p className="app-text">{advice.data.summary}</p>
                {advice.data.sources.map((u) => (
                  <p key={u} className="app-steps app-break">
                    <a href={u} target="_blank" rel="noreferrer noopener">
                      {u}
                    </a>
                  </p>
                ))}
              </Alert>
            ) : (
              <div>
                <Button size="sm" disabled={advice.isPending} onClick={() => advice.mutate()}>
                  {advice.isPending ? 'Fragt die KI …' : 'Lohnt sich das Update?'}
                </Button>
              </div>
            )}
            {advice.error ? <FormError title={dockerErrorText(advice.error)} /> : null}
          </div>
        ) : null}
        {pv.data ? <PreviewBody p={pv.data} /> : null}
        {(pv.error ?? job.error) ? (
          <FormError title={dockerErrorText(pv.error ?? job.error)} />
        ) : null}
        <div className="hz-dialog-foot">
          <Button variant="ghost" onClick={onClose}>
            Abbrechen
          </Button>
          {pv.data ? (
            <Button
              variant="primary"
              disabled={job.isPending || pv.data.changes.length === 0}
              onClick={() => job.mutate({ kind: 'images', images }, { onSuccess: onClose })}
            >
              Wechseln
            </Button>
          ) : (
            <Button
              variant="secondary"
              disabled={pv.isPending || tag === current}
              onClick={() => pv.mutate()}
            >
              Vorschau
            </Button>
          )}
        </div>
      </div>
    </Dialog>
  );
}

function TemplateDialog({
  serverId,
  project,
  onClose,
}: {
  serverId: string;
  project: string;
  onClose: () => void;
}): ReactElement {
  const draft = useQuery({
    queryKey: ['stacks', serverId, project, 'template-draft'],
    queryFn: () => fetchTemplateDraft(serverId, project),
    retry: false,
    gcTime: 0,
  });
  const save = useMutation({ mutationFn: (d: StackTemplateDraftResponse) => saveTemplate(d) });
  const d = draft.data;
  return (
    <Dialog
      open
      onClose={onClose}
      title={`Stack ${project} als Vorlage speichern`}
      className="app-dialog-wide"
    >
      <div className="hz-dialog-body">
        {draft.isLoading ? <StatusDot status="busy" label="Prüfe den Stack …" /> : null}
        {draft.error ? <FormError title={dockerErrorText(draft.error)} /> : null}
        {d ? (
          <>
            <p>
              Vorlage „{d.meta.name}“ mit {plural(d.meta.params.length, 'Parameter', 'Parametern')}.
              Passwörter werden Parameter und beim Installieren neu erzeugt. Die Vorlage geht durch
              dieselbe Sicherheitsprüfung wie im App-Store.
            </p>
            {d.problems.length ? (
              <Alert tone="warn" title="So nicht als Vorlage möglich">
                <ul>
                  {d.problems.map((p) => (
                    <li key={p}>{p}</li>
                  ))}
                </ul>
              </Alert>
            ) : null}
            <pre className="hz-mono app-diff" aria-label="compose.yml der Vorlage">
              {d.compose}
            </pre>
          </>
        ) : null}
        {save.isSuccess ? (
          <Alert tone="ok" title={`Vorlage ${save.data} gespeichert`}>
            <Link to="/apps">Zum App-Store</Link>
          </Alert>
        ) : null}
        {save.error ? <FormError title={dockerErrorText(save.error)} /> : null}
        <div className="hz-dialog-foot">
          <Button variant="ghost" onClick={onClose}>
            Schließen
          </Button>
          <Button
            variant="primary"
            disabled={!d || d.problems.length > 0 || save.isPending || save.isSuccess}
            onClick={() => d && save.mutate(d)}
          >
            Vorlage speichern
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
