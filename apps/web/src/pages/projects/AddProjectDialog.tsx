import {
  PROJECT_KINDS,
  type Project,
  type ProjectConfigInput,
  type ProjectDetectResponse,
  type ProjectKind,
  type ServerSummary,
} from '@hz/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactElement } from 'react';
import { useNavigate } from 'react-router';
import { Alert, Button, Toggle } from '@hz/ui';
import { shownError } from '../../components/ConfirmDialog.js';
import { CopyBlock } from '../../components/CopyBlock.js';
import { Dialog } from '../../components/Dialog.js';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import { SelectField } from '../../components/SelectField.js';
import { isApiError } from '../../lib/api.js';
import { errorText } from '../../lib/errors.js';
import {
  PROJECT_KIND_LABELS,
  createProject,
  detectProject,
  nameFromRepo,
  projectErrorText,
  projectsKey,
} from '../../lib/projects.js';

const text = (err: unknown): string => projectErrorText(err, errorText);
const detectText = (err: unknown): string =>
  isApiError(err, 'busy') ? 'Auf diesem Server wird gerade schon ein Repo gelesen.' : text(err);

interface Form {
  kind: ProjectKind;
  worker: boolean;
  port: string;
  healthPath: string;
  domain: string;
  public: boolean;
  autoDeploy: boolean;
}

function formFrom(d: ProjectDetectResponse): Form {
  const det = d.detection;
  return {
    kind: det?.kind ?? 'static',
    worker: det?.worker ?? false,
    port: det?.containerPort ? String(det.containerPort) : '',
    healthPath: '/',
    domain: '',
    public: false,
    autoDeploy: true,
  };
}

/** Form -> config, or a German problem. */
export function configFrom(f: Form): ProjectConfigInput | string {
  const port = f.worker ? null : Number(f.port);
  if (!f.worker && (!Number.isInteger(port) || (port ?? 0) < 1 || (port ?? 0) > 65535))
    return 'Port 1–65535 angeben';
  if (!/^\/[A-Za-z0-9._~/-]*$/.test(f.healthPath)) return 'Prüfpfad beginnt mit /';
  const domain = f.domain.trim().toLowerCase();
  if (domain !== '' && f.worker) return 'Hintergrunddienste haben keine Domain';
  return {
    kind: f.kind,
    worker: f.worker,
    containerPort: port,
    healthPath: f.healthPath,
    autoDeploy: f.autoDeploy,
    domain: domain === '' ? null : { name: domain, public: f.public },
  };
}

/**
 * "Projekt hinzufügen": 1. repo link, branch, server, name -> "Erkennen" (fixed rules
 * read the repo on the server), 2. the result stays editable, then "Anlegen und
 * deployen". Nothing runs before the second step.
 */
