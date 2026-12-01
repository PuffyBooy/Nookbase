import { mediaSettingsSchema, type MediaSettings } from '@hz/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { Tile, Toggle } from '@hz/ui';
import { FormError } from '../../components/FormError.js';
import { api } from '../../lib/api.js';
import { errorText } from '../../lib/errors.js';
import { useT } from '../../i18n/dict.js';
import { settingsDict } from './i18n.js';

const KEY = ['settings', 'media'] as const;

/** Settings → Appearance: official pictures in the game and app store (loaded at runtime). */
export function MediaTile(): ReactElement {
  const t = useT(settingsDict);
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: KEY,
    queryFn: ({ signal }) => api('/api/settings/media', { schema: mediaSettingsSchema, signal }),
  });
  const save = useMutation({
    mutationFn: (body: MediaSettings) =>
      api('/api/settings/media', { method: 'PUT', body, schema: mediaSettingsSchema }),
    onSuccess: (data) => qc.setQueryData(KEY, data),
  });
  return (
    <Tile title={t('mediaTitle')} icon="globe">
      <p className="app-text">{t('mediaText')}</p>
      {q.data ? (
        <Toggle
          label={t('mediaOnline')}
          checked={q.data.online}
          disabled={save.isPending}
          onChange={(online) => save.mutate({ online })}
        />
      ) : null}
      {q.error || save.error ? <FormError title={errorText(q.error ?? save.error)} /> : null}
    </Tile>
  );
}
