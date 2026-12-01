import { PEM_KEY_BEGIN, PEM_KEY_END } from '@hz/shared';
import type { AppParam, AppTemplateDetail, AppTemplateSummary, InstalledApp } from '@hz/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { server } from '../test-fixtures.js';
import { ApiError, configureApi } from './api.js';
import { errorText } from './errors.js';
import {
  appErrorText,
  autoValues,
  bestServer,
  movedPortsText,
  needsAnswer,
  onlyPortProblems,
  plainProblem,
  refreshAuto,
  withFreePorts,
  appStatus,
  appStatusText,
  appsSentence,
  buildParamsUpdate,
  checkParam,
  draftToInstall,
  draftToTemplate,
  emptyTemplateDraft,
  groupTemplates,
  paramDefaults,
  paramsToForm,
  passwordHint,
  portsText,
  removeApp,
  serverChoice,
  suggestAppId,
  templateToDraft,
  updateAppParams,
} from './apps.js';

afterEach(() => vi.unstubAllGlobals());

function summary(over: Partial<AppTemplateSummary> = {}): AppTemplateSummary {
  return {
    id: 'jellyfin',
    source: 'builtin',
    name: 'Jellyfin',
    description: 'Filme und Serien streamen',
    category: 'medien',
    version: '10.10.3',
    arch: ['amd64', 'arm64'],
    minRamMb: 512,
    installed: 0,
    keywords: [],
    related: [],
    exceptions: [],
    added: null,
    rank: 0,
    catalog: null,
    blocked: null,
    ...over,
  };
}

const tpl: AppTemplateDetail = {
  source: 'builtin',
  compose: 'services: {}',
  meta: {
    id: 'vaultwarden',
    name: 'Vaultwarden',
    description: 'Passwort-Manager',
    category: 'sicherheit',
    version: '1.32.5',
    arch: ['amd64'],
    minRamMb: 64,
    hints: [],
    keywords: [],
    steps: [],
    related: [],
    exceptions: [],
    params: [
      {
        type: 'port',
        key: 'WEB_PORT',
        label: 'Web-Port',
        default: 8081,
        protocol: 'tcp',
        web: true,
      },
      { type: 'password', key: 'ADMIN_TOKEN', label: 'Admin-Token', generate: true, minLength: 12 },
      { type: 'bool', key: 'SIGNUPS', label: 'Registrierung offen', default: false },
      {
        type: 'select',
        key: 'LOG_LEVEL',
        label: 'Log',
        options: [
          { value: 'warn', label: 'Warnungen' },
          { value: 'info', label: 'Info' },
        ],
        default: 'warn',
      },
      { type: 'string', key: 'DOMAIN', label: 'Domain', required: false, pattern: '[a-z.]+' },
      { type: 'number', key: 'WORKERS', label: 'Worker', default: 2, min: 1, max: 8 },
    ],
  },
};

function app(over: Partial<InstalledApp> = {}): InstalledApp {
  return {
    https: [],
    importConfigs: null,
    id: 'app-00000001',
    appId: 'jellyfin',
    name: 'Jellyfin',
    serverId: 'srv-home0001',
    serverName: 'heimserver',
    templateId: 'jellyfin',
    source: 'builtin',
    templateName: 'Jellyfin',
    version: '10.10.3',
    bind: 'tailnet',
    ports: [{ port: 8096, protocol: 'tcp', label: 'Web' }],
    url: 'http://heimserver:8096',
    status: 'running',
    params: {},
    hasSecrets: false,
    containers: [{ name: 'jellyfin', state: 'running', health: 'healthy' }],
    createdAt: 1,
    updatedAt: 1,
    lastError: null,
    ...over,
  };
}

