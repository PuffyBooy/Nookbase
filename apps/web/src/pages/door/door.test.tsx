import {
  DOOR_ANDROID_DEFAULTS,
  DOOR_SETTINGS_DEFAULTS,
  MODULE_DEFAULTS,
  type DoorEvent,
  type DoorState,
} from '@hz/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { beforeAll, describe, expect, it } from 'vitest';
import { resetLanguageForTests } from '../../i18n/lang.js';
import { authStateKey } from '../../lib/auth.js';
import {
  doorAndroidKey,
  doorEntityError,
  doorEventTitle,
  doorEventsKey,
  doorKey,
  doorSettingsKey,
  secondsLeft,
  wallDoorKey,
} from '../../lib/door.js';
import { setDisplayTimeZone } from '../../lib/format.js';
import { isModuleOn, modulesOfPath, visibleNavItems } from '../../lib/modules.js';
import { wallDevicesKey } from '../../lib/wall.js';
import { navItems } from '../../nav.js';
import { pageMeta } from '../../shell/pageMeta.js';
import { WallDoor } from '../wall/WallDoor.js';
import { DoorPage } from './DoorPage.js';

const AT = '2026-11-25T22:04:00.000Z';
const IMG = '1764108240000-AAAAAAAAAAAAAAAA';

function state(over: Partial<DoorState> = {}): DoorState {
  return {
    status: 'ready',
    ring: null,
    lastRingAt: null,
    lastOpenAt: null,
    opener: { kind: 'ha', entityId: 'lock.haustuer', label: 'Haustür', available: true },
    camera: false,
    ...over,
  };
}

function event(over: Partial<DoorEvent>): DoorEvent {
  return {
    id: 1,
    at: AT,
    kind: 'ring',
    source: null,
    device: null,
    reason: null,
    imageId: null,
    ...over,
  };
}

function html(el: ReactElement, seed: (qc: QueryClient) => void, path = '/door'): string {
  const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  qc.setQueryData(authStateKey, {
    setupRequired: false,
    authenticated: true,
    modules: { ...MODULE_DEFAULTS, homeassistant: true, door: true },
  });
  qc.setQueryData(doorSettingsKey, DOOR_SETTINGS_DEFAULTS);
  qc.setQueryData(wallDevicesKey, []);
  seed(qc);
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[path]}>{el}</MemoryRouter>
    </QueryClientProvider>,
  ).replace(/<!-- -->/g, '');
}

beforeAll(() => setDisplayTimeZone('Europe/Vienna'));

describe('module door', () => {
  it('is off by default and owns /door', () => {
    expect(isModuleOn(MODULE_DEFAULTS, 'door')).toBe(false);
    expect(modulesOfPath('/door')).toEqual(['door']);
    const ids = (on: boolean) =>
      visibleNavItems(navItems, { ...MODULE_DEFAULTS, door: on }).map((i) => i.id);
    expect(ids(false)).not.toContain('door');
    expect(ids(true)).toContain('door');
    expect(pageMeta('/door', { modules: MODULE_DEFAULTS }).title.rest).toBe(
      'Tür und Gegensprechanlage ist ausgeschaltet.',
    );
  });
});

describe('DoorPage', () => {
  it('shows the ring with image and the open button, and the history with images', () => {
    const out = html(<DoorPage />, (qc) => {
      qc.setQueryData(
        doorKey,
        state({
          ring: { at: AT, imageId: IMG, until: new Date(Date.now() + 30_000).toISOString() },
          lastRingAt: AT,
        }),
      );
      qc.setQueryData(doorEventsKey, [
        event({ id: 2, kind: 'open', source: 'wall', device: 'Tablet Flur' }),
        event({ id: 1, imageId: IMG }),
      ]);
    });
    expect(out).toContain('data-testid="door-ring"');
    expect(out).toContain(`src="/api/door/images/${IMG}"`);
    expect(out).toContain('Tür öffnen');
    expect(out).toContain('Geöffnet (Wand: Tablet Flur)');
    expect(out).toContain('23:04');
    expect(out).toContain('Wandgeräte dürfen öffnen');
  });

  it('without Home Assistant: a hint, no ring tile', () => {
    const out = html(<DoorPage />, (qc) => {
      qc.setQueryData(doorKey, state({ status: 'ha_off' }));
      qc.setQueryData(doorEventsKey, []);
    });
    expect(out).toContain('Home Assistant ist nicht verbunden.');
    expect(out).not.toContain('data-testid="door-ring"');
    expect(out).toContain('Noch nichts passiert.');
  });
});

