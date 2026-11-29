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
  if (!v.enabled) return { status: 'off', label: 'AUS' };
  if (!v.fritzReady) return { status: 'off', label: 'FRITZ!Box nicht eingerichtet' };
  if (v.error) return { status: 'crit', label: 'FRITZ!Box nicht erreichbar' };
  if (v.games.some((g) => g.state === 'error' || g.state === 'conflict')) {
    return { status: 'crit', label: 'Freigabe fehlgeschlagen' };
  }
  const open = v.mappings.filter((m) => m.owner === 'zentrale').length;
  return open > 0 ? { status: 'ok', label: `${open} offen` } : { status: 'off', label: 'alles zu' };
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
        label={server.lanIp ? 'LAN-IP gesetzt' : 'LAN-IP fehlt'}
      />
      <div className="hz-row-main">
        <span className="hz-row-name">{server.name}</span>
        <span className="hz-row-sub">
          {server.lanIp ? `LAN-IP ${server.lanIp}` : 'LAN-IP fehlt'}
          {server.suggestion && server.suggestion !== server.lanIp
            ? ` · FRITZ!Box kennt ${server.suggestion}`
            : ''}
        </span>
      </div>
      <form className="app-inline-field" onSubmit={submit} noValidate>
        <input
          className="hz-input hz-input-mono"
          aria-label={`LAN-IP von ${server.name}`}
          inputMode="decimal"
          maxLength={15}
          placeholder={server.suggestion ?? '192.168.178.20'}
          value={value}
          onChange={(e) => setValue(e.target.value)}
        />
        {server.suggestion && value !== server.suggestion ? (
          <Button size="sm" variant="ghost" onClick={() => setValue(server.suggestion ?? '')}>
            Übernehmen
          </Button>
        ) : null}
        <Button size="sm" type="submit" disabled={busy}>
          Speichern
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
  const st = tileStatus(v);
  const home = v.servers.filter((s) => s.home);
  const mappings = sortMappings(v.mappings);
  const games = v.games.filter((g) => home.some((s) => s.serverId === g.serverId) || g.enabled);
  return (
    <Tile
      title="Offene Ports"
      icon="globe"
      status={st.status}
      statusLabel={st.label}
      span={4}
      count={`${mappings.length} in der FRITZ!Box`}
      footer={
        <span className="app-foot-text">
          Nur Ports von Gameservern. Core, Agent und Tailscale werden nie freigegeben.
        </span>
      }
    >
      <Toggle
        label="Automatische Portfreigabe"
        hint="Beim Start eines freigegebenen Gameservers auf, beim Stopp wieder zu"
        checked={v.enabled}
        disabled={busy}
        onChange={onEnabled}
      />
      {!v.fritzReady ? (
        <Alert tone="info" title="FRITZ!Box ist nicht eingerichtet">
          Portfreigaben brauchen die FRITZ!Box-Anbindung unter Einstellungen → Anbindungen.
        </Alert>
      ) : v.error && v.enabled ? (
        <FormError title={v.error} />
      ) : null}
      {error ? <FormError title={error} /> : null}

      <Alert
        tone="info"
        title="In der FRITZ!Box „Selbstständige Portfreigaben“ erlauben"
        action={
          <Button size="sm" icon="refresh" disabled={checking || !v.fritzReady} onClick={onCheck}>
            Prüfen
          </Button>
        }
      >
        Heimnetz → Netzwerk → Heimserver bearbeiten → „Selbstständige Portfreigaben für dieses Gerät
        erlauben“. Der FRITZ!Box-Benutzer der Zentrale braucht das Recht „FRITZ!Box Einstellungen“.
      </Alert>
      {v.check && v.check.servers.length === 0 ? <p className="app-empty">{v.check.text}</p> : null}
      {v.check && v.check.servers.length > 0 ? (
        <ul className="app-devices" aria-label="Ergebnis der Prüfung">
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

      <span className="hz-label">LAN-IP der Heimserver</span>
      {home.length === 0 ? (
        <p className="app-empty">
          Kein Server mit Netzwerk „Zuhause“. Das Netzwerk stellst du im Serverdetail ein.
        </p>
      ) : (
        <ul className="app-devices" aria-label="Heimserver">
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

      <span className="hz-label">Gameserver</span>
      {games.length === 0 ? (
        <p className="app-empty">Auf den Heimservern läuft noch kein Gameserver.</p>
      ) : (
        <ul className="app-devices" aria-label="Gameserver">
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
                    Ausschalten
                  </Button>
                ) : (
                  <Button
                    size="sm"
                    disabled={busy || g.state === 'not_eligible'}
                    onClick={() => onGame(g.gameId, true)}
                  >
                    {g.approved ? 'Einschalten' : 'Freigeben'}
                  </Button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}

      <span className="hz-label">Freigaben in der FRITZ!Box</span>
      {v.mappingsFromStore ? (
        <p className="app-empty">
          FRITZ!Box gerade nicht lesbar, die Liste zeigt den letzten Stand der Zentrale.
        </p>
      ) : null}
      {mappings.length === 0 ? (
        <p className="app-empty">Keine Portfreigaben.</p>
      ) : (
        <ul className="app-devices" aria-label="Portfreigaben">
          {mappings.map((m) => (
            <li key={`${m.proto}-${m.externalPort}`} className="hz-row">
              <StatusDot
                status={m.enabled ? 'ok' : 'off'}
                label={m.enabled ? 'aktiv' : 'inaktiv'}
              />
              <div className="hz-row-main">
                <span className="hz-row-name">
                  {m.externalPort}/{m.proto.toUpperCase()} → {m.internalClient}:{m.internalPort}
                </span>
                <span className="hz-row-sub">
                  {m.gameName ?? (m.description || 'ohne Beschreibung')} · Lease{' '}
                  {leaseText(m.leaseS)}
                </span>
              </div>
              <div className="hz-row-meta">
                {m.owner === 'zentrale' ? (
                  <Badge tone="neutral">Zentrale</Badge>
                ) : (
                  <Badge tone="neutral">fremd · nur lesen</Badge>
                )}
              </div>
              {m.owner === 'zentrale' ? (
                <div className="hz-row-actions">
                  <Button size="sm" variant="danger" disabled={busy} onClick={() => onClose(m)}>
                    Schließen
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
      <Tile title="Offene Ports" icon="globe" span={4}>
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