describe('catalog', () => {
  it('groups by category in the fixed order and searches', () => {
    const list = [
      summary(),
      summary({
        id: 'vaultwarden',
        name: 'Vaultwarden',
        category: 'sicherheit',
        description: 'Passwörter',
      }),
      summary({ id: 'navidrome', name: 'Navidrome', description: 'Musik' }),
    ];
    const groups = groupTemplates(list, '');
    expect(groups.map((g) => g.label)).toEqual(['Medien', 'Passwörter und Sicherheit']);
    expect(groups[0]?.templates.map((t) => t.name)).toEqual(['Jellyfin', 'Navidrome']);
    expect(groupTemplates(list, 'passw').map((g) => g.category)).toEqual(['sicherheit']);
    expect(groupTemplates(list, 'medien musik')[0]?.templates.map((t) => t.id)).toEqual([
      'navidrome',
    ]);
    expect(groupTemplates(list, 'nichts')).toEqual([]);
  });

  it('offers only servers with a fitting architecture', () => {
    expect(serverChoice(server({ name: 'pi', arch: 'aarch64' }), tpl.meta)).toMatchObject({
      label: 'pi · läuft nicht auf arm64',
      disabled: true,
    });
    expect(serverChoice(server({ name: 'heim', arch: 'x64' }), tpl.meta)).toMatchObject({
      label: 'heim · amd64',
      disabled: false,
    });
    expect(serverChoice(server({ name: 'alt', connected: false }), tpl.meta).disabled).toBe(true);
    expect(serverChoice(server({ name: 'neu', arch: null }), tpl.meta).disabled).toBe(false);
  });

  it('suggests a free folder name', () => {
    const apps = [app(), app({ appId: 'jellyfin-2' }), app({ serverId: 'other', appId: 'x' })];
    expect(suggestAppId('jellyfin', 'srv-home0001', apps)).toBe('jellyfin-3');
    expect(suggestAppId('jellyfin', 'other', apps)).toBe('jellyfin');
  });
});

describe('install form', () => {
  it('fills defaults and builds the request', () => {
    const params = paramDefaults(tpl.meta.params);
    expect(params).toEqual({
      WEB_PORT: '8081',
      ADMIN_TOKEN: '',
      SIGNUPS: false,
      LOG_LEVEL: 'warn',
      DOMAIN: '',
      WORKERS: '2',
    });
    const res = draftToInstall(
      { serverId: 'srv-1', appId: 'vaultwarden', name: ' Vaultwarden ', bind: 'tailnet', params },
      tpl,
    );
    expect(res).toEqual({
      ok: true,
      body: {
        templateId: 'vaultwarden',
        serverId: 'srv-1',
        appId: 'vaultwarden',
        name: 'Vaultwarden',
        bind: 'tailnet',
        // Empty password is generated by the core, empty optional string takes the default.
        params: { WEB_PORT: 8081, SIGNUPS: false, LOG_LEVEL: 'warn', WORKERS: 2 },
      },
    });
  });

  it('checks every parameter type', () => {
    const [port, pw, , select, str, num] = tpl.meta.params;
    if (!port || !pw || !select || !str || !num) throw new Error('fixture');
    expect(checkParam(port, '80').error).toBe('1024 bis 65535');
    expect(checkParam(pw, 'kurz').error).toBe('Mindestens 12 Zeichen.');
    expect(checkParam(pw, 'geheim$geheim1').error).toBe('Ohne $ und ohne Zeilenumbruch.');
    expect(checkParam(str, 'a\nb').error).toBe('Ohne $ und ohne Zeilenumbruch.');
    expect(checkParam(str, 'EXAMPLE').error).toBe('Format passt nicht.');
    expect(checkParam(str, 'vault.example.com')).toEqual({
      error: null,
      value: 'vault.example.com',
    });
    expect(checkParam(select, 'debug').error).toBe('Auswahl treffen.');
    expect(checkParam(num, '9').error).toBe('1 bis 8');
    const res = draftToInstall(
      { serverId: '', appId: 'Bad Name', name: '', bind: 'all', params: { WEB_PORT: 'x' } },
      tpl,
    );
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.errors.serverId).toBe('Server wählen.');
    expect(res.errors.appId).toContain('Kleinbuchstaben');
    expect(res.errors.name).toBe('1 bis 60 Zeichen.');
    expect(res.errors.params?.WEB_PORT).toBe('1024 bis 65535');
  });
});

