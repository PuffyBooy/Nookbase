import { useT } from '../../i18n/dict.js';
import { settingsAccessDict } from './i18n-access.js';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState, type FormEvent, type ReactElement } from 'react';
import { Alert, Badge, Button, Tile } from '@hz/ui';
import { CopyBlock } from '../../components/CopyBlock.js';
import { Dialog } from '../../components/Dialog.js';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import { isApiError } from '../../lib/api.js';
import { errorText } from '../../lib/errors.js';
import { formatAgo, formatDateTime } from '../../lib/format.js';
import { encodeQr, qrPath } from '../../lib/qr.js';
import {
  createWallDevice,
  deleteWallDevice,
  fetchWallDevices,
  relinkWallDevice,
  wallDevicesKey,
  type WallDevice,
  type WallDeviceCreated,
} from '../../lib/wall.js';

const NAME_RE = /^[\p{L}\p{N} ._-]+$/u;

function shownError(err: unknown): string | null {
  if (!err || isApiError(err, 'step_up_required')) return null;
  return errorText(err);
}

/** Settings → Wandmodus-Geräte (SPEC 12/13): read-only device links for tablets. */
export function WallDevicesTile(): ReactElement {
  const t = useT(settingsAccessDict);
  const qc = useQueryClient();
  const devices = useQuery({
    queryKey: wallDevicesKey,
    queryFn: ({ signal }) => fetchWallDevices(signal),
  });
  const [name, setName] = useState('');
  const [nameError, setNameError] = useState<string | null>(null);
  const [created, setCreated] = useState<{ res: WallDeviceCreated; relinked: boolean } | null>(
    null,
  );
  const [remove, setRemove] = useState<WallDevice | null>(null);
  const [relinkError, setRelinkError] = useState<string | null>(null);
  const create = useMutation({
    mutationFn: createWallDevice,
    onSuccess: (res) => {
      setCreated({ res, relinked: false });
      setName('');
      void qc.invalidateQueries({ queryKey: wallDevicesKey });
    },
  });
  const relink = useMutation({
    mutationFn: (d: WallDevice) => relinkWallDevice(d.id),
    onMutate: () => setRelinkError(null),
    onSuccess: (res) => {
      setCreated({ res, relinked: true });
      void qc.invalidateQueries({ queryKey: wallDevicesKey });
    },
    onError: (err, d) => {
      const text = shownError(err);
      if (text) setRelinkError(t('nameError', { name: d.name, text }));
    },
  });

  function submit(e: FormEvent): void {
    e.preventDefault();
    const n = name.trim();
    if (!n || n.length > 40 || !NAME_RE.test(n)) {
      setNameError(t('wallNameErr'));
      return;
    }
    setNameError(null);
    create.mutate(n);
  }

  const list = devices.data ?? [];
  return (
    <>
      <Tile title={t('wallDevices')} icon="wifi" count={devices.data ? list.length : undefined}>
        <p className="app-text">{t('wallText')}</p>
        {devices.isError ? <FormError title={errorText(devices.error)} /> : null}
        {list.length ? (
          <div className="app-rows">
            {list.map((d) => (
              <div className="hz-row" key={d.id} data-testid="wall-device">
                <div className="hz-row-main">
                  <span className="hz-row-name">{d.name}</span>
                  <span className="hz-row-sub">
                    {t('wallSince', { when: formatDateTime(new Date(d.createdAt)) })}{' '}
                    {d.lastSeenAt
                      ? t('wallLast', { ago: formatAgo(new Date(d.lastSeenAt)) })
                      : t('neverConnected')}
                  </span>
                </div>
                <div className="hz-row-meta">
                  <Badge tone={d.paired ? 'ok' : 'neutral'}>
                    {d.paired ? t('paired') : t('notPaired')}
                  </Badge>
                </div>
                <div className="hz-row-actions">
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={t('newLinkFor', { name: d.name })}
                    disabled={relink.isPending}
                    onClick={() => relink.mutate(d)}
                  >
                    {t('newLink')}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={t('revokeName', { name: d.name })}
                    onClick={() => setRemove(d)}
                  >
                    {t('revoke')}
                  </Button>
                </div>
              </div>
            ))}
          </div>
        ) : devices.data ? (
          <p className="app-empty">{t('noDevice')}</p>
        ) : null}
        {relinkError ? <FormError title={relinkError} /> : null}
        <form className="hz-form" onSubmit={submit} noValidate>
          <Field
            label={t('deviceName')}
            value={name}
            maxLength={40}
            placeholder={t('deviceNamePh')}
            onChange={(e) => {
              setName(e.target.value);
              setNameError(null);
            }}
            error={nameError}
          />
          {shownError(create.error) ? <FormError title={shownError(create.error) ?? ''} /> : null}
          <div className="hz-form-actions">
            <Button type="submit" icon="plus" disabled={create.isPending}>
              {t('addDevice')}
            </Button>
          </div>
        </form>
      </Tile>
      {created ? (
        <CreatedDialog
          created={created.res}
          relinked={created.relinked}
          onClose={() => setCreated(null)}
        />
      ) : null}
      {remove ? <RemoveDialog device={remove} onClose={() => setRemove(null)} /> : null}
    </>
  );
}

function CreatedDialog({
  created,
  relinked,
  onClose,
}: {
  created: WallDeviceCreated;
  relinked: boolean;
  onClose: () => void;
}): ReactElement {
  const t = useT(settingsAccessDict);
  const qr = useMemo(() => {
    try {
      return encodeQr(created.url);
    } catch {
      return null;
    }
  }, [created.url]);
  const box = qr ? qr.size + 8 : 0;
  return (
    <Dialog
      open
      onClose={onClose}
      title={t('linkFor', { name: created.device.name })}
      dismissable={false}
    >
      <div className="hz-dialog-body">
        <Alert tone="warn" title={t('linkOnce')}>
          {t('linkOnceText')}
        </Alert>
        {relinked ? (
          <Alert tone="info" title={t('oldLinkGone')}>
            {t('relinkedText', { name: created.device.name })}
          </Alert>
        ) : null}
        {qr ? (
          <div className="app-qr" data-theme="light">
            <svg
              className="app-qr-svg"
              viewBox={`0 0 ${box} ${box}`}
              role="img"
              aria-label={t('qrFor', { name: created.device.name })}
              shapeRendering="crispEdges"
            >
              <rect className="app-qr-light" width={box} height={box} />
              <path className="app-qr-dark" d={qrPath(qr)} />
            </svg>
          </div>
        ) : null}
        <CopyBlock label={t('linkForDevice')} text={created.url} inline className="app-wall-url" />
        <div className="hz-dialog-foot">
          <Button variant="primary" onClick={onClose} data-autofocus="">
            {t('done')}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

function RemoveDialog({ device, onClose }: { device: WallDevice; onClose: () => void }) {
  const t = useT(settingsAccessDict);
  const qc = useQueryClient();
  const del = useMutation({
    mutationFn: () => deleteWallDevice(device.id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: wallDevicesKey });
      onClose();
    },
  });
  return (
    <Dialog open onClose={onClose} title={t('revokeName', { name: device.name })}>
      <div className="hz-dialog-body">
        <p className="hz-dialog-text">{t('revokeText')}</p>
        {shownError(del.error) ? <FormError title={shownError(del.error) ?? ''} /> : null}
        <div className="hz-dialog-foot">
          <Button onClick={onClose} data-autofocus="">
            {t('cancel')}
          </Button>
          <Button variant="danger" disabled={del.isPending} onClick={() => del.mutate()}>
            {t('revoke')}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
