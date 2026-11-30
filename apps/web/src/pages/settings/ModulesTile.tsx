import { MODULES, MODULES_ENABLE_STEP_UP, type ModuleId, type Modules } from '@hz/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { Tile, Toggle } from '@hz/ui';
import { FormError } from '../../components/FormError.js';
import { isApiError } from '../../lib/api.js';
import { authStateKey } from '../../lib/auth.js';
import { errorText } from '../../lib/errors.js';
import { common } from '../../i18n/common.js';
import { useT } from '../../i18n/dict.js';
import {
  fetchModules,
  moduleHint,
  moduleLabel,
  modulesKey,
  saveModules,
} from '../../lib/modules.js';
import { settingsDict } from './i18n.js';

function shownError(err: unknown): string | null {
  if (!err || isApiError(err, 'step_up_required')) return null;
  return errorText(err);
}

/**
 * Settings → Module (decision 2026-11-26): every optional module can be switched. Switching
 * one of MODULES_ENABLE_STEP_UP on needs step-up (api() asks).
 */
export function ModulesTile(): ReactElement {
  const qc = useQueryClient();
  const t = useT(settingsDict);
  const c = useT(common);
  const modules = useQuery({
    queryKey: modulesKey,
    queryFn: ({ signal }) => fetchModules(signal),
  });
  const save = useMutation({
    mutationFn: (body: Partial<Modules>) => saveModules(body),
    onSuccess: (next) => {
      qc.setQueryData(modulesKey, next);
      // Nav, overview and palette read the modules from the auth state.
      void qc.invalidateQueries({ queryKey: authStateKey });
    },
  });
  const m = modules.data;
  const err = shownError(save.error);

  return (
    <Tile title={t('modules')} icon="cpu">
      <p className="app-text">{t('modulesText')}</p>
      {modules.isError ? <FormError title={errorText(modules.error)} /> : null}
      {m ? (
        <div className="app-rows" data-testid="modules">
          {MODULES.map((id: ModuleId) => (
            <Toggle
              key={id}
              label={moduleLabel(id)}
              hint={`${c(m[id] ? 'on' : 'off')} · ${moduleHint(id)}${
                !m[id] && MODULES_ENABLE_STEP_UP.includes(id) ? t('switchWithCode') : ''
              }`}
              checked={m[id]}
              disabled={save.isPending}
              onChange={(next) => save.mutate({ [id]: next })}
            />
          ))}
        </div>
      ) : modules.isPending ? (
        <p className="app-empty">{t('loadingModules')}</p>
      ) : null}
      {err ? <FormError title={err} /> : null}
    </Tile>
  );
}