describe('installed apps', () => {
  it('status with shape and text', () => {
    expect(appStatus(app())).toBe('ok');
    expect(appStatusText(app())).toBe('läuft');
    const sick = app({ containers: [{ name: 'jf', state: 'running', health: 'unhealthy' }] });
    expect(appStatus(sick)).toBe('warn');
    expect(appStatusText(sick)).toBe('läuft · 1 Container mit Problem');
    expect(appStatus(app({ status: 'stopped' }))).toBe('off');
    expect(appStatus(app({ status: 'installing' }))).toBe('busy');
    expect(appStatus(app({ status: 'error' }))).toBe('crit');
    expect(portsText(app().ports)).toBe('8096/tcp Web');
    expect(portsText([])).toBe('keine Ports');
    expect(appsSentence([app(), app({ id: 'b', name: 'Nextcloud', status: 'error' })])).toEqual({
      em: 'Nextcloud auf heimserver: Fehler',
      rest: ' · 1 von 2 Apps laufen',
    });
    expect(appsSentence([]).rest).toBe('Noch keine Apps installiert.');
  });

  it('error texts: own codes, the core message for an unsafe template', () => {
    const fallback = (e: unknown): string => errorText(e);
    expect(appErrorText(new ApiError(409, 'exists'), fallback)).toBe('Kennung schon vergeben.');
    expect(appErrorText(new ApiError(409, 'in_use'), fallback)).toContain('noch installiert');
    const unsafe = new ApiError(400, 'invalid_input', undefined, 'web: privileged ist verboten');
    expect(appErrorText(unsafe, fallback)).toBe('web: privileged ist verboten');
  });

  it('remove sends the typed name, delete flag and repeats after the code', async () => {
    const onStepUp = vi.fn(() => Promise.resolve(true));
    const reset = configureApi({ onStepUp });
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: false, error: 'step_up_required' }), {
          status: 403,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 202 }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      await removeApp('app-00000001', 'jellyfin', true);
    } finally {
      reset();
    }
    expect(onStepUp).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[1] ?? [];
    expect(url).toBe('/api/apps/app-00000001');
    expect(init?.method).toBe('DELETE');
    expect(init?.body).toBe(JSON.stringify({ confirmName: 'jellyfin', deleteData: true }));
  });
});

describe('template editor', () => {
  it('the example template is valid', () => {
    const d = {
      ...emptyTemplateDraft(),
      id: 'meine-app',
      name: 'Meine App',
      description: 'Test',
      version: '1.0',
    };
    const res = draftToTemplate(d);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.body.meta.params[0]).toMatchObject({ type: 'port', key: 'WEB_PORT', web: true });
    expect(
      templateToDraft({
        source: 'custom',
        meta: res.body.meta as AppTemplateDetail['meta'],
        compose: res.body.compose,
      }).id,
    ).toBe('meine-app');
  });

  it('shows German errors per field', () => {
    const res = draftToTemplate({
      ...emptyTemplateDraft(),
      id: 'Bad',
      name: '',
      description: '',
      amd64: false,
      arm64: false,
      minRamMb: '1',
      website: 'http://example.com',
      params: '[{ "type": "port", "key": "BIND", "label": "x", "default": 8080 }]',
      compose: '',
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.errors).toMatchObject({
      id: 'Kleinbuchstaben, Ziffern und -, 2 bis 40 Zeichen.',
      name: '1 bis 40 Zeichen.',
      description: '1 bis 300 Zeichen.',
      arch: 'Mindestens eine Architektur.',
      minRamMb: '16 bis 65536 MB.',
      website: 'https-Adresse, höchstens 200 Zeichen.',
      compose: 'compose.yml eintragen.',
    });
    expect(res.errors.params).toBe(
      'Parameter 1 (BIND): Schlüssel in GROSSBUCHSTABEN, nicht APP_ID, APP_DIR, BIND, TZ, PUID, PGID.',
    );
    const json = draftToTemplate({ ...emptyTemplateDraft(), params: '[{' });
    expect(!json.ok && json.errors.params).toBe('Kein gültiges JSON. Beispiel siehe Hinweis.');
    const dup = draftToTemplate({
      ...emptyTemplateDraft(),
      id: 'x1',
      name: 'x',
      description: 'x',
      params:
        '[{"type":"bool","key":"A","label":"a","default":true},{"type":"bool","key":"A","label":"b","default":false}]',
    });
    expect(!dup.ok && dup.errors.params).toBe('Jeder Schlüssel nur einmal.');
  });
});

