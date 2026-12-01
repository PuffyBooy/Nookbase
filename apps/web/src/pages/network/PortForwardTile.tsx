import type { PortForwardMapping, PortForwardServer, PortForwardView } from '@hz/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactElement } from 'react';
import { Alert, Badge, Button, StatusDot, Tile, Toggle } from '@hz/ui';
import { FormError } from '../../components/FormError.js';
import { isApiError } from '../../lib/api.js';
import { errorText } from '../../lib/errors.js';
import {
  CHECK_RESULT_STATUS,
  CHECK_RESULT_TEXT,
  GAME_STATE_TEXT,
  closeMapping,
  gameStateStatus,
  leaseText,
  portForwardKey,
  portsText,
  runPortForwardCheck,
  setGameForward,
  setPortForwardEnabled,
  setServerLanIp,
  sortMappings,
  usePortForward,
} from '../../lib/portforward.js';
import { tr, useT } from '../../i18n/dict.js';
import { networkDict } from './i18n.js';

const shown = (err: unknown): string | null =>
  err && !isApiError(err, 'step_up_required') ? errorText(err) : null;

export interface PortForwardTileProps {
  view: PortForwardView;
  busy: boolean;
  error: string | null;
  checking: boolean;
  onEnabled: (on: boolean) => void;
  onLanIp: (serverId: string, ip: string | null) => void;
  onGame: (gameId: string, on: boolean) => void;
  onClose: (m: PortForwardMapping) => void;
  onCheck: () => void;
}

function tileStatus(v: PortForwardView): { status: 'ok' | 'crit' | 'warn' | 'off'; label: string } {
  const t = tr(networkDict);
  if (!v.enabled) return { status: 'off', label: t('pfOff') };
  if (!v.fritzReady) return { status: 'off', label: t('pfNoFritz') };
  if (v.error) return { status: 'crit', label: t('pfUnreachable') };
  if (v.games.some((g) => g.state === 'error' || g.state === 'conflict')) {
    return { status: 'crit', label: t('pfFailed') };
  }
  const open = v.mappings.filter((m) => m.owner === 'zentrale').length;
  return open > 0
    ? { status: 'ok', label: t('pfOpen', { n: open }) }
    : { status: 'off', label: t('pfAllClosed') };
}

function LanIpRow({
  server,
  busy,
  onSave,
}: {
  server: PortForwardServer;
  busy: boolean;
  onSave: (ip: string | null) => void;
}): ReactElement {
  const t = useT(networkDict);
  const [value, setValue] = useState(server.lanIp ?? '');
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const ip = value.trim();
    onSave(ip === '' ? null : ip);
  };
  return (
    <li className="hz-row">
      <StatusDot
        status={server.lanIp ? 'ok' : 'warn'}
        label={server.lanIp ? t('lanSet') : t('lanMissing')}
      />
      <div className="hz-row-main">
        <span className="hz-row-name">{server.name}</span>
        <span className="hz-row-sub">
          {server.lanIp ? t('lanIs', { ip: server.lanIp }) : t('lanMissing')}
          {server.suggestion && server.suggestion !== server.lanIp
            ? t('fritzKnows', { ip: server.suggestion })
            : ''}
        </span>
      </div>
      <form className="app-inline-field" onSubmit={submit} noValidate>
        <input
          className="hz-input hz-input-mono"
          aria-label={t('lanOf', { name: server.name })}
          inputMode="decimal"
          maxLength={15}
          placeholder={server.suggestion ?? '192.168.178.20'}
          value={value}
          onChange={(e) => setValue(e.target.value)}
        />
        {server.suggestion && value !== server.suggestion ? (
          <Button size="sm" variant="ghost" onClick={() => setValue(server.suggestion ?? '')}>
            {t('take')}
          </Button>
        ) : null}
        <Button size="sm" type="submit" disabled={busy}>
          {t('save')}
        </Button>
      </form>
    </li>
  );
}

/**
 * Tile "Offene Ports" (M32): every port mapping on the FRITZ!Box, the hub's own with
 * "Schließen", foreign ones read only; game servers with "Freigeben" (first time with
 * step-up); LAN IP per home server; the "Selbstständige Portfreigaben" hint with a check.
 */
