import type { GameSummary, ModpackPreview } from '@hz/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactElement } from 'react';
import { Alert, Button, Tile } from '@hz/ui';
import { ConfirmDialog } from '../../components/ConfirmDialog.js';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import { errorText } from '../../lib/errors.js';
import { formatBytes } from '../../lib/format.js';
import {
  PACK_STATE_TEXT,
  curseforgeKey,
  fetchCurseforge,
  fetchPackJob,
  installPack,
  linkPack,
  packJobKey,
  packLine,
  saveCurseforgeKey,
  uploadPack,
} from '../../lib/gamePlus.js';

const SOURCE_TEXT = { modrinth: 'Modrinth', curseforge: 'CurseForge' } as const;

/** "40 Mods · 3 neu, 1 entfernt, 2 aktualisiert". */
export function previewSummary(p: ModpackPreview): string {
  const parts = [`${p.mods.length} Mods`];
  const d = [
    p.diff.added.length ? `${p.diff.added.length} neu` : null,
    p.diff.removed.length ? `${p.diff.removed.length} entfernt` : null,
    p.diff.updated.length ? `${p.diff.updated.length} aktualisiert` : null,
  ].filter(Boolean);
  if (d.length) parts.push(d.join(', '));
  parts.push(formatBytes(p.totalBytes));
  return parts.join(' · ');
}

/** "12 Konfigurationsdateien werden übernommen, 3 andere Dateien nicht." */
export function overridesText(o: ModpackPreview['overrides']): string {
  const rest = o.files - o.configFiles;
  const head =
    o.configFiles === 1
      ? '1 Konfigurationsdatei wird übernommen'
      : `${o.configFiles} Konfigurationsdateien werden übernommen`;
  if (rest <= 0) return `${head}.`;
  return `${head}, ${rest === 1 ? '1 andere Datei' : `${rest} andere Dateien`} nicht (nur config/ und defaultconfigs/).`;
}

/**
 * M27 modpack import: upload a .mrpack or CurseForge zip, or paste a code/link.
 * The core checks the archive and only downloads from the official hosts.
 * Install: backup, swap mods, start; if the start fails, everything goes back.
 */
