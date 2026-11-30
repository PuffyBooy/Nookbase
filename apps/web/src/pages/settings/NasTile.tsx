import type { NasMountInput, NasMountView, NasResponse, NasSshScanResponse } from '@hz/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactElement } from 'react';
import { Alert, Button, ServiceRow, Tile, Toggle, UsageBar } from '@hz/ui';
import { CopyBlock } from '../../components/CopyBlock.js';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import { SelectField } from '../../components/SelectField.js';
import { isApiError } from '../../lib/api.js';
import { useServers } from '../../lib/data.js';
import { errorText } from '../../lib/errors.js';
import { formatBytes, formatDateTime } from '../../lib/format.js';
import {
  NAS_SSH_ERROR_TEXT,
  fetchNas,
  mountLine,
  mountStatus,
  nasKey,
  nasMountAction,
  nasSshAction,
  saveNasMount,
  saveNasSsh,
  scanNasHostKey,
  trustNasHostKey,
} from '../../lib/nas.js';

/**
 * Settings → Backup → "NAS" (ROADMAP M41): step-by-step guide, SMB shares the
 * agent mounts at /opt/homelab/nas/<name>, and the read-only SSH status.
 */
export function NasTile(): ReactElement {
  const q = useQuery({
    queryKey: nasKey,
    queryFn: ({ signal }) => fetchNas(signal),
    refetchInterval: 60_000,
  });
  return (
    <Tile title="NAS" icon="server">
      {q.error ? <FormError title={errorText(q.error)} /> : null}
      <NasGuide />
      {q.data ? <NasMounts data={q.data} /> : null}
      {q.data ? <NasSsh data={q.data} /> : null}
    </Tile>
  );
}

/** Generic steps; UGREEN (UGOS Pro) menu names as example. */
export function NasGuide(): ReactElement {
  return (
    <>
      <p className="app-text">
        So bekommt die Zentrale einen eigenen, eingeschränkten Zugang zum NAS. Die Namen der Menüs
        stehen als Beispiel für UGREEN (UGOS Pro), bei anderen NAS heißen sie ähnlich.
      </p>
      <ol className="app-howto">
        <li>
          Eigenen Benutzer <code>zentrale</code> anlegen, ohne Admin-Rechte (UGOS: Systemsteuerung →
          Benutzer → Erstellen, Gruppe „Benutzer“, nicht „Administratoren“).
        </li>
        <li>
          Einen eigenen freigegebenen Ordner anlegen, z. B. <code>zentrale</code>, und nur diesem
          Benutzer Lesen und Schreiben geben (UGOS: Dateien → Freigegebener Ordner →
          Berechtigungen). Andere Ordner bekommt er nicht.
        </li>
        <li>
          SMB einschalten (UGOS: Systemsteuerung → Dateidienste → SMB, mindestens SMB 3). Auf dem
          Server, der einbindet, muss <code>cifs-utils</code> installiert sein (
          <code>sudo apt install cifs-utils</code>).
        </li>
        <li>
          Unten die Freigabe eintragen: am besten die feste IP des NAS im LAN (im Router fest
          vergeben; ein <code>name.local</code> geht nur, wenn mDNS am Server läuft), Ordnername,
          Benutzer und Passwort. Der Server bindet sie unter{' '}
          <code>/opt/homelab/nas/&lt;name&gt;</code> ein. Für Container, Gameserver und Uploads nur
          genau diesen Ordner (oder einen Unterordner davon) als Bind-Mount eintragen, nie{' '}
          <code>/opt/homelab/nas</code> selbst: dort liegen auch die Zugangsdaten.
        </li>
        <li>
          Für den Status: SSH einschalten (UGOS: Systemsteuerung → Terminal → SSH), dem Benutzer SSH
          erlauben, unten „Schlüssel erzeugen“ und die angezeigte Zeile beim NAS-Benutzer in{' '}
          <code>~/.ssh/authorized_keys</code> eintragen (Ordner 700, Datei 600). Vorher{' '}
          <code>IP-DER-ZENTRALE</code> durch die LAN-IP des Servers ersetzen, auf dem die Zentrale
          läuft; dann gilt der Schlüssel nur von dort.
        </li>
        <li>
          „Host-Schlüssel abrufen“ und den Fingerabdruck mit dem am NAS vergleichen (
          <code>ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub</code>), dann „Vertrauen“.
        </li>
        <li>
          Optional SMART ohne Admin-Rechte: nur genau den lesenden Aufruf von <code>smartctl</code>{' '}
          per sudo freigeben, in <code>/etc/sudoers.d/zentrale</code> (mit <code>visudo -f</code>):
          <pre className="app-copy-code">{SUDOERS_RULE}</pre>
          Ohne das zeigt die Zentrale „keine Rechte“.
        </li>
      </ol>
    </>
  );
}

