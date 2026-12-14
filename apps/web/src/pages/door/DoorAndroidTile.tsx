import type { DoorAndroidInput } from '@hz/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type MouseEvent,
  type ReactElement,
} from 'react';
import { Button, Tile } from '@hz/ui';
import { shownError } from '../../components/ConfirmDialog.js';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import {
  androidCheck,
  androidInput,
  androidInstall,
  androidLaunch,
  androidPick,
  doorAndroidKey,
  doorKey,
  doorSettingsKey,
  fetchAndroidScreen,
  fetchDoorAndroid,
  fetchDoorSettings,
  saveDoorSettings,
} from '../../lib/door.js';
import { errorText } from '../../lib/errors.js';
import { useT } from '../../i18n/dict.js';
import { doorDict } from './i18n.js';

/** The screen refreshes this often while it is shown, for at most SCREEN_MAX_MS. */
const SCREEN_EVERY_MS = 3_000;
const SCREEN_MAX_MS = 10 * 60_000;

/**
 * The intercom app in a virtual Android (opener `openerAndroid`): status, APK upload and
 * a screen view to log in once and to pick the open button. Showing and touching the
 * screen needs step-up (api() asks for the code), like opening.
 */
export function DoorAndroidTile(): ReactElement {
  const t = useT(doorDict);
  const qc = useQueryClient();
  const status = useQuery({
    queryKey: doorAndroidKey,
    queryFn: ({ signal }) => fetchDoorAndroid(signal),
    refetchInterval: 30_000,
  });
  const [shown, setShown] = useState<number | null>(null);
  const [apkMsg, setApkMsg] = useState<string | null>(null);
  const install = useMutation({
    mutationFn: androidInstall,
    onSuccess: (r) => {
      setApkMsg(
        r.package
          ? t(r.adopted ? 'apkAdopted' : 'apkInstalledPkg', { pkg: r.package })
          : t('apkInstalled'),
      );
      void qc.invalidateQueries({ queryKey: doorAndroidKey });
      void qc.invalidateQueries({ queryKey: doorKey });
      void qc.invalidateQueries({ queryKey: doorSettingsKey });
    },
  });
  const st = status.data;
  const statusLabel = !st
    ? '…'
    : !st.connected
      ? t('aOffline')
      : st.appInstalled
        ? t('aReady')
        : t('aNoApp');
  return (
    <Tile
      span={4}
      title={t('aTitle')}
      icon="terminal"
      status={
        !st || !st.configured
          ? 'off'
          : st.connected && st.appInstalled
            ? 'ok'
            : st.connected
              ? 'warn'
              : 'crit'
      }
      statusLabel={statusLabel}
      actions={
        <Button
          size="sm"
          onClick={() => setShown((v) => (v === null ? Date.now() : null))}
          data-testid="door-android-screen-toggle"
        >
          {shown === null ? t('aShowScreen') : t('aHideScreen')}
        </Button>
      }
    >
      <div className="app-stack" data-testid="door-android">
        {st?.error ? <p className="app-text">{t(`aErr_${st.error}`)}</p> : null}
        {status.isError ? <FormError title={errorText(status.error)} /> : null}
        <ol className="app-howto">
          <li>{t('aHow1')}</li>
          <li>{t('aHow2')}</li>
          <li>{t('aHow3')}</li>
        </ol>
        <div className="hz-form-actions">
          <label className="hz-btn hz-btn-secondary hz-btn-sm app-file">
            <input
              type="file"
              accept=".apk,.xapk,.apks,application/vnd.android.package-archive"
              className="hz-sr"
              aria-label={t('apkUpload')}
              disabled={install.isPending}
              data-testid="door-android-apk"
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = '';
                setApkMsg(null);
                if (f) install.mutate(f);
              }}
            />
            <span>{install.isPending ? t('apkUploading') : t('apkUpload')}</span>
          </label>
        </div>
        {apkMsg ? <p className="app-text">{apkMsg}</p> : null}
        {shownError(install.error) ? <FormError title={shownError(install.error) ?? ''} /> : null}
        {shown !== null ? <Screen started={shown} onClose={() => setShown(null)} /> : null}
      </div>
    </Tile>
  );
}