export function PackImportTile({ game }: { game: GameSummary }): ReactElement {
  const qc = useQueryClient();
  const [file, setFile] = useState<File | null>(null);
  const [link, setLink] = useState('');
  const [confirming, setConfirming] = useState(false);
  const job = useQuery({
    queryKey: packJobKey(game.id),
    queryFn: ({ signal }) => fetchPackJob(game.id, signal),
    refetchInterval: (q) => (q.state.data?.state === 'running' ? 2_000 : false),
  });
  const upload = useMutation({ mutationFn: (f: File) => uploadPack(game.id, f) });
  const byLink = useMutation({ mutationFn: (ref: string) => linkPack(game.id, ref) });
  const preview = byLink.data ?? upload.data;
  // The newest request wins; clear the other one when starting.
  const install = useMutation({
    mutationFn: (p: ModpackPreview) => installPack(game.id, p.planId),
    onSuccess: (j) => {
      qc.setQueryData(packJobKey(game.id), j);
      setConfirming(false);
      upload.reset();
      byLink.reset();
    },
  });
  const running = job.data?.state === 'running';

  function submitLink(e: FormEvent): void {
    e.preventDefault();
    if (!link.trim()) return;
    upload.reset();
    byLink.mutate(link.trim());
  }

  return (
    <Tile title="Modpack importieren" icon="gamepad" span={4}>
      <div className="app-stack" data-testid="pack-import">
        <p className="app-text">
          Eine .mrpack-Datei (Modrinth) oder ein CurseForge-ZIP hochladen oder Code/Link einfügen.
          Mods kommen nur von cdn.modrinth.com und den CurseForge-Servern, jede Datei wird per
          Prüfsumme geprüft.
        </p>
        {job.data && job.data.state !== 'idle' ? (
          <Alert
            tone={
              job.data.state === 'ok'
                ? 'ok'
                : job.data.state === 'running'
                  ? 'info'
                  : job.data.state === 'rolled_back'
                    ? 'warn'
                    : 'crit'
            }
            title={`${PACK_STATE_TEXT[job.data.state]}${job.data.pack ? `: ${job.data.pack.name} ${job.data.pack.version}` : ''}`}
          >
            {job.data.step}
          </Alert>
        ) : null}
        <div className="app-form-row">
          <label className="hz-field">
            <span className="hz-field-label">Datei</span>
            <input
              className="hz-input"
              type="file"
              accept=".mrpack,.zip,application/zip"
              onChange={(e) => setFile(e.target.files?.[0] ?? null)}
            />
          </label>
          <div className="app-actions app-actions-end">
            <Button
              disabled={!file || upload.isPending || running}
              onClick={() => {
                if (!file) return;
                byLink.reset();
                upload.mutate(file);
              }}
            >
              {upload.isPending ? 'Wird geprüft …' : 'Hochladen und prüfen'}
            </Button>
          </div>
        </div>
        <form className="app-form-row" onSubmit={submitLink} noValidate>
          <Field
            label="Code oder Link"
            mono
            value={link}
            maxLength={300}
            placeholder="https://modrinth.com/modpack/…"
            hint="Modrinth-Link oder -Code, CurseForge-Link (braucht den API-Key unten)"
            onChange={(e) => setLink(e.target.value)}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
          />
          <div className="app-actions app-actions-end">
            <Button type="submit" disabled={!link.trim() || byLink.isPending || running}>
              {byLink.isPending ? 'Wird geprüft …' : 'Prüfen'}
            </Button>
          </div>
        </form>
        {upload.error ? <FormError title={errorText(upload.error)} /> : null}
        {byLink.error ? <FormError title={errorText(byLink.error)} /> : null}

        {preview ? (
          <div className="app-stack" data-testid="pack-preview">
            <p className="app-text">
              <strong>{`${preview.name} ${preview.version}`}</strong>
              {` · ${SOURCE_TEXT[preview.source]} · ${packLine(preview)}`}
            </p>
            <p className="app-text" data-testid="pack-summary">
              {previewSummary(preview)} · {preview.ramText}
            </p>
            {preview.overrides.files ? (
              <p className="app-text" data-testid="pack-overrides">
                {overridesText(preview.overrides)}
              </p>
            ) : null}
            {preview.skipped.length ? (
              <ul className="app-suggestion-evidence" aria-label="Übersprungen">
                {preview.skipped.map((x) => (
                  <li key={`${x.name}-${x.reason}`}>
                    {x.name}: {x.reason}
                  </li>
                ))}
              </ul>
            ) : null}
            <div className="app-actions">
              <Button
                variant="primary"
                disabled={running || preview.mods.length === 0}
                onClick={() => setConfirming(true)}
              >
                Installieren …
              </Button>
            </div>
          </div>
        ) : null}
        <CurseforgeKey />
      </div>
      {confirming && preview ? (
        <ConfirmDialog
          title={`${preview.name} installieren?`}
          action="Installieren"
          busy={install.isPending}
          error={install.error}
          onConfirm={() => install.mutate(preview)}
          onClose={() => setConfirming(false)}
        >
          {game.name} wird gesichert und gestoppt, die Mods werden getauscht und der Server startet.
          Startet er nicht, wird das Backup zurückgespielt.
        </ConfirmDialog>
      ) : null}
    </Tile>
  );
}

function CurseforgeKey(): ReactElement {
  const qc = useQueryClient();
  const [key, setKey] = useState('');
  const cf = useQuery({
    queryKey: curseforgeKey,
    queryFn: ({ signal }) => fetchCurseforge(signal),
  });
  const save = useMutation({
    mutationFn: (k: string | null) => saveCurseforgeKey(k),
    onSuccess: (r) => {
      qc.setQueryData(curseforgeKey, r);
      setKey('');
    },
  });
  return (
    <form
      className="app-form-row"
      onSubmit={(e) => {
        e.preventDefault();
        if (key.trim()) save.mutate(key.trim());
      }}
      noValidate
    >
      <Field
        label="CurseForge-API-Key"
        type="password"
        mono
        value={key}
        maxLength={100}
        hint={
          cf.data?.keySet
            ? 'Gespeichert (verschlüsselt). Neu eingeben ersetzt ihn.'
            : 'Nur für CurseForge-Packs nötig. Wird nur an api.curseforge.com geschickt.'
        }
        error={save.error ? errorText(save.error) : null}
        onChange={(e) => setKey(e.target.value)}
        autoComplete="off"
      />
      <div className="app-actions app-actions-end">
        {cf.data?.keySet ? (
          <Button
            size="sm"
            variant="ghost"
            disabled={save.isPending}
            onClick={() => save.mutate(null)}
          >
            Entfernen
          </Button>
        ) : null}
        <Button size="sm" type="submit" disabled={!key.trim() || save.isPending}>
          Speichern
        </Button>
      </div>
    </form>
  );
}