/** Exactly the smartctl call of the Zentrale (nas-ssh.ts smartCommand), nothing else. */
export const SUDOERS_RULE = [
  'zentrale ALL=(root) NOPASSWD: /usr/sbin/smartctl -j -H -A -i -n standby /dev/sd[a-z], \\',
  '  /usr/sbin/smartctl -j -H -A -i -n standby /dev/sd[a-z][a-z], \\',
  '  /usr/sbin/smartctl -j -H -A -i -n standby /dev/nvme[0-9]n[0-9]',
].join('\n');

const emptyForm = (serverId: string): NasMountInput & { name: string } => ({
  name: 'nas',
  serverId,
  host: '',
  share: 'zentrale',
  username: 'zentrale',
  domain: null,
  password: '',
  vers: '3.0',
  readOnly: false,
  uid: 1000,
  gid: 1000,
  autoRemount: true,
});

export function NasMounts({ data }: { data: NasResponse }): ReactElement {
  const qc = useQueryClient();
  const servers = useServers();
  const list = servers.data ?? [];
  const [form, setForm] = useState<(NasMountInput & { name: string }) | null>(null);
  // Editing an existing mount: its name (and so its path) stays fixed.
  const [locked, setLocked] = useState(false);
  const onData = (d: NasResponse) => qc.setQueryData(nasKey, d);
  const save = useMutation({
    mutationFn: (f: NasMountInput & { name: string }) => {
      const { name, password, ...rest } = f;
      return saveNasMount(name, { ...rest, ...(password ? { password } : {}) });
    },
    onSuccess: (d) => {
      onData(d);
      setForm(null);
      setLocked(false);
    },
  });
  const act = useMutation({
    mutationFn: (a: { name: string; action: 'mount' | 'unmount' | 'remove' }) =>
      nasMountAction(a.name, a.action),
    onSuccess: onData,
  });
  const edit = (m: NasMountView) => {
    setLocked(true);
    setForm({
      name: m.name,
      serverId: m.serverId,
      host: m.host,
      share: m.share,
      username: m.username,
      domain: m.domain,
      password: '',
      vers: m.vers,
      readOnly: m.readOnly,
      uid: m.uid,
      gid: m.gid,
      autoRemount: m.autoRemount,
    });
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (form) save.mutate(form);
  };
  const saveErr = save.error && !isApiError(save.error, 'step_up_required') ? save.error : null;
  const actErr = act.error && !isApiError(act.error, 'step_up_required') ? act.error : null;

  return (
    <>
      <h3 className="hz-label">SMB-Freigaben</h3>
      {data.mounts.length === 0 ? (
        <p className="app-text">Noch keine Freigabe eingebunden.</p>
      ) : null}
      <div className="app-rows">
        {data.mounts.map((m) => (
          <ServiceRow
            key={m.name}
            name={`${m.name} · ${m.serverName}`}
            host={`//${m.host}/${m.share} → ${m.path} · ${mountLine(m)}`}
            status={mountStatus(m)}
            actions={
              <>
                <Button size="sm" onClick={() => act.mutate({ name: m.name, action: 'mount' })}>
                  Einbinden
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => act.mutate({ name: m.name, action: 'unmount' })}
                >
                  Aushängen
                </Button>
                <Button size="sm" variant="ghost" onClick={() => edit(m)}>
                  Ändern
                </Button>
                <Button
                  size="sm"
                  variant="danger"
                  onClick={() => act.mutate({ name: m.name, action: 'remove' })}
                >
                  Entfernen
                </Button>
              </>
            }
          />
        ))}
      </div>
      {actErr ? (
        <FormError
          title={
            isApiError(actErr, 'busy')
              ? 'Die Freigabe wird noch benutzt, Container zuerst stoppen.'
              : errorText(actErr)
          }
        />
      ) : null}
      {form ? (
        <form className="hz-form" onSubmit={submit}>
          <div className="app-fields">
            <Field
              label="Name"
              mono
              pattern="[a-z0-9]([a-z0-9-]{0,30}[a-z0-9])?"
              hint={`Eingebunden unter ${data.mountRoot}/${form.name || '…'}`}
              value={form.name}
              readOnly={locked}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
              required
            />
            <SelectField
              label="Server"
              hint="Im selben LAN wie das NAS, meist der Heimserver"
              options={list.map((s) => ({ value: s.id, label: s.name }))}
              value={form.serverId}
              onChange={(e) => setForm({ ...form, serverId: e.target.value })}
            />
            <Field
              label="NAS-Adresse"
              mono
              placeholder="192.168.1.20"
              hint="Am besten eine feste private IPv4 im LAN; .local nur mit mDNS am Server"
              value={form.host}
              onChange={(e) => setForm({ ...form, host: e.target.value })}
              required
            />
            <Field
              label="Freigabe"
              mono
              value={form.share}
              onChange={(e) => setForm({ ...form, share: e.target.value })}
              required
            />
            <Field
              label="Benutzer"
              mono
              value={form.username}
              onChange={(e) => setForm({ ...form, username: e.target.value })}
              required
            />
            <Field
              label="Passwort"
              type="password"
              autoComplete="new-password"
              hint="Wird verschlüsselt gespeichert und nie wieder angezeigt. Leer lassen, um es zu behalten."
              value={form.password ?? ''}
              onChange={(e) => setForm({ ...form, password: e.target.value })}
            />
            <SelectField
              label="SMB-Version"
              options={[
                { value: '3.1.1', label: 'SMB 3.1.1' },
                { value: '3.0', label: 'SMB 3.0' },
                { value: '2.1', label: 'SMB 2.1' },
              ]}
              value={form.vers ?? '3.0'}
              onChange={(e) => setForm({ ...form, vers: e.target.value as '3.0' })}
            />
            <Field
              label="Besitzer (UID)"
              type="number"
              min={0}
              max={65534}
              hint="Dateien gehören diesem Benutzer am Server, z. B. 1000 für die meisten Container"
              value={form.uid ?? 0}
              onChange={(e) => setForm({ ...form, uid: Number(e.target.value) || 0 })}
            />
            <Field
              label="Gruppe (GID)"
              type="number"
              min={0}
              max={65534}
              value={form.gid ?? 0}
              onChange={(e) => setForm({ ...form, gid: Number(e.target.value) || 0 })}
            />
          </div>
          <Toggle
            label="Nur lesend"
            checked={form.readOnly ?? false}
            onChange={(on) => setForm({ ...form, readOnly: on })}
          />
          <Toggle
            label="Automatisch neu einbinden"
            hint="Prüft alle 5 Minuten und bindet eine verlorene Freigabe wieder ein"
            checked={form.autoRemount ?? true}
            onChange={(on) => setForm({ ...form, autoRemount: on })}
          />
          {saveErr ? <FormError title={errorText(saveErr)} /> : null}
          <div className="hz-form-actions">
            <Button type="submit" variant="primary" disabled={save.isPending}>
              {save.isPending ? 'Binde ein …' : 'Speichern und einbinden'}
            </Button>
            <Button
              variant="ghost"
              onClick={() => {
                setForm(null);
                setLocked(false);
              }}
            >
              Abbrechen
            </Button>
          </div>
        </form>
      ) : (
        <div className="hz-form-actions">
          <Button
            icon="plus"
            onClick={() => {
              setLocked(false);
              setForm(emptyForm(list[0]?.id ?? ''));
            }}
          >
            Freigabe hinzufügen
          </Button>
        </div>
      )}
    </>
  );
}