function Screen({ started, onClose }: { started: number; onClose: () => void }): ReactElement {
  const t = useT(doorDict);
  const qc = useQueryClient();
  const [n, setN] = useState(0);
  const [picking, setPicking] = useState(false);
  const [picked, setPicked] = useState<string | null | undefined>(undefined);
  const [text, setText] = useState('');
  const [note, setNote] = useState<string | null>(null);
  const img = useRef<HTMLImageElement>(null);
  const screen = useQuery({
    queryKey: [...doorAndroidKey, 'screen', n],
    queryFn: ({ signal }) => fetchAndroidScreen(signal),
    refetchInterval: () => (Date.now() - started < SCREEN_MAX_MS ? SCREEN_EVERY_MS : false),
    retry: false,
  });
  // Stop after SCREEN_MAX_MS: the view closes itself.
  useEffect(() => {
    const id = setTimeout(onClose, SCREEN_MAX_MS);
    return () => clearTimeout(id);
  }, [onClose]);
  const refresh = (): void => {
    setTimeout(() => setN((x) => x + 1), 700);
  };
  const send = useMutation({
    mutationFn: async (input: DoorAndroidInput) => androidInput(input),
    onSuccess: refresh,
  });
  const launch = useMutation({
    mutationFn: androidLaunch,
    onSuccess: () => {
      // The core may have taken the installed app as the app package.
      void qc.invalidateQueries({ queryKey: doorSettingsKey });
      void qc.invalidateQueries({ queryKey: doorAndroidKey });
      refresh();
    },
  });
  const check = useMutation({
    mutationFn: androidCheck,
    onSuccess: (found) => setNote(found ? t('aCheckFound') : t('aCheckMissing')),
  });
  const pick = useMutation({
    mutationFn: ({ x, y }: { x: number; y: number }) => androidPick(x, y),
    onSuccess: (b) => {
      setPicking(false);
      setPicked(b);
    },
  });
  const settings = useQuery({
    queryKey: doorSettingsKey,
    queryFn: ({ signal }) => fetchDoorSettings(signal),
  });
  const save = useMutation({
    mutationFn: saveDoorSettings,
    onSuccess: (next) => {
      qc.setQueryData(doorSettingsKey, next);
      void qc.invalidateQueries({ queryKey: doorKey });
      setPicked(undefined);
      setNote(t('aSaved'));
    },
  });

  function takeButton(label: string, append: boolean): void {
    const s = settings.data;
    if (!s?.openerAndroid) return;
    const buttons = append ? [...s.openerAndroid.buttons, label].slice(-4) : [label];
    save.mutate({ ...s, openerAndroid: { ...s.openerAndroid, buttons } });
  }

  function click(e: MouseEvent<HTMLButtonElement>): void {
    const el = img.current;
    const sc = screen.data;
    if (!el || !sc) return;
    const r = el.getBoundingClientRect();
    const x = Math.round(((e.clientX - r.left) / r.width) * sc.width);
    const y = Math.round(((e.clientY - r.top) / r.height) * sc.height);
    if (x < 0 || y < 0 || x >= sc.width || y >= sc.height) return;
    setNote(null);
    if (picking) pick.mutate({ x, y });
    else send.mutate({ kind: 'tap', x, y });
  }

  function submitText(e: FormEvent): void {
    e.preventDefault();
    if (!/^[\x20-\x7e]{1,200}$/.test(text)) {
      setNote(t('aTextAscii'));
      return;
    }
    send.mutate({ kind: 'text', text });
    setText('');
  }

  const err =
    shownError(send.error) ??
    shownError(launch.error) ??
    shownError(check.error) ??
    shownError(pick.error) ??
    shownError(save.error) ??
    (screen.isError ? errorText(screen.error) : null);
  return (
    <div className="app-stack" data-testid="door-android-screen">
      <p className="app-text">{picking ? t('aPickHint') : t('aScreenHint')}</p>
      <div className="app-android">
        {screen.data ? (
          <button
            type="button"
            className="app-android-screen"
            onClick={click}
            aria-label={picking ? t('aPickLabel') : t('aTapLabel')}
          >
            <img ref={img} src={screen.data.src} alt={t('aScreenAlt')} />
          </button>
        ) : (
          <p className="app-empty">{screen.isError ? t('aNoScreen') : t('aLoadingScreen')}</p>
        )}
        <div className="app-stack">
          <div className="hz-form-actions app-android-keys">
            <Button size="sm" onClick={() => send.mutate({ kind: 'key', key: 'back' })}>
              {t('aBack')}
            </Button>
            <Button size="sm" onClick={() => send.mutate({ kind: 'key', key: 'home' })}>
              {t('aHome')}
            </Button>
            <Button size="sm" onClick={() => launch.mutate()} data-testid="door-android-launch">
              {t('aLaunch')}
            </Button>
            <Button
              size="sm"
              onClick={() => {
                // Swipe up from the bottom: the app drawer of the launcher.
                const sc = screen.data;
                if (!sc) return;
                const x = Math.round(sc.width / 2);
                send.mutate({
                  kind: 'swipe',
                  x1: x,
                  y1: Math.round(sc.height * 0.92),
                  x2: x,
                  y2: Math.round(sc.height * 0.25),
                });
              }}
            >
              {t('aDrawer')}
            </Button>
            <Button size="sm" onClick={() => send.mutate({ kind: 'key', key: 'recents' })}>
              {t('aRecents')}
            </Button>
            <Button size="sm" onClick={() => setN((x) => x + 1)}>
              {t('reload')}
            </Button>
          </div>
          <form className="app-stack" onSubmit={submitText} noValidate>
            <Field
              label={t('aText')}
              type="password"
              autoComplete="off"
              spellCheck={false}
              maxLength={200}
              value={text}
              onChange={(e) => setText(e.target.value)}
              hint={t('aTextHint')}
            />
            <div className="hz-form-actions">
              <Button type="submit" size="sm" disabled={text === ''}>
                {t('aTextSend')}
              </Button>
              <Button size="sm" onClick={() => send.mutate({ kind: 'key', key: 'enter' })}>
                {t('aEnter')}
              </Button>
              <Button size="sm" onClick={() => send.mutate({ kind: 'key', key: 'delete' })}>
                {t('aDelete')}
              </Button>
            </div>
          </form>
          <div className="app-stack">
            <h3 className="hz-label">{t('aButtonsTitle')}</h3>
            <p className="app-text">
              {settings.data?.openerAndroid ? settings.data.openerAndroid.buttons.join(' → ') : '…'}
            </p>
            <div className="hz-form-actions">
              <Button
                size="sm"
                onClick={() => {
                  setPicking((p) => !p);
                  setPicked(undefined);
                }}
                data-testid="door-android-pick"
              >
                {picking ? t('aPickCancel') : t('aPick')}
              </Button>
              <Button size="sm" onClick={() => check.mutate()}>
                {t('aCheck')}
              </Button>
            </div>
            {picked === null ? <p className="app-text">{t('aPickNothing')}</p> : null}
            {typeof picked === 'string' ? (
              <div className="app-stack">
                <p className="app-text">{t('aPicked', { label: picked })}</p>
                <div className="hz-form-actions">
                  <Button size="sm" onClick={() => takeButton(picked, false)}>
                    {t('aUseOnly')}
                  </Button>
                  <Button size="sm" onClick={() => takeButton(picked, true)}>
                    {t('aUseNext')}
                  </Button>
                  <Button
                    size="sm"
                    onClick={() => takeButton(`slide:${picked}`.slice(0, 80), false)}
                    data-testid="door-android-slide"
                  >
                    {t('aUseSlide')}
                  </Button>
                </div>
              </div>
            ) : null}
          </div>
          {note ? <p className="app-text">{note}</p> : null}
          {err ? <FormError title={err} /> : null}
        </div>
      </div>
    </div>
  );
}
