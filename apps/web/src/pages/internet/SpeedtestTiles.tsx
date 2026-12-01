import type { ServerSummary, SpeedtestResponse, SpeedtestSettings } from '@hz/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactElement } from 'react';
import { Alert, Button, Metric, Sparkline, StatusDot, Tile } from '@hz/ui';
import { shownError } from '../../components/ConfirmDialog.js';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import { SelectField, type SelectOption } from '../../components/SelectField.js';
import { isApiError } from '../../lib/api.js';
import { errorText } from '../../lib/errors.js';
import { formatBytes, formatPercent, formatWhen, plural } from '../../lib/format.js';
import {
  OOKLA_LICENSE_URLS,
  SPEEDTEST_INTERVALS,
  SPEEDTEST_RANGES,
  SPEEDTEST_SLOW_STREAK,
  downloadBars,
  engineFooter,
  engineName,
  formatMbps,
  formatMs,
  intervalLabel,
  isSlow,
  installOokla,
  mbpsParts,
  ooklaStatus,
  parseOoklaServerId,
  parseThreshold,
  resultSource,
  runSpeedtest,
  saveSpeedtestSettings,
  withdrawOokla,
  speedtestAllKey,
  trafficText,
  type SpeedtestDays,
} from '../../lib/speedtest.js';
import { tr, useT } from '../../i18n/dict.js';
import { internetDict } from './i18n.js';

const t = tr(internetDict);

const TABLE_ROWS = 10;

function runErrorText(err: unknown): string {
  if (isApiError(err, 'rate_limited')) {
    return t('lastMeasurementLessThan');
  }
  if (isApiError(err, 'busy')) return t('aMeasurementIsRunning');
  if (isApiError(err, 'conflict')) return err.hint ?? t('noServerChosenOr');
  return errorText(err);
}

/** Ø Download/Upload/Ping of the range, the download history as bars, "Jetzt messen". */
export function SpeedtestSummaryTile({
  data,
  days,
  onDays,
  now,
}: {
  data: SpeedtestResponse;
  days: SpeedtestDays;
  onDays: (d: SpeedtestDays) => void;
  now: Date;
}): ReactElement {
  const t = useT(internetDict);
  const qc = useQueryClient();
  const run = useMutation({
    mutationFn: runSpeedtest,
    onSettled: () => void qc.invalidateQueries({ queryKey: speedtestAllKey }),
  });
  const s = data.summary;
  const down = mbpsParts(s.avgDownMbps);
  const up = mbpsParts(s.avgUpMbps);
  const bars = downloadBars(data.results);
  const upBars = downloadBars(data.results, (r) => r.uploadMbps);
  const noServer = !data.settings.serverId;
  const running = data.running || run.isPending;
  const err = shownError(run.error, runErrorText);

  return (
    <Tile
      title={t('speedTest')}
      icon="wifi"
      count={plural(s.count, t('measurement'), t('measurements'))}
      span={2}
      actions={
        <div className="app-range" role="group" aria-label={t('period')}>
          {SPEEDTEST_RANGES.map((r) => (
            <Button
              key={r}
              size="sm"
              variant={r === days ? 'secondary' : 'ghost'}
              aria-pressed={r === days}
              onClick={() => onDays(r)}
            >
              {t('days', { r })}
            </Button>
          ))}
        </div>
      }
      footer={
        <span className="app-foot-text">
          {engineFooter(data)} ·{' '}
          {data.nextRunAt
            ? t('nextMeasurement', { when: formatWhen(new Date(data.nextRunAt), now) })
            : t('noMeasurementPlanned')}
        </span>
      }
    >
      <div className="hz-form">
        <div className="app-metrics">
          <Metric label={t('download')} value={down.value} unit={down.unit} />
          <Metric label={t('upload')} value={up.value} unit={up.unit} />
          <Metric
            label={t('ping')}
            value={s.avgLatencyMs == null ? '—' : formatMs(s.avgLatencyMs).replace(' ms', '')}
            unit={s.avgLatencyMs == null ? undefined : 'ms'}
          />
        </div>
        {bars.length >= 2 ? (
          <div className="app-stats-hours">
            <span className="hz-label">Download</span>
            <Sparkline data={bars} width={280} height={36} tone="info" />
            <span className="hz-label">Upload</span>
            <Sparkline data={upBars} width={280} height={24} tone="muted" />
            <span className="hz-sr">
              {t('downloadBetweenAndIn', {
                mbps: formatMbps(s.minDownMbps),
                mbps2: formatMbps(s.maxDownMbps),
                days,
              })}
            </span>
          </div>
        ) : (
          <p className="app-empty">
            {noServer ? t('noServerChosenYet') : t('tooFewMeasurementsFor')}
          </p>
        )}
        {s.slowShare != null ? (
          <p className="app-text">
            {t('ofTheMeasurementsBelow', { percent: formatPercent(s.slowShare * 100) })}
          </p>
        ) : null}
        {err ? <FormError title={err} /> : null}
        <div className="hz-form-actions">
          <Button
            variant="primary"
            icon="play"
            disabled={running || noServer}
            onClick={() => run.mutate()}
          >
            {running ? t('measuring') : t('measureNow')}
          </Button>
        </div>
      </div>
    </Tile>
  );
}

