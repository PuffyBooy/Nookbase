import { useT } from '../../i18n/dict.js';
import { settingsNasDict } from './i18n-nas.js';
import type { NasMountInput, NasMountView, NasResponse, NasSshScanResponse } from '@hz/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactElement, type ReactNode } from 'react';
import { Alert, Button, ServiceRow, Tile, Toggle, UsageBar } from '@hz/ui';
import { CopyBlock } from '../../components/CopyBlock.js';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import { SelectField } from '../../components/SelectField.js';
import { isApiError } from '../../lib/api.js';
import { useServers } from '../../lib/data.js';
import { errorText } from '../../lib/errors.js';
import { formatBytes, formatDateTime, formatGrouped } from '../../lib/format.js';
import { trLabels } from '../../lib/labels.js';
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
  const t = useT(settingsNasDict);
  const q = useQuery({
    queryKey: nasKey,
    queryFn: ({ signal }) => fetchNas(signal),
    refetchInterval: 60_000,
  });
  return (
    <Tile title={t('nas')} icon="server">
      {q.error ? <FormError title={errorText(q.error)} /> : null}
      <NasGuide />
      {q.data ? <NasMounts data={q.data} /> : null}
      {q.data ? <NasSsh data={q.data} /> : null}
    </Tile>
  );
}

/** Renders `code` spans of a dictionary text as <code>, the rest as plain text. */
function withCode(text: string): ReactNode[] {
  return text.split('`').map((part, i) => (i % 2 ? <code key={i}>{part}</code> : part));
}

/** Generic steps; UGREEN (UGOS Pro) menu names as example. */
export function NasGuide(): ReactElement {
  const t = useT(settingsNasDict);
  return (
    <>
      <p className="app-text">{t('guideIntro')}</p>
      <ol className="app-howto">
        <li>{withCode(t('guide1'))}</li>
        <li>{withCode(t('guide2'))}</li>
        <li>{withCode(t('guide3'))}</li>
        <li>{withCode(t('guide4'))}</li>
        <li>{withCode(t('guide5'))}</li>
        <li>{withCode(t('guide6'))}</li>
        <li>
          {withCode(t('guide7'))}
          <pre className="app-copy-code">{SUDOERS_RULE}</pre>
          {t('guide7After')}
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
  const t = useT(settingsNasDict);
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
      <h3 className="hz-label">{t('smbShares')}</h3>
      {data.mounts.length === 0 ? <p className="app-text">{t('noShare')}</p> : null}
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
                  {t('mount')}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => act.mutate({ name: m.name, action: 'unmount' })}
                >
                  {t('unmount')}
                </Button>
                <Button size="sm" variant="ghost" onClick={() => edit(m)}>
                  {t('change')}
                </Button>
                <Button
                  size="sm"
                  variant="danger"
                  onClick={() => act.mutate({ name: m.name, action: 'remove' })}
                >
                  {t('remove')}
                </Button>
              </>
            }
          />
        ))}
      </div>
      {actErr ? (
        <FormError title={isApiError(actErr, 'busy') ? t('busyStop') : errorText(actErr)} />
      ) : null}
      {form ? (
        <form className="hz-form" onSubmit={submit}>
          <div className="app-fields">
            <Field
              label={t('name')}
              mono
              pattern="[a-z0-9]([a-z0-9-]{0,30}[a-z0-9])?"
              hint={t('mountedAt', { path: `${data.mountRoot}/${form.name || '…'}` })}
              value={form.name}
              readOnly={locked}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
              required
            />
            <SelectField
              label={t('server')}
              hint={t('serverHint')}
              options={list.map((s) => ({ value: s.id, label: s.name }))}
              value={form.serverId}
              onChange={(e) => setForm({ ...form, serverId: e.target.value })}
            />
            <Field
              label={t('nasAddress')}
              mono
              placeholder="192.168.1.20"
              hint={t('nasAddressHint')}
              value={form.host}
              onChange={(e) => setForm({ ...form, host: e.target.value })}
              required
            />
            <Field
              label={t('share')}
              mono
              value={form.share}
              onChange={(e) => setForm({ ...form, share: e.target.value })}
              required
            />
            <Field
              label={t('user')}
              mono
              value={form.username}
              onChange={(e) => setForm({ ...form, username: e.target.value })}
              required
            />
            <Field
              label={t('password')}
              type="password"
              autoComplete="new-password"
              hint={t('passwordHint')}
              value={form.password ?? ''}
              onChange={(e) => setForm({ ...form, password: e.target.value })}
            />
            <SelectField
              label={t('smbVersion')}
              options={[
                { value: '3.1.1', label: 'SMB 3.1.1' },
                { value: '3.0', label: 'SMB 3.0' },
                { value: '2.1', label: 'SMB 2.1' },
              ]}
              value={form.vers ?? '3.0'}
              onChange={(e) => setForm({ ...form, vers: e.target.value as '3.0' })}
            />
            <Field
              label={t('uid')}
              type="number"
              min={0}
              max={65534}
              hint={t('uidHint')}
              value={form.uid ?? 0}
              onChange={(e) => setForm({ ...form, uid: Number(e.target.value) || 0 })}
            />
            <Field
              label={t('gid')}
              type="number"
              min={0}
              max={65534}
              value={form.gid ?? 0}
              onChange={(e) => setForm({ ...form, gid: Number(e.target.value) || 0 })}
            />
          </div>
          <Toggle
            label={t('readOnly')}
            checked={form.readOnly ?? false}
            onChange={(on) => setForm({ ...form, readOnly: on })}
          />
          <Toggle
            label={t('autoRemount')}
            hint={t('autoRemountHint')}
            checked={form.autoRemount ?? true}
            onChange={(on) => setForm({ ...form, autoRemount: on })}
          />
          {saveErr ? <FormError title={errorText(saveErr)} /> : null}
          <div className="hz-form-actions">
            <Button type="submit" variant="primary" disabled={save.isPending}>
              {save.isPending ? t('mounting') : t('saveMount')}
            </Button>
            <Button
              variant="ghost"
              onClick={() => {
                setForm(null);
                setLocked(false);
              }}
            >
              {t('cancel')}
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
            {t('addShare')}
          </Button>
        </div>
      )}
    </>
  );
}

