import { useMutation, useQuery } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactElement } from 'react';
import { Button, Tile } from '@hz/ui';
import { Dialog } from '../../components/Dialog.js';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import { isApiError } from '../../lib/api.js';
import {
  fetchWallDoor,
  openDoorFromWall,
  secondsLeft,
  wallDoorImageUrl,
  wallDoorKey,
} from '../../lib/door.js';
import { errorText } from '../../lib/errors.js';
import { formatTime } from '../../lib/format.js';
import { useNow } from '../../lib/useNow.js';
import { useT } from '../../i18n/dict.js';
import { common } from '../../i18n/common.js';
import { wallDict } from './i18n.js';

/**
 * M31 ring tile on the wall: big, with the snapshot, for 60 s after a ring. "Tür
 * öffnen" only on a device the admin allowed, and only with a fresh code from the
 * authenticator app (the tablet never has a step-up session). Asks every 2 s; with the
 * module off (404) or without a device (401) it stops and shows nothing.
 */
export function WallDoor(): ReactElement | null {
  const t = useT(wallDict);
  const now = useNow(1000);
  const door = useQuery({
    queryKey: wallDoorKey,
    queryFn: ({ signal }) => fetchWallDoor(signal),
    refetchInterval: (q) =>
      isApiError(q.state.error, 'module_disabled') || isApiError(q.state.error, 'unauthorized')
        ? false
        : 2_000,
    refetchIntervalInBackground: true,
    retry: false,
  });
  const [asking, setAsking] = useState(false);
  const ring = door.data?.ring;
  if (!ring || secondsLeft(ring.until, now) === 0) return null;
  const left = secondsLeft(ring.until, now);
  return (
    <>
      <Tile status="warn" className="app-wall-door" title={t('ringing')} icon="bell">
        <div className="app-wall-door-body" data-testid="wall-door">
          {ring.image ? (
            <img className="app-door-img" src={wallDoorImageUrl(ring.at)} alt={t('ringImage')} />
          ) : null}
          <div className="app-stack">
            <p className="app-wall-door-time">{formatTime(new Date(ring.at))}</p>
            {door.data?.canOpen ? (
              <>
                <Button
                  variant="primary"
                  icon="door"
                  onClick={() => setAsking(true)}
                  data-testid="wall-door-open"
                >
                  {t('open')}
                </Button>
                <p className="app-text">{t('secondsLeft', { n: left })}</p>
              </>
            ) : null}
          </div>
        </div>
      </Tile>
      {asking ? <CodeDialog onClose={() => setAsking(false)} /> : null}
    </>
  );
}

function CodeDialog({ onClose }: { onClose: () => void }): ReactElement {
  const t = useT(wallDict);
  const tc = useT(common);
  const [code, setCode] = useState('');
  const open = useMutation({ mutationFn: openDoorFromWall, onSuccess: onClose });
  function submit(e: FormEvent): void {
    e.preventDefault();
    if (/^\d{6}$/.test(code)) open.mutate(code);
  }
  return (
    <Dialog open onClose={() => !open.isPending && onClose()} title={t('openDoorQ')}>
      <form className="hz-dialog-body" onSubmit={submit} noValidate>
        <Field
          label={t('code')}
          mono
          inputMode="numeric"
          autoComplete="one-time-code"
          maxLength={6}
          value={code}
          onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
          data-autofocus=""
        />
        {open.error ? <FormError title={errorText(open.error)} /> : null}
        <div className="hz-dialog-foot">
          <Button type="button" onClick={onClose} disabled={open.isPending}>
            {tc('cancel')}
          </Button>
          <Button type="submit" variant="danger" disabled={open.isPending || code.length !== 6}>
            {open.isPending ? t('running') : t('openDoor')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