describe('password parameters (length, maxLength, multiline, optional)', () => {
  const appKey: AppParam = {
    type: 'password',
    key: 'APP_KEY',
    label: 'App-Key',
    generate: true,
    minLength: 12,
    length: 32,
  };
  const token: AppParam = {
    type: 'password',
    key: 'FIREFLY_TOKEN',
    label: 'Firefly-Token',
    generate: false,
    minLength: 16,
    maxLength: 4096,
    optional: true,
  };
  const pem: AppParam = {
    type: 'password',
    key: 'EB_KEY',
    label: 'Enable-Banking-Schlüssel',
    generate: true,
    minLength: 8,
    maxLength: 8192,
    multiline: true,
    optional: true,
  };
  const required: AppParam = {
    type: 'password',
    key: 'DB_PASSWORD',
    label: 'DB',
    generate: false,
    minLength: 12,
  };

  it('checks exact length, max length, line breaks and empty values', () => {
    expect(checkParam(appKey, '')).toEqual({ error: null });
    expect(checkParam(appKey, 'a'.repeat(31)).error).toBe('Genau 32 Zeichen.');
    expect(checkParam(appKey, 'a'.repeat(32))).toEqual({ error: null, value: 'a'.repeat(32) });
    expect(checkParam(token, '')).toEqual({ error: null, value: '' });
    expect(checkParam(token, 'x'.repeat(4000)).error).toBeNull();
    expect(checkParam(token, 'x'.repeat(4097)).error).toBe('Höchstens 4096 Zeichen.');
    expect(checkParam(token, 'kurz').error).toBe('Mindestens 16 Zeichen.');
    expect(checkParam(token, 'a\nb'.repeat(10)).error).toBe('Ohne $ und ohne Zeilenumbruch.');
    expect(checkParam(required, '').error).toBe('Mindestens 12 Zeichen.');
    expect(checkParam(required, 'x'.repeat(201)).error).toBe('Höchstens 200 Zeichen.');
    const key = `${PEM_KEY_BEGIN}\nMIIEv QIBADANBg\n${PEM_KEY_END}\n`;
    expect(checkParam(pem, key)).toEqual({ error: null, value: key });
    expect(checkParam(pem, `${key}$x`).error).toBe('Ohne $.');
    expect(checkParam(pem, 'kein Schlüssel').error).toBe(
      'Privaten Schlüssel im PEM-Format einfügen (BEGIN PRIVATE KEY).',
    );
    expect(checkParam({ ...token, charset: 'base64url' }, `${'a'.repeat(16)}&x`).error).toBe(
      'Nur Buchstaben, Ziffern, - und _.',
    );
    // A pasted key is never generated: empty is only fine because it is optional.
    expect(checkParam(pem, '')).toEqual({ error: null, value: '' });
    expect(checkParam({ ...pem, optional: false }, '').error).toBe('Pflichtfeld.');
    // Installed app: empty keeps the stored value.
    expect(checkParam(token, '', { keepEmptyPassword: true })).toEqual({ error: null });
  });

  it('has hints per kind', () => {
    expect(passwordHint(appKey as Extract<AppParam, { type: 'password' }>)).toContain(
      'Genau 32 Zeichen.',
    );
    expect(passwordHint(pem as Extract<AppParam, { type: 'password' }>)).toContain('optional');
    expect(passwordHint(token as Extract<AppParam, { type: 'password' }>, true)).toContain(
      'bleibt unverändert',
    );
  });

  it('builds the params update: only changed values, ports never, passwords when typed', () => {
    const params: AppParam[] = [
      { type: 'port', key: 'WEB_PORT', label: 'Web', default: 8080, protocol: 'tcp', web: true },
      { type: 'string', key: 'TZ_NAME', label: 'Zone', required: false, default: 'Europe/Vienna' },
      { type: 'bool', key: 'IMPORT', label: 'Auto-Import', default: true },
      token,
      pem,
    ];
    const current = { WEB_PORT: 8080, TZ_NAME: 'Europe/Vienna', IMPORT: true };
    const form = paramsToForm(params, current);
    expect(form).toMatchObject({ TZ_NAME: 'Europe/Vienna', IMPORT: true, FIREFLY_TOKEN: '' });
    expect(buildParamsUpdate(params, current, form)).toEqual({ ok: true, body: null });
    const next = { ...form, WEB_PORT: '9999', IMPORT: false, FIREFLY_TOKEN: 't'.repeat(40) };
    expect(buildParamsUpdate(params, current, next)).toEqual({
      ok: true,
      body: { params: { IMPORT: false, FIREFLY_TOKEN: 't'.repeat(40) } },
    });
    expect(buildParamsUpdate(params, current, { ...form, FIREFLY_TOKEN: 'kurz' })).toEqual({
      ok: false,
      errors: { FIREFLY_TOKEN: 'Mindestens 16 Zeichen.' },
    });
    expect(buildParamsUpdate(params, current, { ...form, TZ_NAME: '' })).toEqual({
      ok: true,
      body: { params: { TZ_NAME: '' } },
    });
  });

  it('sends PUT /api/apps/:id/params', async () => {
    const fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: 'not_found' }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        }),
    );
    vi.stubGlobal('fetch', fetch);
    await expect(
      updateAppParams('app-00000001', { params: { FIREFLY_TOKEN: 'x'.repeat(20) } }),
    ).rejects.toBeInstanceOf(ApiError);
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/apps/app-00000001/params');
    expect(init.method).toBe('PUT');
    expect(JSON.parse(String(init.body))).toEqual({ params: { FIREFLY_TOKEN: 'x'.repeat(20) } });
  });

  it('shows the category Finanzen', () => {
    const groups = groupTemplates(
      [summary({ id: 'firefly-iii', name: 'Firefly III', category: 'finanzen' })],
      '',
    );
    expect(groups.map((g) => g.label)).toEqual(['Finanzen']);
    expect(groupTemplates([summary({ category: 'finanzen' })], 'finanzen')).toHaveLength(1);
  });
});