export function NasSsh({ data }: { data: NasResponse }): ReactElement {
  const t = useT(settingsNasDict);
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
      <h3 className="hz-label">{t('sshStatus')}</h3>
      <p className="app-text">{t('sshText')}</p>
      <form className="hz-form" onSubmit={submit}>
        <div className="app-fields">
          <Field
            label={t('nasAddress')}
            mono
            placeholder="192.168.1.20"
            value={f.host}
            onChange={(e) => setForm({ ...f, host: e.target.value })}
            required
          />
          <Field
            label={t('port')}
            type="number"
            min={1}
            max={65535}
            value={f.port}
            onChange={(e) => setForm({ ...f, port: Number(e.target.value) || 22 })}
          />
          <Field
            label={t('user')}
            mono
            value={f.username}
            onChange={(e) => setForm({ ...f, username: e.target.value })}
            required
          />
        </div>
        <div className="hz-form-actions">
          <Button type="submit" disabled={save.isPending}>
            {t('save')}
          </Button>
          <Button onClick={() => act.mutate('key')} disabled={act.isPending}>
            {ssh.authorizedKey ? t('newKey') : t('createKey')}
          </Button>
          {ssh.host ? (
            <Button variant="danger" onClick={() => act.mutate('remove')}>
              {t('removeSsh')}
            </Button>
          ) : null}
        </div>
      </form>
      {ssh.authorizedKey ? <CopyBlock label={t('authKeyLine')} text={ssh.authorizedKey} /> : null}
      {ssh.host ? (
        <dl className="app-kv">
          <dt>{t('hostKey')}</dt>
          <dd data-testid="nas-hostkey">
            {ssh.hostKey
              ? t('hostKeyPinned', {
                  fp: ssh.hostKey.fingerprint,
                  algo: ssh.hostKey.algo,
                  when: formatDateTime(new Date(ssh.hostKey.pinnedAt)),
                })
              : t('notConfirmed')}
          </dd>
          {ssh.error ? (
            <>
              <dt>{t('error')}</dt>
              <dd>{NAS_SSH_ERROR_TEXT[ssh.error]}</dd>
            </>
          ) : null}
          {ssh.statusAt ? (
            <>
              <dt>{t('asOf')}</dt>
              <dd>{formatDateTime(new Date(ssh.statusAt))}</dd>
            </>
          ) : null}
        </dl>
      ) : null}
      {scan ? (
        <Alert
          tone={scan.changed ? 'crit' : 'info'}
          title={scan.changed ? t('hostKeyChanged') : t('hostKeyNas')}
        >
          <code>{scan.fingerprint}</code> ({scan.algo})
          {scan.pinned ? t('scanPinned') : t('scanCompare')}
        </Alert>
      ) : null}
      {err ? <FormError title={errorText(err)} /> : null}
      {ssh.host ? (
        <div className="hz-form-actions">
          <Button onClick={() => probe.mutate()} disabled={probe.isPending}>
            {t('fetchHostKey')}
          </Button>
          {scan && !scan.pinned ? (
            <Button onClick={() => trust.mutate(scan.fingerprint)}>{t('trust')}</Button>
          ) : null}
          <Button
            icon="refresh"
            onClick={() => act.mutate('refresh')}
            disabled={ssh.running || !ssh.hostKey || !ssh.authorizedKey}
          >
            {t('queryStatus')}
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
  const t = useT(settingsNasDict);
  return (
    <>
      {status.system ? <p className="app-text">{status.system}</p> : null}
      {status.volumes.map((v) => (
        <UsageBar
          key={v.mount}
          label={v.mount}
          value={v.totalBytes > 0 ? (v.usedBytes / v.totalBytes) * 100 : 0}
          detail={t('usedOf', { used: formatBytes(v.usedBytes), total: formatBytes(v.totalBytes) })}
          warnAt={85}
          critAt={95}
        />
      ))}
      <div className="app-rows">
        {status.raid.map((r) => (
          <ServiceRow
            key={r.name}
            name={`${r.name} (${r.level})`}
            host={
              t('disks', { up: r.up, expected: r.expected }) +
              (r.progress !== null ? t('rebuild', { pct: formatGrouped(r.progress, 0, 3) }) : '') +
              (r.active ? '' : t('inactive'))
            }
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
              d.powerOnHours !== null ? `${formatGrouped(d.powerOnHours, 0, 0)} h` : null,
              d.badSectors ? t('badSectors', { n: formatGrouped(d.badSectors, 0, 0) }) : null,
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
        {t('shares', {
          list:
            status.shares === null
              ? t('sharesUnreadable')
              : status.shares.length === 0
                ? t('sharesNone')
                : status.shares.join(', '),
        })}
      </p>
    </>
  );
}

const SMART_TEXT = trLabels(settingsNasDict, {
  ok: 'smartOk',
  failed: 'smartFailed',
  no_permission: 'smartNoPerm',
  standby: 'smartStandby',
  unavailable: 'smartUnavailable',
});
