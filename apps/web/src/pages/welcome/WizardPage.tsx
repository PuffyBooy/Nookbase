import {
  ACCENTS,
  checkLogo,
  INSTANCE_NAME_MAX,
  INSTANCE_THEMES,
  instanceNameSchema,
  LANGUAGES,
  LOGO_MAX_BYTES,
  LOGO_MAX_SIDE,
  LOGO_MIME_TYPES,
  PRODUCT_NAME,
  START_LAYOUTS,
  type Accent,
  type AppearanceResponse,
  type AppearanceUpdateRequest,
  type InstanceTheme,
  type Language,
  type ModuleId,
  type Modules,
  type StartLayout,
} from '@hz/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  useEffect,
  useId,
  useState,
  type ChangeEvent,
  type ReactElement,
  type ReactNode,
} from 'react';
import { useNavigate } from 'react-router';
import { Button, Tile, Toggle } from '@hz/ui';
import { Brand } from '../../components/Brand.js';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import { useT, type T } from '../../i18n/dict.js';
import { isApiError } from '../../lib/api.js';
import {
  appearanceKey,
  previewPublicUi,
  fetchAppearance,
  logoUrl,
  removeLogo,
  saveAppearance,
  uploadLogo,
} from '../../lib/appearance.js';
import { authStateKey } from '../../lib/auth.js';
import { errorText } from '../../lib/errors.js';
import {
  fetchModules,
  moduleHint,
  moduleLabel,
  modulesKey,
  saveModules,
} from '../../lib/modules.js';
import { welcomeDict } from './i18n.js';

type WelcomeKey = keyof typeof welcomeDict.en;
type WT = T<WelcomeKey>;

const STEPS = ['name', 'look', 'language', 'modules', 'start'] as const;
type Step = (typeof STEPS)[number];

/** Modules offered in the wizard; the rest stays under Einstellungen → Module. */
export const WIZARD_MODULES: readonly ModuleId[] = [
  'games',
  'storage',
  'github',
  'homeassistant',
  'apps',
  'speedtest',
  'domains',
  'tasks',
  'selfheal',
  'printer',
  'cloud',
  'finance',
  'ai',
];

interface Draft {
  instanceName: string;
  accent: Accent;
  theme: InstanceTheme | null;
  language: Language;
  startLayout: StartLayout;
}

function draftOf(a: AppearanceResponse): Draft {
  return {
    instanceName: a.instanceName ?? '',
    accent: a.accent,
    theme: a.theme,
    language: a.language,
    startLayout: a.startLayout,
  };
}

/**
 * M42 first-start wizard (also reachable from Einstellungen → Darstellung): name and
 * logo, accent and theme, language, modules, start page. Every step is saved on "Next";
 * "Skip" leaves the defaults and never asks again.
 */
export function WizardPage(): ReactElement {
  const t = useT(welcomeDict);
  const appearance = useQuery({
    queryKey: appearanceKey,
    queryFn: ({ signal }) => fetchAppearance(signal),
  });
  return (
    <div className="app-auth">
      <div className="app-auth-col app-auth-wide">
        <Brand />
        {appearance.data ? (
          <Wizard initial={appearance.data} />
        ) : appearance.isError ? (
          <FormError title={errorText(appearance.error)} />
        ) : (
          <p className="app-text" role="status">
            {t('saving')}
          </p>
        )}
      </div>
    </div>
  );
}

