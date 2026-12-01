import { useT } from '../../i18n/dict.js';
import { settingsNotifyDict } from './i18n-notify.js';
import type { NotifySettings } from '@hz/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState, type FormEvent, type ReactElement } from 'react';
import { Alert, Badge, Button, Tile, Toggle } from '@hz/ui';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import { errorText } from '../../lib/errors.js';
import { describeUserAgent, formatAgo, formatDateTime, plural } from '../../lib/format.js';
import {
  PUSH_ERROR_TEXT,
  PushSetupError,
  SUPPORT_TEXT,
  browserPushEnv,
  deletePushDevice,
  disablePushOnThisDevice,
  enablePushOnThisDevice,
  fetchNotifySettings,
  fetchPushDevices,
  fetchVapidKey,
  notifyFormToPatch,
  notifySettingsKey,
  notifyToForm,
  patchNotifySettings,
  pushDevicesKey,
  pushSupport,
  sendTestPush,
  thisDeviceId,
  vapidKey,
  type NotifyErrors,
  type NotifyForm,
} from '../../lib/push.js';

function pushErrorText(err: unknown): string {
  return err instanceof PushSetupError ? PUSH_ERROR_TEXT[err.reason] : errorText(err);
}

/** SPEC 9 + 13: Push on this device, device list, test message. */
export function PushTile(): ReactElement {
  const t = useT(settingsNotifyDict);
  const qc = useQueryClient();
  const [support, setSupport] = useState(() => pushSupport(browserPushEnv()));
  const [mine, setMine] = useState(() => thisDeviceId());
  const vapid = useQuery({ queryKey: vapidKey, queryFn: ({ signal }) => fetchVapidKey(signal) });
  const devices = useQuery({
    queryKey: pushDevicesKey,
    queryFn: ({ signal }) => fetchPushDevices(signal),
  });

  const enable = useMutation({
    mutationFn: () =>
      enablePushOnThisDevice(vapid.data ?? null, describeUserAgent(navigator.userAgent)),
    onSettled: () => {
      setSupport(pushSupport(browserPushEnv()));
      setMine(thisDeviceId());
      void qc.invalidateQueries({ queryKey: pushDevicesKey });
    },
  });
  const remove = useMutation({
    mutationFn: async (id: string) => {
      await deletePushDevice(id);
      if (id === thisDeviceId()) await disablePushOnThisDevice();
    },
    onSuccess: () => {
      setMine(thisDeviceId());
      void qc.invalidateQueries({ queryKey: pushDevicesKey });
    },
  });
  const test = useMutation({ mutationFn: sendTestPush });

  const list = devices.data ?? [];
  const registered = !!mine && list.some((d) => d.id === mine);
  const noKey = vapid.data === null;
  const blockedText = support === 'granted' || support === 'default' ? null : SUPPORT_TEXT[support];
  const blocked = blockedText !== null;

  return (
    <Tile
      title={t('push')}
      icon="bell"
      count={devices.data ? plural(list.length, t('deviceOne'), t('deviceMany')) : undefined}
      flush
    >
      <div className="app-pad app-stack">
        {blockedText ? (
          <Alert tone="warn" title={t('pushImpossible')}>
            {blockedText}
          </Alert>
        ) : noKey ? (
          <Alert tone="warn" title={t('pushNotSetUp')}>
            {t('noVapid')}
          </Alert>
        ) : registered ? (
          <p className="app-text">{t('pushOn')}</p>
        ) : (
          <p className="app-text">{t('pushText')}</p>
        )}
        {enable.error ? <FormError title={pushErrorText(enable.error)} /> : null}
        {test.isSuccess ? (
          <Alert
            tone="ok"
            title={t('testSentTo', { devices: plural(test.data, t('deviceOne'), t('deviceMany')) })}
          >
            {test.data === 0 ? t('noDevice') : undefined}
          </Alert>
        ) : null}
        {test.error ? <FormError title={errorText(test.error)} /> : null}
        <div className="hz-form-actions">
          <Button onClick={() => test.mutate()} disabled={test.isPending || list.length === 0}>
            {t('sendTest')}
          </Button>
          {registered ? null : (
            <Button
              variant="primary"
              icon="bell"
              onClick={() => enable.mutate()}
              disabled={blocked || noKey || vapid.isPending || enable.isPending}
            >
              {t('enablePush')}
            </Button>
          )}
        </div>
      </div>
      {devices.isError ? (
        <div className="app-pad">
          <FormError title={errorText(devices.error)} />
        </div>
      ) : null}
      {list.map((d) => (
        <div className="hz-row" key={d.id} data-testid="push-device">
          <div className="hz-row-main">
            <span className="hz-row-name">{d.label || d.endpointHost}</span>
            <span className="hz-row-sub">
              {t('deviceSince', {
                host: d.endpointHost,
                when: formatDateTime(new Date(d.createdAt)),
              })}{' '}
              {d.lastOkAt
                ? t('lastDelivered', { ago: formatAgo(new Date(d.lastOkAt)) })
                : t('nothingDelivered')}
            </span>
          </div>
          <div className="hz-row-meta">
            {d.id === mine ? <Badge>{t('thisDevice')}</Badge> : null}
          </div>
          <div className="hz-row-actions">
            <Button
              size="sm"
              variant="ghost"
              aria-label={t('removeLabel', { name: d.label || d.endpointHost })}
              disabled={remove.isPending && remove.variables === d.id}
              onClick={() => remove.mutate(d.id)}
            >
              {t('remove')}
            </Button>
          </div>
        </div>
      ))}
      {remove.error ? (
        <div className="app-pad">
          <FormError title={errorText(remove.error)} />
        </div>
      ) : null}
    </Tile>
  );
}