interface Draft {
  serverId: string;
  intervalHours: string;
  maxMb: string;
  minDown: string;
  minUp: string;
  engine: string;
  ooklaServerId: string;
}

function toDraft(s: SpeedtestSettings): Draft {
  return {
    serverId: s.serverId ?? '',
    intervalHours: String(s.intervalHours),
    maxMb: String(s.maxMb),
    minDown: s.minDownMbps == null ? '' : String(s.minDownMbps).replace('.', ','),
    minUp: s.minUpMbps == null ? '' : String(s.minUpMbps).replace('.', ','),
    engine: s.engine,
    ooklaServerId: s.ooklaServerId == null ? '' : String(s.ooklaServerId),
  };
}

/** Which server measures, how often, how much data, and the thresholds. */
export function SpeedtestSettingsTile({
  data,
  servers,
}: {
  data: SpeedtestResponse;
  servers: readonly ServerSummary[];
}): ReactElement {
  const t = useT(internetDict);
  const qc = useQueryClient();
  const [edited, setEdited] = useState<Draft | null>(null);
  const [errors, setErrors] = useState<Partial<Record<keyof Draft, string>>>({});
  const d = edited ?? toDraft(data.settings);
  const save = useMutation({
    mutationFn: saveSpeedtestSettings,
    onSuccess: () => {
      setEdited(null);
      void qc.invalidateQueries({ queryKey: speedtestAllKey });
    },
  });
  const set = (key: keyof Draft, value: string): void => {
    setEdited({ ...d, [key]: value });
    setErrors((e) => ({ ...e, [key]: undefined }));
    save.reset();
  };

  const maxMbNum = Number(d.maxMb);
  const interval = Number(d.intervalHours) as SpeedtestSettings['intervalHours'];
  const traffic =
    Number.isInteger(maxMbNum) && maxMbNum >= 10 && maxMbNum <= 1024
      ? trafficText({ maxMb: maxMbNum, intervalHours: interval })
      : null;

  function submit(e: FormEvent): void {
    e.preventDefault();
    const errs: Partial<Record<keyof Draft, string>> = {};
    const mb = Number(d.maxMb);
    if (!Number.isInteger(mb) || mb < 10 || mb > 1024) errs.maxMb = '10 bis 1024 MB';
    const down = parseThreshold(d.minDown);
    const up = parseThreshold(d.minUp);
    if (!down.ok) errs.minDown = t('numberInMbitS');
    if (!up.ok) errs.minUp = t('numberInMbitS');
    const ooklaId = parseOoklaServerId(d.ooklaServerId);
    if (!ooklaId.ok) errs.ooklaServerId = t('wholeNumberOoklaServer');
    if (Object.keys(errs).length || !down.ok || !up.ok || !ooklaId.ok) {
      setErrors(errs);
      return;
    }
    save.mutate({
      serverId: d.serverId || null,
      intervalHours: interval,
      maxMb: mb,
      minDownMbps: down.value,
      minUpMbps: up.value,
      engine: d.engine === 'cloudflare' ? 'cloudflare' : 'ookla',
      ooklaServerId: ooklaId.value,
    });
  }

  const serverOptions: SelectOption[] = [
    { value: '', label: t('noServerSpeedTest') },
    ...servers.map((s) => ({ value: s.id, label: s.connected ? s.name : `${s.name} · offline` })),
  ];
  const engineOptions: SelectOption[] = (['ookla', 'cloudflare'] as const).map((e) => ({
    value: e,
    label: e === 'ookla' ? `${engineName(e)} (speedtest.net)` : `${engineName(e)} (eingebaut)`,
  }));
  const intervalOptions: SelectOption[] = SPEEDTEST_INTERVALS.map((h) => ({
    value: String(h),
    label: intervalLabel(h),
  }));

  return (
    <Tile title={t('measurement2')} icon="wifi" span={2}>
      <form className="hz-form" onSubmit={submit} noValidate>
        <div className="app-fields">
          <SelectField
            label={t('measuringServer')}
            value={d.serverId}
            options={serverOptions}
            onChange={(e) => set('serverId', e.target.value)}
            hint={t('usuallyTheHomeServer')}
          />
          <SelectField
            label={t('interval')}
            value={d.intervalHours}
            options={intervalOptions}
            onChange={(e) => set('intervalHours', e.target.value)}
          />
          <SelectField
            label={t('measureWith')}
            value={d.engine}
            options={engineOptions}
            onChange={(e) => set('engine', e.target.value)}
            hint={t('ooklaOnlyMeasuresOnce')}
          />
          <Field
            label={t('ooklaServerIdOptional')}
            mono
            inputMode="numeric"
            value={d.ooklaServerId}
            onChange={(e) => set('ooklaServerId', e.target.value)}
            placeholder={t('emptyNearestServer')}
            error={errors.ooklaServerId}
          />
          <Field
            label={t('dataPerDirectionIn')}
            mono
            inputMode="numeric"
            value={d.maxMb}
            onChange={(e) => set('maxMb', e.target.value)}
            error={errors.maxMb}
            hint={t('moreDataMeasuresFast')}
          />
          <div />
          <Field
            label={t('downloadAtLeastMbit')}
            mono
            inputMode="decimal"
            value={d.minDown}
            onChange={(e) => set('minDown', e.target.value)}
            placeholder={t('emptyNoAlert')}
            error={errors.minDown}
          />
          <Field
            label={t('uploadAtLeastMbit')}
            mono
            inputMode="decimal"
            value={d.minUp}
            onChange={(e) => set('minUp', e.target.value)}
            placeholder={t('emptyNoAlert')}
            error={errors.minUp}
          />
        </div>
        {traffic ? (
          <Alert tone="info" title={t('usesDataVolume')}>
            {t('cloudflareOoklaHasNo', { traffic })}
          </Alert>
        ) : null}
        <p className="app-text">{t('alertAfterSlowMeasurements', { SPEEDTEST_SLOW_STREAK })}</p>
        {shownError(save.error) ? <FormError title={shownError(save.error) ?? ''} /> : null}
        {save.isSuccess && !edited ? <Alert tone="ok" title={t('saved')} /> : null}
        <div className="hz-form-actions">
          <Button type="submit" disabled={save.isPending || !edited}>
            {save.isPending ? t('saving') : t('save')}
          </Button>
        </div>
      </form>
    </Tile>
  );
}