function Wizard({ initial }: { initial: AppearanceResponse }): ReactElement {
  const t = useT(welcomeDict);
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [index, setIndex] = useState(0);
  const [draft, setDraft] = useState<Draft>(() => draftOf(initial));
  const [logoVersion, setLogoVersion] = useState(initial.logoVersion);
  const [nameError, setNameError] = useState<string | null>(null);
  const step: Step = STEPS[index] ?? 'name';

  const save = useMutation({
    mutationFn: (body: AppearanceUpdateRequest) => saveAppearance(body),
    onSuccess: (next) => {
      qc.setQueryData(appearanceKey, next);
      void qc.invalidateQueries({ queryKey: authStateKey });
    },
  });

  // Live preview of colours and language while the wizard is open. Leaving the wizard
  // ends the preview, so nothing unsaved stays behind (the saved look comes back).
  useEffect(() => {
    previewPublicUi(
      { language: draft.language, accent: draft.accent, theme: draft.theme },
      draft.language !== initial.language,
    );
  }, [draft.language, draft.accent, draft.theme, initial.language]);
  useEffect(() => () => previewPublicUi(null), []);

  function patch(p: Partial<Draft>): void {
    setDraft((d) => ({ ...d, ...p }));
  }

  function bodyFor(s: Step): AppearanceUpdateRequest | null {
    if (s === 'name') {
      const raw = draft.instanceName.trim();
      if (raw === '') return { instanceName: null };
      const parsed = instanceNameSchema.safeParse(raw);
      if (!parsed.success) return null;
      return { instanceName: parsed.data };
    }
    if (s === 'look') return { accent: draft.accent, theme: draft.theme };
    if (s === 'language') return { language: draft.language };
    if (s === 'start') return { startLayout: draft.startLayout, wizard: 'done' };
    return null;
  }

  async function leave(): Promise<void> {
    await qc.invalidateQueries({ queryKey: authStateKey });
    await navigate('/', { replace: true });
  }

  async function next(): Promise<void> {
    const body = bodyFor(step);
    if (step === 'name' && body === null) {
      setNameError(t('nameRule', { max: INSTANCE_NAME_MAX }));
      return;
    }
    setNameError(null);
    if (body) await save.mutateAsync(body);
    if (index < STEPS.length - 1) setIndex(index + 1);
    else await leave();
  }

  async function skip(): Promise<void> {
    await save.mutateAsync({ wizard: 'skipped' });
    await leave();
  }

  const titles: Record<Step, WelcomeKey> = {
    name: 'titleName',
    look: 'titleLook',
    language: 'titleLanguage',
    modules: 'titleModules',
    start: 'titleStart',
  };
  const last = index === STEPS.length - 1;
  const err = save.error && !isApiError(save.error, 'step_up_required') ? save.error : null;

  return (
    <>
      <div>
        <div className="app-steps">{t('steps', { n: index + 1, total: STEPS.length })}</div>
        <h1 className="hz-page-title app-auth-title">{t(titles[step])}</h1>
      </div>
      <div data-testid={`wizard-step-${step}`}>
        {step === 'name' ? (
          <NameStep
            t={t}
            name={draft.instanceName}
            onName={(instanceName) => patch({ instanceName })}
            nameError={nameError}
            logoVersion={logoVersion}
            onLogo={setLogoVersion}
          />
        ) : step === 'look' ? (
          <LookStep t={t} draft={draft} onChange={patch} />
        ) : step === 'language' ? (
          <LanguageStep t={t} value={draft.language} onChange={(language) => patch({ language })} />
        ) : step === 'modules' ? (
          <ModulesStep t={t} />
        ) : (
          <StartStep
            t={t}
            value={draft.startLayout}
            onChange={(startLayout) => patch({ startLayout })}
          />
        )}
      </div>
      {err ? <FormError title={errorText(err)} /> : null}
      <div className="hz-form-actions">
        <Button variant="ghost" onClick={() => void skip()} disabled={save.isPending}>
          {t('skipAll')}
        </Button>
        {index > 0 ? (
          <Button onClick={() => setIndex(index - 1)} disabled={save.isPending}>
            {t('back')}
          </Button>
        ) : null}
        <Button variant="primary" onClick={() => void next()} disabled={save.isPending}>
          {last ? t('finish') : t('next')}
        </Button>
      </div>
    </>
  );
}