/** SPEC 9: quiet hours, warn bundling, weekly report. */
export function NotifyTile(): ReactElement {
  const t = useT(settingsNotifyDict);
  const settings = useQuery({
    queryKey: notifySettingsKey,
    queryFn: ({ signal }) => fetchNotifySettings(signal),
  });
  return (
    <Tile title={t('notifications')} icon="alert">
      {settings.data ? (
        <NotifyFormBody settings={settings.data} />
      ) : settings.isError ? (
        <FormError title={errorText(settings.error)} />
      ) : (
        <p className="app-empty">{t('loadingSettings')}</p>
      )}
    </Tile>
  );
}

function NotifyFormBody({ settings }: { settings: NotifySettings }): ReactElement {
  const t = useT(settingsNotifyDict);
  const qc = useQueryClient();
  const [form, setForm] = useState<NotifyForm>(() => notifyToForm(settings));
  const [errors, setErrors] = useState<NotifyErrors>({});
  const [saved, setSaved] = useState(false);
  const save = useMutation({
    mutationFn: patchNotifySettings,
    onSuccess: (next) => {
      qc.setQueryData(notifySettingsKey, next);
      setForm(notifyToForm(next));
      setSaved(true);
    },
  });

  useEffect(() => {
    if (!saved) return;
    const timer = setTimeout(() => setSaved(false), 4000);
    return () => clearTimeout(timer);
  }, [saved]);

  function set<K extends keyof NotifyForm>(key: K, value: NotifyForm[K]): void {
    setForm((f) => ({ ...f, [key]: value }));
    setErrors((e) => ({ ...e, [key]: undefined }));
    setSaved(false);
  }

  function submit(e: FormEvent): void {
    e.preventDefault();
    const res = notifyFormToPatch(form);
    if (!res.ok) {
      setErrors(res.errors);
      return;
    }
    save.mutate(res.patch);
  }

  return (
    <form className="hz-form" onSubmit={submit} noValidate>
      <div className="app-form-row">
        <Field
          label={t('quietFrom')}
          mono
          inputMode="numeric"
          value={form.quietStart}
          onChange={(e) => set('quietStart', e.target.value)}
          placeholder="23:00"
          hint={t('quietHint')}
          error={errors.quietStart}
        />
        <Field
          label={t('quietTo')}
          mono
          inputMode="numeric"
          value={form.quietEnd}
          onChange={(e) => set('quietEnd', e.target.value)}
          placeholder="07:00"
          error={errors.quietEnd}
        />
      </div>
      <Field
        label={t('bundleLabel')}
        mono
        inputMode="numeric"
        value={form.warnBundleMinutes}
        onChange={(e) => set('warnBundleMinutes', e.target.value)}
        hint={t('bundleHint')}
        error={errors.warnBundleMinutes}
      />
      <Toggle
        label={t('weekly')}
        hint={t('weeklyHint')}
        checked={form.weeklyReport}
        onChange={(v) => set('weeklyReport', v)}
      />
      {save.error ? <FormError title={errorText(save.error)} /> : null}
      <div className="hz-form-actions">
        {saved ? (
          <span className="app-foot-text" role="status">
            {t('saved')}
          </span>
        ) : null}
        <Button type="submit" disabled={save.isPending}>
          {t('save')}
        </Button>
      </div>
    </form>
  );
}