/**
 * Ookla Speedtest CLI: license links, acceptance (both terms, step-up) and install on
 * the chosen server. The CLI is never part of the image; the server downloads it from
 * install.speedtest.net and checks it against a pinned SHA-256.
 */
export function SpeedtestOoklaTile({
  data,
  servers,
  now,
}: {
  data: SpeedtestResponse;
  servers: readonly ServerSummary[];
  now: Date;
}): ReactElement {
  const t = useT(internetDict);
  const qc = useQueryClient();
  const [license, setLicense] = useState(false);
  const [gdpr, setGdpr] = useState(false);
  const done = (): void => void qc.invalidateQueries({ queryKey: speedtestAllKey });
  const install = useMutation({ mutationFn: installOokla, onSettled: done });
  const withdraw = useMutation({ mutationFn: withdrawOokla, onSettled: done });
  const s = data.settings;
  const status = ooklaStatus(s, servers, now);
  const noServer = !s.serverId;
  const installing = install.isPending || data.installing;
  const busy = installing || data.running;
  const err = shownError(install.error) ?? shownError(withdraw.error);
  const accepted = s.ookla.acceptedAt !== null;
  const label = installing ? t('installing') : accepted ? t('reinstall') : t('acceptAndInstall');

  return (
    <Tile title="Ookla Speedtest" icon="lock" span={2}>
      <div className="hz-form">
        <Alert tone={status.tone} title={status.text} />
        <p className="app-text">{t('theOfficialSpeedtestCli')}</p>
        <ul className="app-text">
          <li>
            <a href={OOKLA_LICENSE_URLS.eula} target="_blank" rel="noopener noreferrer">
              {t('ooklaLicenceEula')}
            </a>
          </li>
          <li>
            <a href={OOKLA_LICENSE_URLS.terms} target="_blank" rel="noopener noreferrer">
              {t('termsOfUse')}
            </a>
          </li>
          <li>
            <a href={OOKLA_LICENSE_URLS.privacy} target="_blank" rel="noopener noreferrer">
              {t('privacyGdpr')}
            </a>
          </li>
        </ul>
        <div className="app-rows">
          <label className="app-check app-check-line">
            <input
              type="checkbox"
              checked={license}
              onChange={(e) => setLicense(e.target.checked)}
            />
            <span>{t('acceptTheOoklaLicence')}</span>
          </label>
          <label className="app-check app-check-line">
            <input type="checkbox" checked={gdpr} onChange={(e) => setGdpr(e.target.checked)} />
            <span>{t('acceptThePrivacyTerms')}</span>
          </label>
        </div>
        {noServer ? <p className="app-text">{t('chooseTheMeasuringServer')}</p> : null}
        {err ? <FormError title={err} /> : null}
        {withdraw.data && !withdraw.data.removed ? (
          <Alert tone="warn" title={t('consentWithdrawnTheCli')}>
            {t('theServerWasNot')}
          </Alert>
        ) : null}
        <div className="hz-form-actions">
          <Button disabled={!license || !gdpr || busy || noServer} onClick={() => install.mutate()}>
            {label}
          </Button>
          {accepted ? (
            <Button
              variant="ghost"
              disabled={withdraw.isPending || busy}
              onClick={() => withdraw.mutate()}
            >
              {t('withdrawConsent')}
            </Button>
          ) : null}
        </div>
      </div>
    </Tile>
  );
}