export function AddProjectDialog({
  servers,
  onClose,
}: {
  servers: readonly ServerSummary[];
  onClose: () => void;
}): ReactElement {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const online = servers.filter((s) => s.connected);
  const [repoUrl, setRepoUrl] = useState('');
  const [branch, setBranch] = useState('main');
  const [serverId, setServerId] = useState(online[0]?.id ?? '');
  const [name, setName] = useState('');
  const [form, setForm] = useState<Form | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  const detect = useMutation({
    mutationFn: () => detectProject({ name, serverId, repoUrl: repoUrl.trim(), branch }),
    onSuccess: (d) => setForm(d.detection ? formFrom(d) : null),
  });
  const create = useMutation({
    mutationFn: (config: ProjectConfigInput) =>
      createProject({ name, serverId, repoUrl: repoUrl.trim(), branch, config, deploy: true }),
    onSuccess: (p: Project) => {
      qc.setQueryData<Project[]>(projectsKey, (old) => [...(old ?? []), p]);
      void qc.invalidateQueries({ queryKey: projectsKey });
      onClose();
      void navigate(`/projects/${p.id}`);
    },
  });

  const onDetect = (e: FormEvent) => {
    e.preventDefault();
    setForm(null);
    detect.mutate();
  };
  const onCreate = (e: FormEvent) => {
    e.preventDefault();
    if (!form) return;
    const c = configFrom(form);
    if (typeof c === 'string') {
      setProblem(c);
      return;
    }
    setProblem(null);
    create.mutate(c);
  };
  const d = detect.data;
  const set = (patch: Partial<Form>) => setForm((f) => (f ? { ...f, ...patch } : f));

  return (
    <Dialog
      open
      onClose={onClose}
      title="Projekt hinzufügen"
      className="app-dialog-wide hz-dialog-sheet"
      dismissable={false}
    >
      <form className="hz-dialog-body hz-form" onSubmit={form ? onCreate : onDetect}>
        <p className="hz-dialog-text">
          Repo-Link einfügen. Die Zentrale liest das Repo auf dem Zielserver, erkennt die Art und
          baut mit festen Vorlagen. Standard: nur im Tailnet erreichbar.
        </p>
        <div className="app-fields">
          <Field
            label="Repo-Link"
            mono
            placeholder="https://github.com/name/repo"
            value={repoUrl}
            required
            disabled={form !== null}
            onChange={(e) => {
              setRepoUrl(e.target.value);
              if (name === '' || name === nameFromRepo(repoUrl))
                setName(nameFromRepo(e.target.value));
            }}
            hint="Öffentlich per https (jeder Git-Server) oder git@github.com:… mit Deploy-Key"
          />
          <Field
            label="Branch"
            mono
            value={branch}
            required
            disabled={form !== null}
            onChange={(e) => setBranch(e.target.value)}
          />
          <SelectField
            label="Zielserver"
            value={serverId}
            disabled={form !== null}
            onChange={(e) => setServerId(e.target.value)}
            options={servers.map((s) => ({
              value: s.id,
              label: s.connected ? s.name : `${s.name} (offline)`,
              disabled: !s.connected,
            }))}
          />
          <Field
            label="Projektname"
            mono
            value={name}
            required
            disabled={form !== null}
            onChange={(e) => setName(e.target.value)}
            hint="a–z, 0–9 und -, wird Ordner, Container und Subdomain"
          />
        </div>
        {d && d.problems.length > 0 ? (
          <Alert tone={d.detection ? 'warn' : 'crit'} title="Das passt noch nicht">
            {d.problems.map((p) => (
              <p key={p} className="app-alert-line">
                {p}
              </p>
            ))}
          </Alert>
        ) : null}
        {d?.deployKey ? (
          <div className="app-stack">
            <p className="app-text">
              Diesen Deploy-Key im Repo unter Settings → Deploy keys eintragen (nur lesen), dann
              erneut erkennen:
            </p>
            <CopyBlock text={d.deployKey} label="Deploy-Key" />
          </div>
        ) : null}
        {form && d?.detection ? (
          <>
            <Alert tone="info" title={`Erkannt: ${PROJECT_KIND_LABELS[d.detection.kind]}`}>
              {[...d.detection.reasons, ...d.detection.warnings].map((r) => (
                <p key={r} className="app-alert-line">
                  {r}
                </p>
              ))}
            </Alert>
            <div className="app-fields">
              <SelectField
                label="Art"
                value={form.kind}
                onChange={(e) => set({ kind: e.target.value as ProjectKind })}
                options={PROJECT_KINDS.map((k) => ({ value: k, label: PROJECT_KIND_LABELS[k] }))}
              />
              <Field
                label="Port im Container"
                inputMode="numeric"
                mono
                value={form.port}
                disabled={form.worker}
                onChange={(e) => set({ port: e.target.value })}
              />
              <Field
                label="Prüfpfad"
                mono
                value={form.healthPath}
                disabled={form.worker}
                onChange={(e) => set({ healthPath: e.target.value })}
                hint="Neue Revision geht erst live, wenn hier 2xx/3xx kommt"
              />
              <Field
                label="Domain (optional)"
                mono
                placeholder="app.example.com"
                value={form.domain}
                disabled={form.worker}
                onChange={(e) => set({ domain: e.target.value })}
                hint="Braucht das Modul Domains mit einem DNS-Anbieter dieser Zone"
              />
            </div>
            <Toggle
              label="Hintergrunddienst (Bot, ohne Port und Domain)"
              checked={form.worker}
              onChange={(v) => set({ worker: v, ...(v ? { domain: '' } : {}) })}
            />
            <Toggle
              label="Neue Commits automatisch deployen"
              checked={form.autoDeploy}
              onChange={(v) => set({ autoDeploy: v })}
            />
            <Toggle
              label="Öffentlich im Internet"
              hint="Standard aus: nur im Tailnet. Einschalten verlangt den Code."
              checked={form.public}
              disabled={form.worker || form.domain.trim() === ''}
              onChange={(v) => set({ public: v })}
            />
          </>
        ) : null}
        {problem ? <FormError title={problem} /> : null}
        {shownError(detect.error, detectText) ? (
          <FormError title={shownError(detect.error, detectText) ?? ''} />
        ) : null}
        {shownError(create.error, text) ? (
          <FormError title={shownError(create.error, text) ?? ''} />
        ) : null}
        <div className="hz-dialog-foot">
          <Button type="button" onClick={onClose}>
            Abbrechen
          </Button>
          {form ? (
            <>
              <Button type="button" onClick={() => setForm(null)}>
                Zurück
              </Button>
              <Button type="submit" variant="primary" disabled={create.isPending}>
                {create.isPending ? 'Legt an …' : 'Anlegen und deployen'}
              </Button>
            </>
          ) : (
            <Button
              type="submit"
              variant="primary"
              disabled={detect.isPending || !repoUrl.trim() || !serverId || !name}
            >
              {detect.isPending ? 'Liest Repo …' : 'Erkennen'}
            </Button>
          )}
        </div>
      </form>
    </Dialog>
  );
}