describe('DoorPage with the Android app', () => {
  it('shows the Android tile and the Android settings, never the screen before asked', () => {
    const out = html(<DoorPage />, (qc) => {
      qc.setQueryData(doorKey, {
        ...state(),
        opener: {
          kind: 'android',
          entityId: DOOR_ANDROID_DEFAULTS.appPackage,
          label: 'Android-App',
          available: false,
        },
      });
      qc.setQueryData(doorEventsKey, []);
      qc.setQueryData(doorSettingsKey, {
        ...DOOR_SETTINGS_DEFAULTS,
        openerAndroid: DOOR_ANDROID_DEFAULTS,
      });
      qc.setQueryData(doorAndroidKey, {
        configured: true,
        connected: true,
        appInstalled: false,
        error: null,
      });
    });
    expect(out).toContain('data-testid="door-android"');
    expect(out).toContain('App fehlt');
    expect(out).toContain('APK / XAPK hochladen');
    expect(out).toContain('data-testid="door-android-settings"');
    expect(out).toContain('com.legrandgroup.c100x');
    expect(out).not.toContain('data-testid="door-android-screen"');
  });

  it('without the Android opener: no Android tile', () => {
    const out = html(<DoorPage />, (qc) => {
      qc.setQueryData(doorKey, state());
      qc.setQueryData(doorEventsKey, []);
    });
    expect(out).not.toContain('data-testid="door-android"');
    expect(out).not.toContain('data-testid="door-android-settings"');
  });
});

describe('WallDoor', () => {
  const ring = { at: AT, until: new Date(Date.now() + 30_000).toISOString(), image: true };

  it('shows the open button only on an allowed device', () => {
    const allowed = html(
      <WallDoor />,
      (qc) => qc.setQueryData(wallDoorKey, { ring, canOpen: true }),
      '/wall',
    );
    expect(allowed).toContain('data-testid="wall-door-open"');
    expect(allowed).toContain('/api/wall/door/image');
    const not = html(
      <WallDoor />,
      (qc) => qc.setQueryData(wallDoorKey, { ring, canOpen: false }),
      '/wall',
    );
    expect(not).toContain('data-testid="wall-door"');
    expect(not).not.toContain('data-testid="wall-door-open"');
    const none = html(
      <WallDoor />,
      (qc) => qc.setQueryData(wallDoorKey, { ring: null, canOpen: true }),
      '/wall',
    );
    expect(none).toBe('');
  });
});

describe('door texts', () => {
  it('checks entity fields like the core', () => {
    expect(doorEntityError('openerEntity', '')).toBeNull();
    expect(doorEntityError('openerEntity', 'lock.haustuer')).toBeNull();
    expect(doorEntityError('openerEntity', 'light.flur')).toMatch(/^Nur lock/);
    expect(doorEntityError('cameraEntity', 'camera.tuer')).toBeNull();
    expect(doorEntityError('ringEntity', 'switch.klingel')).not.toBeNull();
    expect(doorEntityError('announceEntity', 'input_text.tuer')).toBeNull();
    expect(doorEntityError('arrivalEntity', 'person.ich')).toBeNull();
  });

  it('names events and counts down', () => {
    expect(doorEventTitle(event({ kind: 'open', source: 'phone' }))).toBe('Geöffnet (Handy)');
    expect(doorEventTitle(event({ kind: 'open_failed', source: 'wall' }))).toBe(
      'Öffnen abgelehnt (Wand)',
    );
    expect(doorEventTitle(event({ kind: 'arrival' }))).toContain('Tür öffnen?');
    expect(secondsLeft('2026-11-25T22:05:00.000Z', new Date('2026-11-25T22:04:30.200Z'))).toBe(30);
    expect(secondsLeft('2026-11-25T22:05:00.000Z', new Date('2026-11-25T22:06:00.000Z'))).toBe(0);
  });
});

describe('English (M42)', () => {
  it('explains a wrong opener entity in English', () => {
    resetLanguageForTests('en');
    try {
      expect(doorEntityError('openerEntity', 'light.flur')).toMatch(/^Only lock/);
    } finally {
      resetLanguageForTests('de');
    }
  });
});