/** The last measurements, newest first. */
export function SpeedtestTableTile({
  data,
  now,
}: {
  data: SpeedtestResponse;
  now: Date;
}): ReactElement {
  const t = useT(internetDict);
  const rows = [...data.results].sort((a, b) => b.at - a.at).slice(0, TABLE_ROWS);
  return (
    <Tile title={t('latestMeasurements')} icon="wifi" count={String(data.results.length)} span={4}>
      {rows.length === 0 ? (
        <p className="app-empty">{t('noMeasurementYet')}</p>
      ) : (
        <div className="app-scroll-x">
          <table className="app-table app-table-cols" aria-label={t('latestMeasurements')}>
            <thead>
              <tr>
                <th scope="col">{t('time')}</th>
                <th scope="col">{t('status')}</th>
                <th scope="col">Download</th>
                <th scope="col">Upload</th>
                <th scope="col">Ping</th>
                <th scope="col">Jitter</th>
                <th scope="col">{t('data')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const slow = isSlow(r, data.settings);
                return (
                  <tr key={r.id} data-testid="speedtest-row">
                    <th scope="row">
                      {formatWhen(new Date(r.at), now)}
                      <small>{resultSource(r)}</small>
                    </th>
                    <td>
                      <StatusDot
                        status={!r.ok ? 'crit' : slow ? 'warn' : 'ok'}
                        label={!r.ok ? 'FAIL' : slow ? 'SLOW' : 'OK'}
                      />
                      {!r.ok && r.error ? <small className="app-cell-note">{r.error}</small> : null}
                    </td>
                    <td>{formatMbps(r.downloadMbps)}</td>
                    <td>{formatMbps(r.uploadMbps)}</td>
                    <td>{formatMs(r.latencyMs)}</td>
                    <td>{formatMs(r.jitterMs)}</td>
                    <td>{formatBytes(r.bytes)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Tile>
  );
}