function Choices<V extends string>({
  legend,
  hint,
  options,
  value,
  onChange,
  testId,
}: {
  legend: string;
  hint?: string | undefined;
  options: readonly { value: V; label: string; sub?: string | undefined; swatch?: ReactNode }[];
  value: V;
  onChange: (v: V) => void;
  testId: string;
}): ReactElement {
  const name = useId();
  return (
    <fieldset className="app-presets" data-testid={testId}>
      <legend className="hz-field-label">{legend}</legend>
      <div className="app-choices">
        {options.map((o) => (
          <label
            key={o.value}
            className={
              value === o.value ? 'app-preset app-preset-on app-choice' : 'app-preset app-choice'
            }
          >
            <input
              type="radio"
              name={name}
              className="hz-sr"
              value={o.value}
              checked={value === o.value}
              onChange={() => onChange(o.value)}
            />
            {o.swatch ?? null}
            <span className="app-preset-name">{o.label}</span>
            {o.sub ? <span className="hz-field-hint">{o.sub}</span> : null}
          </label>
        ))}
      </div>
      {hint ? <span className="hz-field-hint">{hint}</span> : null}
    </fieldset>
  );
}

function NameStep({
  t,
  name,
  onName,
  nameError,
  logoVersion,
  onLogo,
}: {
  t: WT;
  name: string;
  onName: (v: string) => void;
  nameError: string | null;
  logoVersion: number | null;
  onLogo: (v: number | null) => void;
}): ReactElement {
  const qc = useQueryClient();
  const [logoError, setLogoError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const kb = Math.round(LOGO_MAX_BYTES / 1024);
  const url = logoUrl(logoVersion);

  async function pick(e: ChangeEvent<HTMLInputElement>): Promise<void> {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setLogoError(null);
    if (file.size > LOGO_MAX_BYTES) {
      setLogoError(t('logoTooLarge', { kb }));
      return;
    }
    const check = checkLogo(new Uint8Array(await file.arrayBuffer()), file.type);
    if (!check.ok) {
      setLogoError(
        check.reason === 'unsupported_type'
          ? t('logoType')
          : t('logoInvalid', { px: LOGO_MAX_SIDE }),
      );
      return;
    }
    setBusy(true);
    try {
      const next = await uploadLogo(file, check.info.mime);
      onLogo(next.logoVersion);
      qc.setQueryData(appearanceKey, next);
      void qc.invalidateQueries({ queryKey: authStateKey });
    } catch (err) {
      setLogoError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function drop(): Promise<void> {
    setBusy(true);
    try {
      const next = await removeLogo();
      onLogo(next.logoVersion);
      void qc.invalidateQueries({ queryKey: authStateKey });
    } catch (err) {
      setLogoError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Tile title={t('nameTile')}>
      <div className="hz-form">
        <Field
          label={t('name')}
          value={name}
          maxLength={INSTANCE_NAME_MAX}
          placeholder={PRODUCT_NAME}
          onChange={(e) => onName(e.target.value)}
          hint={t('nameHint', { product: PRODUCT_NAME })}
          error={nameError}
          autoFocus
        />
        <div className="hz-field">
          <span className="hz-field-label">{t('logo')}</span>
          <div className="app-goal-photo-row">
            {url ? (
              <img className="app-wizard-logo" src={url} alt={t('logoPreview')} />
            ) : (
              <span className="app-text">{t('logoNone', { product: PRODUCT_NAME })}</span>
            )}
          </div>
          <div className="app-goal-photo-row">
            <label className="hz-btn hz-btn-secondary hz-btn-sm app-file">
              <input
                type="file"
                accept={LOGO_MIME_TYPES.join(',')}
                className="hz-sr"
                disabled={busy}
                onChange={(e) => void pick(e)}
                data-testid="logo-input"
              />
              <span>{url ? t('logoOther') : t('logoPick')}</span>
            </label>
            {url ? (
              <Button size="sm" variant="ghost" onClick={() => void drop()} disabled={busy}>
                {t('logoRemove')}
              </Button>
            ) : null}
          </div>
          <span className="hz-field-hint">{t('logoHint', { kb, px: LOGO_MAX_SIDE })}</span>
          {logoError ? <span className="hz-field-error">{logoError}</span> : null}
        </div>
      </div>
    </Tile>
  );
}

function LookStep({
  t,
  draft,
  onChange,
}: {
  t: WT;
  draft: Draft;
  onChange: (p: Partial<Draft>) => void;
}): ReactElement {
  // The swatch shows each preset in the theme that is chosen (or dark).
  const shown = draft.theme ?? 'dark';
  return (
    <Tile title={t('lookTile')}>
      <div className="hz-form">
        <Choices
          legend={t('accent')}
          hint={t('accentHint')}
          testId="accent-choices"
          value={draft.accent}
          onChange={(accent) => onChange({ accent })}
          options={ACCENTS.map((a) => ({
            value: a,
            label: t(`accent_${a}`),
            swatch: (
              <span className="app-swatch" data-theme={shown} data-accent={a} aria-hidden={true} />
            ),
          }))}
        />
        <Choices
          legend={t('theme')}
          hint={t('themeHint')}
          testId="theme-choices"
          value={draft.theme ?? 'system'}
          onChange={(v) => onChange({ theme: v === 'system' ? null : v })}
          options={(['system', ...INSTANCE_THEMES] as const).map((v) => ({
            value: v,
            label: t(`theme_${v}`),
          }))}
        />
      </div>
    </Tile>
  );
}

function LanguageStep({
  t,
  value,
  onChange,
}: {
  t: WT;
  value: Language;
  onChange: (v: Language) => void;
}): ReactElement {
  return (
    <Tile title={t('languageTile')}>
      <Choices
        legend={t('language')}
        hint={t('languageHint')}
        testId="language-choices"
        value={value}
        onChange={onChange}
        options={LANGUAGES.map((l) => ({ value: l, label: t(`lang_${l}`) }))}
      />
    </Tile>
  );
}

function ModulesStep({ t }: { t: WT }): ReactElement {
  const qc = useQueryClient();
  const modules = useQuery({ queryKey: modulesKey, queryFn: ({ signal }) => fetchModules(signal) });
  const save = useMutation({
    mutationFn: (body: Partial<Modules>) => saveModules(body),
    onSuccess: (next) => {
      qc.setQueryData(modulesKey, next);
      void qc.invalidateQueries({ queryKey: authStateKey });
    },
  });
  const m = modules.data;
  const err = save.error && !isApiError(save.error, 'step_up_required') ? save.error : null;
  return (
    <Tile title={t('modulesTile')}>
      <p className="app-text">{t('modulesText')}</p>
      <p className="app-text">{t('modulesAi')}</p>
      {m ? (
        <div className="app-rows" data-testid="wizard-modules">
          {WIZARD_MODULES.map((id) => (
            <Toggle
              key={id}
              label={moduleLabel(id)}
              hint={moduleHint(id)}
              checked={m[id]}
              disabled={save.isPending}
              onChange={(on) => save.mutate({ [id]: on })}
            />
          ))}
        </div>
      ) : modules.isError ? (
        <FormError title={errorText(modules.error)} />
      ) : null}
      {err ? <FormError title={errorText(err)} /> : null}
    </Tile>
  );
}

function StartStep({
  t,
  value,
  onChange,
}: {
  t: WT;
  value: StartLayout;
  onChange: (v: StartLayout) => void;
}): ReactElement {
  return (
    <Tile title={t('startTile')}>
      <Choices
        legend={t('startTile')}
        testId="layout-choices"
        value={value}
        onChange={onChange}
        options={START_LAYOUTS.map((l) => ({
          value: l,
          label: t(`layout_${l}`),
          sub: t(`layoutHint_${l}`),
        }))}
      />
    </Tile>
  );
}