describe('install wizard helpers', () => {
  const url = {
    type: 'string' as const,
    key: 'APP_URL',
    label: 'Adresse',
    required: true,
    pattern: '^https?://[A-Za-z0-9.-]+(:[0-9]{1,5})?$',
  };
  const httpsOnly = { ...url, key: 'DOMAIN', pattern: '^https://[A-Za-z0-9.-]+$' };
  const web = {
    type: 'port' as const,
    key: 'WEB_PORT',
    label: 'Web',
    default: 8080,
    protocol: 'tcp' as const,
    web: true,
  };
  const trusted = {
    type: 'string' as const,
    key: 'TRUSTED_DOMAINS',
    label: 'Adressen',
    required: true,
    default: 'localhost',
  };

  it('bestServer: connected, right architecture, least RAM in use', () => {
    const tpl = { arch: ['amd64' as const] };
    const s = (id: string, over: Record<string, unknown>) => ({
      id,
      name: id,
      arch: 'x64',
      connected: true,
      ramPct: 50,
      ...over,
    });
    expect(
      bestServer(
        [
          s('a', { ramPct: 80 }),
          s('b', { ramPct: 20 }),
          s('c', { ramPct: 5, arch: 'aarch64' }),
          s('d', { ramPct: 1, connected: false }),
        ],
        tpl,
      ),
    ).toBe('b');
    expect(bestServer([s('d', { connected: false })], tpl)).toBe('');
  });

  it('autoValues: own address only where http:// is allowed, trusted domains', () => {
    const v = autoValues([url, httpsOnly, web, trusted], { WEB_PORT: '8095' }, '100.64.0.20');
    expect(v).toEqual({
      APP_URL: 'http://100.64.0.20:8095',
      TRUSTED_DOMAINS: 'localhost 100.64.0.20',
    });
    expect(autoValues([url, web], { WEB_PORT: '8095' }, null)).toEqual({});
    expect(autoValues([url, web], { WEB_PORT: '8095' }, 'fd7a::1')).toEqual({});
  });

  it('refreshAuto: follows server and port, keeps what the user typed', () => {
    const params = [url, web];
    const a = refreshAuto(params, {}, { APP_URL: '', WEB_PORT: '8080' }, null, '100.64.0.1');
    expect(a['APP_URL']).toBe('http://100.64.0.1:8080');
    const b = refreshAuto(params, a, { ...a, WEB_PORT: '9000' }, '100.64.0.1', '100.64.0.1');
    expect(b['APP_URL']).toBe('http://100.64.0.1:9000');
    const typed = { APP_URL: 'https://app.example.ts.net', WEB_PORT: '9000' };
    expect(refreshAuto(params, b, typed, '100.64.0.1', '100.64.0.2')['APP_URL']).toBe(
      'https://app.example.ts.net',
    );
    // A server without a known address drops the stale automatic one.
    expect(refreshAuto(params, b, { ...b }, '100.64.0.1', null)['APP_URL']).toBe('');
    // A moved port takes the address along.
    const moved = refreshAuto(
      params,
      b,
      withFreePorts(b, { WEB_PORT: 9001 }),
      '100.64.0.1',
      '100.64.0.1',
    );
    expect(moved['APP_URL']).toBe('http://100.64.0.1:9001');
  });

  it('needsAnswer: empty required text and passwords it cannot make up', () => {
    expect(needsAnswer(url, '')).toBe(true);
    expect(needsAnswer(url, 'http://x')).toBe(false);
    expect(needsAnswer(web, '8080')).toBe(false);
    const gen = { type: 'password' as const, key: 'K', label: 'K', generate: true, minLength: 12 };
    expect(needsAnswer(gen, '')).toBe(false);
    expect(needsAnswer({ ...gen, generate: false }, '')).toBe(true);
    expect(needsAnswer({ ...gen, generate: false, optional: true }, '')).toBe(false);
  });

  it('free ports: taken ones move, the note names old and new port', () => {
    expect(withFreePorts({ WEB_PORT: '8080', X: 'y' }, { WEB_PORT: 8081, NOPE: 1 })).toEqual({
      WEB_PORT: '8081',
      X: 'y',
    });
    expect(movedPortsText([web], { WEB_PORT: '8080' }, { WEB_PORT: 8081 })).toEqual([
      'Web: 8080 war schon belegt, nimmt jetzt 8081.',
    ]);
    expect(onlyPortProblems(['Port 8080/tcp ist auf dem Server belegt'])).toBe(true);
    expect(onlyPortProblems(['Port 8080/tcp ist auf dem Server belegt', 'Agent offline'])).toBe(
      false,
    );
    expect(onlyPortProblems([])).toBe(false);
  });

  it('plainProblem says what to do', () => {
    expect(plainProblem('Agent offline')).toContain('nicht mit der Zentrale verbunden');
    expect(plainProblem('Zu wenig RAM, 0,4 GB frei')).toContain('mehr freiem Speicher');
    expect(plainProblem('etwas anderes')).toBe('etwas anderes');
  });
});
