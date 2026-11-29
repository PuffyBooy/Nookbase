import type { BriefingResponse } from '@hz/shared';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { briefingCollapsed, sortByTone } from '../../lib/briefing.js';
import { BriefingView } from './BriefingTile.js';

const noop = (): void => undefined;

function html(el: ReactElement): string {
  return renderToStaticMarkup(<MemoryRouter>{el}</MemoryRouter>).replace(/<!-- -->/g, '');
}

function briefing(p: Partial<BriefingResponse> = {}): BriefingResponse {
  return {
    since: '2026-11-28T22:10:00.000Z',
    sinceKind: 'last_visit',
    sinceLabel: 'Seit gestern 23:10',
    generatedAt: '2026-11-29T06:30:00.000Z',
    readAt: null,
    unread: true,
    summary: 'Seit gestern 23:10: 3 Neustarts, 1 Backup fehlgeschlagen. Alles läuft.',
    aiSummary: null,
    status: {
      tone: 'ok',
      sentence: 'Alles läuft.',
      serversTotal: 2,
      serversUp: 2,
      alertsCrit: 0,
      alertsWarn: 0,
    },
    items: [
      {
        category: 'restarts',
        tone: 'info',
        text: '3 Neustarts: nginx',
        count: 3,
        href: '/containers',
      },
      {
        category: 'backups',
        tone: 'crit',
        text: '1 Backup fehlgeschlagen: welt',
        count: 1,
        href: '/games',
      },
    ],
    todos: [
      {
        kind: 'reboot_needed',
        tone: 'warn',
        text: 'Neustart nötig: pi',
        count: 1,
        href: '/servers',
      },
    ],
    skipped: ['devices', 'suggestions'],
    ...p,
  };
}

describe('briefing tile', () => {
  it('shows summary, rows with status shape and text, problems first, and Gelesen', () => {
    const b = briefing();
    const out = html(
      <BriefingView
        b={b}
        collapsed={false}
        pending={false}
        error={null}
        onOpen={noop}
        onRead={noop}
      />,
    );
    expect(out).toContain('Seit gestern 23:10: 3 Neustarts');
    expect(out).toContain('Was passiert ist');
    expect(out).toContain('Wartet auf dich');
    expect(out).toContain('hz-status-crit');
    expect(out).toContain('>DOWN<');
    expect(out).toContain('>WARN<');
    expect(out).toContain('>INFO<');
    expect(out.indexOf('Backup fehlgeschlagen: welt')).toBeLessThan(
      out.indexOf('3 Neustarts: nginx'),
    );
    expect(out).toContain('>Gelesen<');
    expect(out).not.toContain('hz-btn-primary');
  });

  it('collapses to one line after Gelesen', () => {
    const b = briefing({ unread: false, items: [], todos: [] });
    expect(briefingCollapsed(b)).toBe(true);
    const out = html(
      <BriefingView b={b} collapsed pending={false} error={null} onOpen={noop} onRead={noop} />,
    );
    expect(out).toContain('Seit gestern 23:10 nichts Neues. Alles läuft.');
    expect(out).toContain('>Anzeigen<');
    expect(out).not.toContain('Was passiert ist');
  });

  it('stays open while a crit todo waits', () => {
    const b = briefing({
      unread: false,
      items: [],
      todos: [{ kind: 'checks_down', tone: 'crit', text: 'x', count: 1, href: '/websites' }],
    });
    expect(briefingCollapsed(b)).toBe(false);
  });

  it('sorts by tone and keeps the order otherwise', () => {
    const rows = [
      { tone: 'info', id: 1 },
      { tone: 'crit', id: 2 },
      { tone: 'ok', id: 3 },
      { tone: 'warn', id: 4 },
    ];
    expect(sortByTone(rows).map((r) => r.id)).toEqual([2, 4, 1, 3]);
  });
});
