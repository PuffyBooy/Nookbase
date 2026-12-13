import { DOOR_ANDROID_DEFAULTS, doorAndroidSchema, type DoorSettings } from '@hz/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactElement } from 'react';
import { Button, Tile, Toggle } from '@hz/ui';
import { shownError } from '../../components/ConfirmDialog.js';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import { SelectField, type SelectOption } from '../../components/SelectField.js';
import {
  doorEntityError,
  doorKey,
  doorSettingsKey,
  fetchDoorSettings,
  saveDoorSettings,
  type DoorEntityField,
} from '../../lib/door.js';
import { errorText } from '../../lib/errors.js';
import { fetchModules, isModuleOn, modulesKey } from '../../lib/modules.js';
import { fetchSwitchbot, switchbotKey } from '../../lib/switchbot.js';
import { fetchWallDevices, wallDevicesKey, type WallDevice } from '../../lib/wall.js';
import { useT } from '../../i18n/dict.js';
import { doorDict } from './i18n.js';

type DoorKey = keyof typeof doorDict.en;

const FIELDS: { field: DoorEntityField; label: DoorKey; placeholder: string; hint: DoorKey }[] = [
  { field: 'ringEntity', label: 'fRing', placeholder: 'event.klingel', hint: 'fRingHint' },
  { field: 'openerEntity', label: 'fOpener', placeholder: 'lock.haustuer', hint: 'fOpenerHint' },
  {
    field: 'cameraEntity',
    label: 'fCamera',
    placeholder: 'camera.gegensprechanlage',
    hint: 'fCameraHint',
  },
  {
    field: 'announceEntity',
    label: 'fAnnounce',
    placeholder: 'input_text.tuer_ansage',
    hint: 'fAnnounceHint',
  },
  { field: 'arrivalEntity', label: 'fArrival', placeholder: 'person.ich', hint: 'fArrivalHint' },
];

/**
 * Door settings (module door). The HA entities are typed in (the HA picker only lists
 * controllable entities). Opener, camera and a new wall permission need step-up; api()
 * asks for the code and retries.
 */
export function DoorSettingsTile(): ReactElement {
  const t = useT(doorDict);
  const settings = useQuery({
    queryKey: doorSettingsKey,
    queryFn: ({ signal }) => fetchDoorSettings(signal),
  });
  const devices = useQuery({
    queryKey: wallDevicesKey,
    queryFn: ({ signal }) => fetchWallDevices(signal),
  });
  const modules = useQuery({ queryKey: modulesKey, queryFn: ({ signal }) => fetchModules(signal) });
  const switchbotOn = isModuleOn(modules.data, 'switchbot');
  const switchbot = useQuery({
    queryKey: switchbotKey,
    queryFn: ({ signal }) => fetchSwitchbot(signal),
    enabled: switchbotOn,
  });
  // Cloud Bots only (they press the door key of intercoms without an API).
  const bots: SelectOption[] = (switchbotOn ? (switchbot.data?.devices ?? []) : [])
    .filter((d) => d.source === 'cloud' && d.kind === 'bot')
    .map((d) => ({ value: d.id, label: d.name }));
  return (
    <Tile span={4} title={t('settings')} icon="door">
      {settings.data ? (
        <DoorSettingsForm
          // Keyed by the stored values, so a save resets the draft.
          key={JSON.stringify(settings.data)}
          saved={settings.data}
          devices={devices.data ?? []}
          bots={bots}
        />
      ) : settings.isError ? (
        <FormError title={errorText(settings.error)} />
      ) : (
        <p className="app-empty">{t('loadingSettings')}</p>
      )}
    </Tile>
  );
}