export function PortForwardTile({
  view: v,
  busy,
  error,
  checking,
  onEnabled,
  onLanIp,
  onGame,
  onClose,
  onCheck,
}: PortForwardTileProps): ReactElement {
  const t = useT(networkDict);
  const st = tileStatus(v);
  const home = v.servers.filter((s) => s.home);
  const mappings = sortMappings(v.mappings);
  const games = v.games.filter((g) => home.some((s) => s.serverId === g.serverId) || g.enabled);
  return (
    <Tile
      title={t('ports')}
      icon="globe"
      status={st.status}
      statusLabel={st.label}
      span={4}
      count={t('inFritz', { n: mappings.length })}
      footer={<span className="app-foot-text">{t('pfFooter')}</span>}
    >
      <Toggle
        label={t('autoForward')}
        hint={t('autoForwardHint')}
        checked={v.enabled}
        disabled={busy}
        onChange={onEnabled}
      />
      {!v.fritzReady ? (
        <Alert tone="info" title={t('fritzMissingTitle')}>
          {t('fritzMissingText')}
        </Alert>
      ) : v.error && v.enabled ? (
        <FormError title={v.error} />
      ) : null}
      {error ? <FormError title={error} /> : null}

      <Alert
        tone="info"
        title={t('allowTitle')}
        action={
          <Button size="sm" icon="refresh" disabled={checking || !v.fritzReady} onClick={onCheck}>
            {t('check')}
          </Button>
        }
      >
        {t('allowText')}
      </Alert>
      {v.check && v.check.servers.length === 0 ? <p className="app-empty">{v.check.text}</p> : null}
      {v.check && v.check.servers.length > 0 ? (
        <ul className="app-devices" aria-label={t('checkResult')}>
          {v.check.servers.map((c) => (
            <li key={c.serverId} className="hz-row">
              <StatusDot
                status={CHECK_RESULT_STATUS[c.result]}
                label={CHECK_RESULT_TEXT[c.result]}
              />
              <div className="hz-row-main">
                <span className="hz-row-name">{c.name}</span>
                <span className="hz-row-sub">{c.text}</span>
              </div>
            </li>
          ))}
        </ul>
      ) : null}

      <span className="hz-label">{t('lanHead')}</span>
      {home.length === 0 ? (
        <p className="app-empty">{t('noHome')}</p>
      ) : (
        <ul className="app-devices" aria-label={t('homeServers')}>
          {home.map((s) => (
            <LanIpRow
              key={`${s.serverId}-${s.lanIp ?? ''}`}
              server={s}
              busy={busy}
              onSave={(ip) => onLanIp(s.serverId, ip)}
            />
          ))}
        </ul>
      )}

      <span className="hz-label">{t('games')}</span>
      {games.length === 0 ? (
        <p className="app-empty">{t('noGames')}</p>
      ) : (
        <ul className="app-devices" aria-label={t('games')}>
          {games.map((g) => (
            <li key={g.gameId} className="hz-row">
              <StatusDot status={gameStateStatus(g.state)} label={GAME_STATE_TEXT[g.state]} />
              <div className="hz-row-main">
                <span className="hz-row-name">{g.name}</span>
                <span className="hz-row-sub">
                  {g.serverName} · {portsText(g.ports)}
                  {g.reason ? ` · ${g.reason}` : ''}
                </span>
              </div>
              <div className="hz-row-actions">
                {g.enabled && g.state !== 'needs_approval' ? (
                  <Button size="sm" disabled={busy} onClick={() => onGame(g.gameId, false)}>
                    {t('switchOff')}
                  </Button>
                ) : (
                  <Button
                    size="sm"
                    disabled={busy || g.state === 'not_eligible'}
                    onClick={() => onGame(g.gameId, true)}
                  >
                    {g.approved ? t('switchOn') : t('approve')}
                  </Button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}

      <span className="hz-label">{t('mappingsHead')}</span>
      {v.mappingsFromStore ? <p className="app-empty">{t('fromStore')}</p> : null}
      {mappings.length === 0 ? (
        <p className="app-empty">{t('noMappings')}</p>
      ) : (
        <ul className="app-devices" aria-label={t('mappings')}>
          {mappings.map((m) => (
            <li key={`${m.proto}-${m.externalPort}`} className="hz-row">
              <StatusDot
                status={m.enabled ? 'ok' : 'off'}
                label={m.enabled ? t('active') : t('inactive')}
              />
              <div className="hz-row-main">
                <span className="hz-row-name">
                  {m.externalPort}/{m.proto.toUpperCase()} → {m.internalClient}:{m.internalPort}
                </span>
                <span className="hz-row-sub">
                  {m.gameName ?? (m.description || t('noDescription'))}
                  {t('lease')}
                  {leaseText(m.leaseS)}
                </span>
              </div>
              <div className="hz-row-meta">
                {m.owner === 'zentrale' ? (
                  <Badge tone="neutral">{t('hub')}</Badge>
                ) : (
                  <Badge tone="neutral">{t('foreign')}</Badge>
                )}
              </div>
              {m.owner === 'zentrale' ? (
                <div className="hz-row-actions">
                  <Button size="sm" variant="danger" disabled={busy} onClick={() => onClose(m)}>
                    {t('close')}
                  </Button>
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </Tile>
  );
}

/** Data and actions of the tile (shown once the FRITZ!Box is set up). */
export function PortForwardSection(): ReactElement | null {
  const t = useT(networkDict);
  const qc = useQueryClient();
  const q = usePortForward();
  const onView = (next: PortForwardView) => qc.setQueryData(portForwardKey, next);
  const enabled = useMutation({ mutationFn: setPortForwardEnabled, onSuccess: onView });
  const lanIp = useMutation({
    mutationFn: (a: { id: string; ip: string | null }) => setServerLanIp(a.id, a.ip),
    onSuccess: onView,
  });
  const game = useMutation({
    mutationFn: (a: { id: string; on: boolean }) => setGameForward(a.id, a.on),
    onSuccess: onView,
  });
  const close = useMutation({ mutationFn: closeMapping, onSuccess: onView });
  const check = useMutation({
    mutationFn: runPortForwardCheck,
    onSuccess: () => void qc.invalidateQueries({ queryKey: portForwardKey }),
  });
  if (q.isError && !q.data) {
    return (
      <Tile title={t('ports')} icon="globe" span={4}>
        <FormError title={errorText(q.error)} />
      </Tile>
    );
  }
  if (!q.data) return null;
  const err =
    shown(enabled.error) ??
    shown(lanIp.error) ??
    shown(game.error) ??
    shown(close.error) ??
    shown(check.error);
  return (
    <PortForwardTile
      view={q.data}
      busy={enabled.isPending || lanIp.isPending || game.isPending || close.isPending}
      error={err}
      checking={check.isPending}
      onEnabled={(on) => enabled.mutate(on)}
      onLanIp={(id, ip) => lanIp.mutate({ id, ip })}
      onGame={(id, on) => game.mutate({ id, on })}
      onClose={(m) => close.mutate(m)}
      onCheck={() => check.mutate()}
    />
  );
}
