import { LANGUAGES, languageSchema, type Language } from '@hz/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type ReactElement } from 'react';
import { Link } from 'react-router';
import { Tile } from '@hz/ui';
import { FormError } from '../../components/FormError.js';
import { SelectField } from '../../components/SelectField.js';
import { useLang, useT } from '../../i18n/dict.js';
import { deviceLanguage, setDeviceLanguage } from '../../i18n/lang.js';
import { appearanceKey, saveAppearance } from '../../lib/appearance.js';
import { authStateKey } from '../../lib/auth.js';
import { errorText } from '../../lib/errors.js';
import { WIZARD_PATH } from '../../lib/guard.js';
import { useAuthState } from '../../lib/useAuthState.js';
import { welcomeDict } from '../welcome/i18n.js';

const FOLLOW = 'follow';

/**
 * M42 Einstellungen → Darstellung: the language of the hub, this device's own language
 * and the way back into the setup wizard (name, logo, colours, modules, start page).
 */
export function AppearanceTile(): ReactElement {
  const t = useT(welcomeDict);
  useLang();
  const qc = useQueryClient();
  const state = useAuthState();
  const hubLang: Language = state.data?.ui?.language ?? 'en';
  const [device, setDevice] = useState<Language | null>(deviceLanguage);
  const save = useMutation({
    mutationFn: (language: Language) => saveAppearance({ language }),
    onSuccess: (next) => {
      qc.setQueryData(appearanceKey, next);
      void qc.invalidateQueries({ queryKey: authStateKey });
    },
  });
  const names: Record<Language, string> = { en: t('lang_en'), de: t('lang_de') };

  // No gear icon in the design set (see nav.ts): text only, like Settings.
  return (
    <Tile title={t('appearanceTile')}>
      <p className="app-text">{t('appearanceText')}</p>
      <div className="hz-form" data-testid="appearance">
        <SelectField
          label={t('language')}
          value={hubLang}
          options={LANGUAGES.map((l) => ({ value: l, label: names[l] }))}
          disabled={save.isPending}
          onChange={(e) => {
            const v = languageSchema.safeParse(e.target.value);
            if (v.success) save.mutate(v.data);
          }}
          hint={t('languageHint')}
        />
        <SelectField
          label={t('deviceLanguage')}
          value={device ?? FOLLOW}
          options={[
            { value: FOLLOW, label: t('deviceFollow', { lang: names[hubLang] }) },
            ...LANGUAGES.map((l) => ({ value: l, label: names[l] })),
          ]}
          onChange={(e) => {
            const v = languageSchema.safeParse(e.target.value);
            const next = v.success ? v.data : null;
            setDevice(next);
            setDeviceLanguage(next);
          }}
        />
        {save.isError ? <FormError title={errorText(save.error)} /> : null}
        <div className="hz-form-actions">
          <Link className="hz-btn hz-btn-secondary hz-btn-sm" to={WIZARD_PATH}>
            <span>{t('openWizard')}</span>
          </Link>
        </div>
      </div>
    </Tile>
  );
}