function DoorSettingsForm({
  saved,
  devices,
  bots,
}: {
  saved: DoorSettings;
  devices: WallDevice[];
  bots: SelectOption[];
}): ReactElement {
  const t = useT(doorDict);
  const qc = useQueryClient();
  const [draft, setDraft] = useState<DoorSettings>(saved);
  const [entities, setEntities] = useState<Record<DoorEntityField, string>>({
    ringEntity: saved.ringEntity ?? '',
    openerEntity: saved.openerEntity ?? '',
    cameraEntity: saved.cameraEntity ?? '',
    announceEntity: saved.announceEntity ?? '',
    arrivalEntity: saved.arrivalEntity ?? '',
  });
  const [bot, setBot] = useState(saved.openerBot ?? '');
  const a0 = saved.openerAndroid ?? DOOR_ANDROID_DEFAULTS;
  const [androidOn, setAndroidOn] = useState(saved.openerAndroid !== null);
  const [android, setAndroid] = useState({
    host: a0.host,
    port: String(a0.port),
    appPackage: a0.appPackage,
    buttons: [...a0.buttons],
    ringNotifications: a0.ringNotifications,
  });
  const [androidErr, setAndroidErr] = useState<string | null>(null);
  const [days, setDays] = useState(String(saved.retentionDays));
  const [errors, setErrors] = useState<Partial<Record<DoorEntityField | 'days', string>>>({});
  const save = useMutation({
    mutationFn: saveDoorSettings,
    onSuccess: (next) => {
      qc.setQueryData(doorSettingsKey, next);
      void qc.invalidateQueries({ queryKey: doorKey });
    },
  });

  function submit(e: FormEvent): void {
    e.preventDefault();
    const next: typeof errors = {};
    for (const f of FIELDS) {
      const err = doorEntityError(f.field, entities[f.field]);
      if (err) next[f.field] = err;
    }
    // One opener only: an HA entity or a SwitchBot Bot.
    if (bot !== '' && entities.openerEntity.trim() !== '') next.openerEntity = t('errOneOpener');
    if (androidOn && (bot !== '' || entities.openerEntity.trim() !== '')) {
      next.openerEntity = t('errOneOpenerAndroid');
    }
    const parsedAndroid = doorAndroidSchema.safeParse({
      host: android.host.trim(),
      port: Number(android.port),
      appPackage: android.appPackage.trim(),
      buttons: android.buttons.map((b) => b.trim()).filter((b) => b !== ''),
      ringNotifications: android.ringNotifications,
    });
    const aErr = androidOn && !parsedAndroid.success ? t('errAndroid') : null;
    setAndroidErr(aErr);
    const n = Number(days);
    if (!Number.isInteger(n) || n < 1 || n > 30) next.days = t('daysRange');
    setErrors(next);
    if (Object.keys(next).length || aErr) return;
    const v = (f: DoorEntityField): string | null => entities[f].trim() || null;
    save.mutate({
      ...draft,
      ringEntity: v('ringEntity'),
      openerEntity: v('openerEntity'),
      openerBot: bot || null,
      openerAndroid: androidOn && parsedAndroid.success ? parsedAndroid.data : null,
      cameraEntity: v('cameraEntity'),
      announceEntity: v('announceEntity'),
      arrivalEntity: v('arrivalEntity'),
      retentionDays: n,
      // Devices deleted meanwhile drop out.
      wallOpenDevices: draft.wallOpenDevices.filter((id) => devices.some((d) => d.id === id)),
    });
  }

  function allow(id: string, on: boolean): void {
    setDraft((d) => ({
      ...d,
      wallOpenDevices: on
        ? [...d.wallOpenDevices.filter((x) => x !== id), id]
        : d.wallOpenDevices.filter((x) => x !== id),
    }));
  }

  const err = shownError(save.error);
  // A saved Bot the list does not know right now (module off, cloud unreachable) stays.
  const botOptions: SelectOption[] = [
    { value: '', label: t('botNone') },
    ...bots,
    ...(saved.openerBot !== null && !bots.some((b) => b.value === saved.openerBot)
      ? [{ value: saved.openerBot, label: saved.openerBot }]
      : []),
  ];
  return (
    <form className="app-stack" onSubmit={submit} noValidate data-testid="door-settings">
      <ol className="app-howto">
        <li>{t('howto1')}</li>
        <li>{t('howto2')}</li>
        <li>{t('howto3')}</li>
      </ol>
      <div className="app-fields">
        {FIELDS.map((f) => (
          <Field
            key={f.field}
            label={t(f.label)}
            mono
            autoComplete="off"
            spellCheck={false}
            maxLength={80}
            placeholder={f.placeholder}
            value={entities[f.field]}
            onChange={(e) => setEntities((x) => ({ ...x, [f.field]: e.target.value }))}
            hint={t(f.hint)}
            error={errors[f.field]}
          />
        ))}
        <SelectField
          label={t('fBot')}
          value={bot}
          options={botOptions}
          onChange={(e) => setBot(e.target.value)}
          hint={bots.length === 0 && bot === '' ? t('fBotNone') : t('fBotHint')}
          data-testid="door-opener-bot"
        />
        <Toggle
          label={t('fAndroid')}
          hint={androidOn ? t('fAndroidOn') : t('fAndroidOff')}
          checked={androidOn}
          onChange={setAndroidOn}
        />
        {androidOn ? (
          <div className="app-stack" data-testid="door-android-settings">
            <Field
              label={t('fAndroidHost')}
              mono
              autoComplete="off"
              spellCheck={false}
              maxLength={253}
              value={android.host}
              onChange={(e) => setAndroid((x) => ({ ...x, host: e.target.value }))}
              hint={t('fAndroidHostHint')}
            />
            <Field
              label={t('fAndroidPort')}
              inputMode="numeric"
              value={android.port}
              onChange={(e) => setAndroid((x) => ({ ...x, port: e.target.value }))}
            />
            <Field
              label={t('fAndroidPkg')}
              mono
              autoComplete="off"
              spellCheck={false}
              maxLength={150}
              value={android.appPackage}
              onChange={(e) => setAndroid((x) => ({ ...x, appPackage: e.target.value }))}
              hint={t('fAndroidPkgHint')}
            />
            {Array.from(
              { length: Math.min(4, android.buttons.filter((b) => b.trim() !== '').length + 1) },
              (_, i) => (
                <Field
                  key={i}
                  label={t('fAndroidButton', { n: i + 1 })}
                  autoComplete="off"
                  spellCheck={false}
                  maxLength={80}
                  value={android.buttons[i] ?? ''}
                  onChange={(e) =>
                    setAndroid((x) => {
                      const buttons = [...x.buttons];
                      buttons[i] = e.target.value;
                      return { ...x, buttons };
                    })
                  }
                  hint={i === 0 ? t('fAndroidButtonHint') : undefined}
                />
              ),
            )}
            <Toggle
              label={t('fAndroidRing')}
              hint={android.ringNotifications ? t('fAndroidRingOn') : t('fAndroidRingOff')}
              checked={android.ringNotifications}
              onChange={(on) => setAndroid((x) => ({ ...x, ringNotifications: on }))}
            />
            {androidErr ? <FormError title={androidErr} /> : null}
          </div>
        ) : null}
        <Field
          label={t('keepDays')}
          inputMode="numeric"
          value={days}
          onChange={(e) => setDays(e.target.value)}
          hint={t('keepDaysHint')}
          error={errors.days}
        />
      </div>
      <Toggle
        label={t('quietRing')}
        hint={draft.ringIgnoresQuietHours ? t('quietOn') : t('quietOff')}
        checked={draft.ringIgnoresQuietHours}
        onChange={(on) => setDraft((d) => ({ ...d, ringIgnoresQuietHours: on }))}
      />
      <Toggle
        label={t('discord')}
        hint={draft.discord ? t('discordOn') : t('discordOff')}
        checked={draft.discord}
        onChange={(on) => setDraft((d) => ({ ...d, discord: on }))}
      />
      <div className="app-stack">
        <h3 className="hz-label">{t('wallMayOpen')}</h3>
        {devices.length === 0 ? (
          <p className="app-text">{t('noWall')}</p>
        ) : (
          devices.map((d) => {
            const on = draft.wallOpenDevices.includes(d.id);
            return (
              <Toggle
                key={d.id}
                label={d.name}
                hint={on ? t('wallOn') : t('wallOff')}
                checked={on}
                onChange={(next) => allow(d.id, next)}
              />
            );
          })
        )}
      </div>
      {err ? <FormError title={err} /> : null}
      <div className="hz-form-actions">
        <Button type="submit" size="sm" disabled={save.isPending}>
          {t('save')}
        </Button>
      </div>
    </form>
  );
}
