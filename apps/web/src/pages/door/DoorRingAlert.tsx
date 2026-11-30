import { useQuery } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { useNavigate } from 'react-router';
import { Alert, Button } from '@hz/ui';
import { doorKey, fetchDoor } from '../../lib/door.js';
import { formatTime } from '../../lib/format.js';
import { useT } from '../../i18n/dict.js';
import { doorDict } from './i18n.js';

/**
 * M31 ring on the overview (module door): while the ring window is open, a warn line on
 * top with the time and "Ansehen" (the door page has the image and "Tür öffnen").
 */
export function DoorRingAlert(): ReactElement | null {
  const t = useT(doorDict);
  const navigate = useNavigate();
  const door = useQuery({
    queryKey: doorKey,
    queryFn: ({ signal }) => fetchDoor(signal),
    refetchInterval: 3_000,
  });
  const ring = door.data?.ring;
  if (!ring) return null;
  return (
    <Alert
      tone="warn"
      time={formatTime(new Date(ring.at))}
      title={t('ringingFront')}
      action={
        <Button size="sm" icon="door" onClick={() => void navigate('/door')}>
          {t('view')}
        </Button>
      }
    >
      {ring.imageId ? t('withImage') : t('withoutImage')}
    </Alert>
  );
}