export function NasSsh({ data }: { data: NasResponse }): ReactElement {
  const qc = useQueryClient();
  const ssh = data.ssh;
  const [form, setForm] = useState<{ host: string; port: number; username: string } | null>(null);
  const [scan, setScan] = useState<NasSshScanResponse | null>(null);
  const onData = (d: NasResponse) => qc.setQueryData(nasKey, d);
  const save = useMutation({ mutationFn: saveNasSsh, onSuccess: onData });
  const act = useMutation({ mutationFn: nasSshAction, onSuccess: onData });
  const probe = useMutation({ mutationFn: scanNasHostKey, onSuccess: setScan });
  const trust = useMutation({
    mutationFn: trustNasHostKey,
    onSuccess: (d) => {
      onData(d);
      setScan(null);
    },
  });
  const f = form ?? {
    host: ssh.host ?? '',
    port: ssh.port,
    username: ssh.username ?? 'zentrale',
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    save.mutate(f, { onSuccess: () => setForm(null) });
  };
  const err = [save.error, act.error, probe.error, trust.error].find(
    (x) => x && !isApiError(x, 'step_up_required'),
  );
  const st = ssh.status;

  return (
    <>
      <h3 className="hz-label">Status über SSH</h3>
      <p className="app-text">
        Nur lesend: Belegung, RAID, SMART und Freigaben. Die Zentrale führt nur feste Befehle aus
        (df, /proc/mdstat, lsblk, smartctl, testparm), nie einen freien Befehl.
      </p>
      <form className="hz-form" onSubmit={submit}>
        <div className="app-fields">
          <Field
            label="NAS-Adresse"
            mono
            placeholder="192.168.1.20"
            value={f.host}
            onChange={(e) => setForm({ ...f, host: e.target.value })}
            required
          />
          <Field
            label="Port"
            type="number"
            min={1}
            max={65535}
            value={f.port}
            onChange={(e) => setForm({ ...f, port: Number(e.target.value) || 22 })}
          />
          <Field
            label="Benutzer"
            mono
            value={f.username}
            onChange={(e) => setForm({ ...f, username: e.target.value })}
            required
          />
        </div>
        <div className="hz-form-actions">
          <Button type="submit" disabled={save.isPending}>
            Speichern
          </Button>
          <Button onClick={() => act.mutate('key')} disabled={act.isPending}>
            {ssh.authorizedKey ? 'Neuen Schlüssel erzeugen' : 'Schlüssel erzeugen'}
          </Button>
          {ssh.host ? (
            <Button variant="danger" onClick={() => act.mutate('remove')}>
              SSH entfernen
            </Button>
          ) : null}
        </div>
      </form>
      {ssh.authorizedKey ? (
        <CopyBlock
          label="Zeile für ~/.ssh/authorized_keys am NAS (IP-DER-ZENTRALE ersetzen)"
          text={ssh.authorizedKey}
        />
      ) : null}
      {ssh.host ? (
        <dl className="app-kv">
          <dt>Host-Schlüssel</dt>
          <dd data-testid="nas-hostkey">
            {ssh.hostKey
              ? `${ssh.hostKey.fingerprint} (${ssh.hostKey.algo}), bestätigt ${formatDateTime(new Date(ssh.hostKey.pinnedAt))}`
              : 'noch nicht bestätigt'}
          </dd>
          {ssh.error ? (
            <>
              <dt>Fehler</dt>
              <dd>{NAS_SSH_ERROR_TEXT[ssh.error]}</dd>
            </>
          ) : null}
          {ssh.statusAt ? (
            <>
              <dt>Stand</dt>
              <dd>{formatDateTime(new Date(ssh.statusAt))}</dd>
            </>
          ) : null}
        </dl>
      ) : null}
      {scan ? (
        <Alert
          tone={scan.changed ? 'crit' : 'info'}
          title={scan.changed ? 'Host-Schlüssel hat sich geändert' : 'Host-Schlüssel des NAS'}
        >
          <code>{scan.fingerprint}</code> ({scan.algo})
          {scan.pinned ? ' ist bereits bestätigt.' : ' Am NAS vergleichen, dann vertrauen.'}
        </Alert>
      ) : null}
      {err ? <FormError title={errorText(err)} /> : null}
      {ssh.host ? (
        <div className="hz-form-actions">
          <Button onClick={() => probe.mutate()} disabled={probe.isPending}>
            Host-Schlüssel abrufen
          </Button>
          {scan && !scan.pinned ? (
            <Button onClick={() => trust.mutate(scan.fingerprint)}>Vertrauen</Button>
          ) : null}
          <Button
            icon="refresh"
            onClick={() => act.mutate('refresh')}
            disabled={ssh.running || !ssh.hostKey || !ssh.authorizedKey}
          >
            Status abfragen
          </Button>
        </div>
      ) : null}
      {st ? <NasSshStatusView status={st} /> : null}
    </>
  );
}

