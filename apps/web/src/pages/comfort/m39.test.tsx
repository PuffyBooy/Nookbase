import type { NewDevice, ProblemsResponse, TidyPreviewResponse } from '@hz/shared';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import {
  EMPTY_SELECTION,
  problemsSummary,
  selectionBytes,
  selectionCount,
  selectionRequest,
  toggleIn,
  withServer,
} from '../../lib/comfort.js';
import { staticActions } from '../../shell/CommandPalette.js';
import { CleanupPage, TidyChoice } from './CleanupPage.js';
import { NewDevicesView } from './NewDevicesTile.js';
import { ProblemsView } from './ProblemsPage.js';
import {
  RELEASE_STEPS,
  STACK_STEPS,
  StepList,
  SYSTEM_STEPS,
  stacksOf,
} from './UpdateAssistantPage.js';

const noop = (): void => undefined;
const html = (el: ReactElement): string =>
  renderToStaticMarkup(<MemoryRouter>{el}</MemoryRouter>).replace(/<!-- -->/g, '');

const problems: ProblemsResponse = {
  problems: [
    {
      id: 'server:srv-aaaaaaaa:offline',
      kind: 'server_offline',
      level: 'crit',
      title: 'pi offline',
      serverId: 'srv-aaaaaaaa',
      serverName: 'pi',
      why: 'Offline seit 12:00. Der Agent meldet sich nicht mehr.',
      nextStep: 'Strom und Netzwerk prüfen.',
      href: '/servers/srv-aaaaaaaa',
      hrefLabel: 'Server ansehen',
      alertId: 'alert-aaaaaaaa',
      since: '2026-11-30T11:00:00.000Z',
    },
    {
      id: 'server:srv-aaaaaaaa:disk',
      kind: 'disk',
      level: 'warn',
      title: 'Platte auf pi fast voll',
      serverId: 'srv-aaaaaaaa',
      serverName: 'pi',
      why: 'Platte zu 88 % voll.',
      nextStep: 'Aufräumen.',
      href: '/cleanup?server=srv-aaaaaaaa',
      hrefLabel: 'Aufräumen',
      alertId: null,
      since: null,
    },
  ],
  counts: { crit: 1, warn: 1 },
  ai: false,
  checkedAt: '2026-11-30T12:00:00.000Z',
};

describe('Was ist kaputt?', () => {
  it('shows every problem with shape and text, explanation, next step and link', () => {
    const out = html(
      <ProblemsView
        data={problems}
        scope={null}
        onWhy={noop}
        canExplain={(p) => p.alertId !== null}
      />,
    );
    expect(out).toContain('1 kritisch, 1 Warnung');
    expect(out).toContain('Offline seit 12:00');
    expect(out).toContain('Nächster Schritt: Aufräumen.');
    expect(out).toContain('href="/cleanup?server=srv-aaaaaaaa"');
    // Status with text, never colour only.
    expect(out).toMatch(/DOWN/);
    expect(out).toMatch(/WARN/);
    // "Warum?" only where an alert is behind the entry.
    expect(out.match(/Warum\?/g)).toHaveLength(1);
  });

  it('all fine', () => {
    const out = html(
      <ProblemsView
        data={{ ...problems, problems: [], counts: { crit: 0, warn: 0 } }}
        scope="pi"
        onWhy={noop}
        canExplain={() => false}
      />,
    );
    expect(out).toContain('Alles in Ordnung.');
    expect(problemsSummary({ counts: { crit: 0, warn: 2 } })).toBe('2 Warnungen');
  });
});

describe('Neues Gerät erkannt', () => {
  const dev = (over: Partial<NewDevice>): NewDevice => ({
    id: 'a'.repeat(16),
    source: 'fritzbox',
    name: 'drucker',
    detail: 'WLAN',
    ip: '192.168.178.20',
    firstSeenAt: '2026-11-30T11:00:00.000Z',
    enrollable: true,
    ...over,
  });
  it('offers Anbinden for computers and HA settings for HA devices', () => {
    const out = html(
      <NewDevicesView
        devices={[
          dev({}),
          dev({
            id: 'b'.repeat(16),
            source: 'homeassistant',
            name: 'Flur',
            enrollable: false,
            ip: null,
          }),
        ]}
        pending={false}
        error={null}
        onEnroll={noop}
        onDismiss={noop}
      />,
    );
    expect(out.match(/>Anbinden</g)).toHaveLength(1);
    expect(out.match(/>Ignorieren</g)).toHaveLength(2);
    expect(out).toContain('href="/settings#ha"');
    expect(out).toContain('erst, wenn du ihn auf dem Gerät ausführst');
  });
});

