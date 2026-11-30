import type { NewDevice } from '@hz/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type ReactElement } from 'react';
import { Link } from 'react-router';
import { Button, StatusDot, Tile } from '@hz/ui';
import { FormError } from '../../components/FormError.js';
import { dismissDevice, fetchNewDevices, newDevicesKey } from '../../lib/comfort.js';
import { errorText } from '../../lib/errors.js';
import { formatWhen } from '../../lib/format.js';
import { EnrollDialog } from '../servers/EnrollDialog.js';

/** The FRITZ!Box host list is refreshed by the integration; a minute is enough here. */
const REFRESH_MS = 60_000;

/**
 * M39 "Neues Gerät erkannt → anbinden?" on the overview. Only shows while there is a
 * new device. "Anbinden" opens the M11 enrollment dialog (code + one-liner, the admin
 * runs it on the device); nothing is ever enrolled automatically. "Ignorieren" hides it
 * for good.
 */
export function NewDevicesTile(): ReactElement | null {
  const qc = useQueryClient();
  const [enrolling, setEnrolling] = useState(false);
  const q = useQuery({
    queryKey: newDevicesKey,
    queryFn: ({ signal }) => fetchNewDevices(signal),
    refetchInterval: REFRESH_MS,
  });
  const dismiss = useMutation({
    mutationFn: (id: string) => dismissDevice(id),
    onSuccess: (next) => qc.setQueryData(newDevicesKey, next),
  });
  const devices = q.data?.devices ?? [];
  if (devices.length === 0 && !enrolling) return null;
  return (
    <>
      <NewDevicesView
        devices={devices}
        pending={dismiss.isPending}
        error={dismiss.error ? errorText(dismiss.error) : null}
        onEnroll={() => setEnrolling(true)}
        onDismiss={(id) => dismiss.mutate(id)}
      />
      <EnrollDialog open={enrolling} onClose={() => setEnrolling(false)} />
    </>
  );
}

/** Pure view (tested in comfort/m39.test.tsx). */
export function NewDevicesView({
  devices,
  pending,
  error,
  onEnroll,
  onDismiss,
}: {
  devices: NewDevice[];
  pending: boolean;
  error: string | null;
  onEnroll: () => void;
  onDismiss: (id: string) => void;
}): ReactElement {
  return (
    <div className="hz-grid app-grid">
      <Tile
        title="Neues Gerät erkannt"
        icon="wifi"
        count={String(devices.length)}
        span={4}
        status="info"
      >
        <div data-testid="new-devices">
          {devices.map((d) => (
            <div className="hz-row" key={d.id} data-testid="new-device">
              <StatusDot status="info" label="NEU" />
              <div className="hz-row-main">
                <span className="hz-row-name">{d.name}</span>
                <span className="hz-row-sub">
                  {d.detail}
                  {d.ip ? ` · ${d.ip}` : ''} · seit {formatWhen(new Date(d.firstSeenAt))}
                </span>
              </div>
              <div className="hz-row-actions">
                {d.enrollable ? (
                  <Button size="sm" onClick={onEnroll} aria-label={`${d.name} anbinden`}>
                    Anbinden
                  </Button>
                ) : (
                  <Link className="hz-btn hz-btn-secondary hz-btn-sm" to="/settings#ha">
                    In HA-Einstellungen
                  </Link>
                )}
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={pending}
                  onClick={() => onDismiss(d.id)}
                  aria-label={`${d.name} ignorieren`}
                >
                  Ignorieren
                </Button>
              </div>
            </div>
          ))}
        </div>
        {error ? <FormError title={error} /> : null}
        <p className="app-alert-meta">
          Aus der FRITZ!Box und Home Assistant. „Anbinden“ zeigt nur Code und Befehl, angebunden
          wird erst, wenn du ihn auf dem Gerät ausführst.
        </p>
      </Tile>
    </div>
  );
}