export function NasSshStatusView({
  status,
}: {
  status: NonNullable<NasResponse['ssh']['status']>;
}): ReactElement {
  return (
    <>
      {status.system ? <p className="app-text">{status.system}</p> : null}
      {status.volumes.map((v) => (
        <UsageBar
          key={v.mount}
          label={v.mount}
          value={v.totalBytes > 0 ? (v.usedBytes / v.totalBytes) * 100 : 0}
          detail={`${formatBytes(v.usedBytes)} von ${formatBytes(v.totalBytes)}`}
          warnAt={85}
          critAt={95}
        />
      ))}
      <div className="app-rows">
        {status.raid.map((r) => (
          <ServiceRow
            key={r.name}
            name={`${r.name} (${r.level})`}
            host={`${r.up}/${r.expected} Platten${r.progress !== null ? ` · Neuaufbau ${r.progress.toLocaleString('de-AT')} %` : ''}${r.active ? '' : ' · inaktiv'}`}
            status={!r.active || r.up < r.expected ? 'crit' : 'ok'}
          />
        ))}
        {status.disks.map((d) => (
          <ServiceRow
            key={d.name}
            name={`${d.name}${d.model ? ` · ${d.model}` : ''}`}
            host={[
              formatBytes(d.sizeBytes),
              SMART_TEXT[d.smart],
              d.temperatureC !== null ? `${d.temperatureC} °C` : null,
              d.powerOnHours !== null ? `${d.powerOnHours.toLocaleString('de-AT')} h` : null,
              d.badSectors ? `${d.badSectors.toLocaleString('de-AT')} defekte Sektoren` : null,
            ]
              .filter(Boolean)
              .join(' · ')}
            status={
              d.smart === 'failed'
                ? 'crit'
                : d.smart === 'ok'
                  ? d.badSectors
                    ? 'warn'
                    : 'ok'
                  : 'off'
            }
          />
        ))}
      </div>
      <p className="app-text">
        Freigaben:{' '}
        {status.shares === null
          ? 'für den NAS-Benutzer nicht lesbar'
          : status.shares.length === 0
            ? 'keine'
            : status.shares.join(', ')}
      </p>
    </>
  );
}

const SMART_TEXT = {
  ok: 'SMART in Ordnung',
  failed: 'SMART meldet Ausfall',
  no_permission: 'SMART: keine Rechte',
  standby: 'schläft',
  unavailable: 'SMART nicht verfügbar',
} as const;