describe('Aufräumen', () => {
  const preview: TidyPreviewResponse = {
    serverId: 'srv-aaaaaaaa',
    serverName: 'pi',
    images: [
      {
        id: `sha256:${'a'.repeat(64)}`,
        label: 'nginx:1.25',
        sizeBytes: 150_000_000,
        createdAt: '2026-09-01T00:00:00.000Z',
      },
    ],
    volumes: [{ name: 'old_data', sizeBytes: null, composeProject: null }],
    containers: [{ id: 'ctr-aaaaaaaa', name: 'old', image: 'old:1', statusText: 'Exited (0)' }],
    system: [{ kind: 'journal', label: 'Alte Logs (Journal)', bytes: 50_000_000 }],
    totalBytes: 200_000_000,
    automatic: ['Gameserver-Backups: automatisch die letzten 7.'],
  };

  it('starts with nothing selected and sends only the selection', () => {
    expect(selectionCount(EMPTY_SELECTION)).toBe(0);
    const out = html(<TidyChoice data={preview} sel={EMPTY_SELECTION} onToggle={noop} />);
    expect(out).toContain('Image nginx:1.25');
    expect(out).toContain('Volume old_data');
    expect(out).toContain('Container old');
    expect(out).toContain('Alte Logs (Journal)');
    expect(out).not.toMatch(/aria-checked="true"|checked=""/);
    let sel = toggleIn(EMPTY_SELECTION, 'volumes', 'old_data', true);
    sel = toggleIn(sel, 'system', 'journal', true);
    sel = toggleIn(sel, 'images', 'sha256:stale', true);
    expect(selectionBytes(preview, sel)).toBe(50_000_000);
    expect(selectionRequest(preview, sel)).toEqual({
      images: [],
      volumes: ['old_data'],
      containers: [],
      system: ['journal'],
    });
  });

  it('the page is reachable without a nav entry', () => {
    expect(typeof CleanupPage).toBe('function');
    expect(withServer('/cleanup', 'srv a')).toBe('/cleanup?server=srv%20a');
    expect(staticActions.map((a) => a.to)).toEqual(
      expect.arrayContaining(['/problems', '/cleanup', '/update-assistant']),
    );
  });
});

describe('Update-Assistent', () => {
  it('every step says what happens before its button', () => {
    for (const steps of [STACK_STEPS, SYSTEM_STEPS, RELEASE_STEPS]) {
      for (const s of steps) expect(s.what.length).toBeGreaterThan(10);
    }
    const out = html(
      <StepList steps={STACK_STEPS} current={4}>
        <span>Panel</span>
      </StepList>,
    );
    expect(out).toContain('Schritt 5 von 6');
    expect(out).toContain('Was passiert: Die Zentrale zieht die neuen Images');
    expect(out).toContain('automatisch auf den gesicherten Stand zurück');
    expect(out.match(/data-state="done"/g)).toHaveLength(4);
    expect(out).toContain('aria-current="step"');
  });

  it('offers only stacks the Zentrale manages, no game stacks', () => {
    const c = (over: object) =>
      ({
        serverId: 's1',
        serverName: 'pi',
        composeManaged: true,
        composeProject: 'nc',
        composeService: 'app',
        image: 'nextcloud:29',
        game: null,
        ...over,
      }) as never;
    const list = stacksOf([
      c({}),
      c({ composeService: 'db', image: 'mariadb:11' }),
      c({ composeProject: 'mc', game: 'mc' }),
      c({ composeProject: 'ext', composeManaged: false }),
    ]);
    expect(list.map((s) => [s.project, s.services.map((x) => x.service)])).toEqual([
      ['nc', ['app', 'db']],
    ]);
  });
});
