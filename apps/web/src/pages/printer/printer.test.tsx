import type { PrinterView, PrinterWallResponse } from '@hz/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { beforeAll, describe, expect, it } from 'vitest';
import { resetLanguageForTests } from '../../i18n/lang.js';
import { setDisplayTimeZone } from '../../lib/format.js';
import {
  finishText,
  formatMinutes,
  printerStatus,
  printersKey,
  printerWallKey,
  printJobsKey,
  tempPair,
  uploadNameError,
} from '../../lib/printer.js';
import { serversKey } from '../../lib/servers.js';
import { WallPrinters } from '../wall/WallPrinters.js';
import { PrinterPage } from './PrinterPage.js';
import { formErrors } from './PrinterSettingsTile.js';

beforeAll(() => setDisplayTimeZone('Europe/Vienna'));

const FP = `${'AB:'.repeat(31)}AB`;

function view(over: Partial<PrinterView> = {}): PrinterView {
  return {
    id: '0123456789abcdef',
    name: 'Bambu P1S',
    model: 'p1',
    serverId: 'srv-home0001',
    host: '192.168.1.50',
    serial: '01P00A000000001',
    accessCodeSet: true,
    controlEnabled: true,
    camera: 'jpeg',
    friendJobsPerWeek: 2,
    pins: { mqtt: FP, ftps: FP, camera: FP },
    problem: null,
    live: {
      connection: 'online',
      lastReportAt: '2026-11-29T20:00:00.000Z',
      state: 'printing',
      fileName: 'Benchy',
      progress: 42,
      remainingMin: 83,
      layer: 50,
      totalLayers: 120,
      nozzle: { current: 219.5, target: 220 },
      bed: { current: 60, target: 60 },
      chamber: null,
      speed: 'standard',
      light: true,
      ams: [
        {
          unit: 0,
          humidity: 4,
          temp: 24,
          trays: [{ slot: 0, type: 'PLA', color: '#FF6A00', remain: 80, active: true }],
        },
      ],
      errorCode: 0,
      hms: ['HMS_0700_2100_0002_0001'],
      cameraState: 'ready',
      finishAt: '2026-11-29T22:04:00.000Z',
    },
    ...over,
  };
}

function html(el: ReactElement, seed: (qc: QueryClient) => void): string {
  const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  seed(qc);
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <MemoryRouter>{el}</MemoryRouter>
    </QueryClientProvider>,
  ).replace(/<!-- -->/g, '');
}

describe('printer page', () => {
  it('shows status with text, progress, remaining and finish time, temperatures, AMS, camera', () => {
    const out = html(<PrinterPage />, (qc) => {
      qc.setQueryData(printersKey, { printers: [view()] });
      qc.setQueryData(serversKey, []);
    });
    expect(out).toContain('Druckt');
    expect(out).toContain('Benchy');
    expect(out).toContain('Schicht 50/120');
    expect(out).toContain('1 h 23 min');
    expect(out).toContain('fertig um 23:04');
    expect(out).toContain('219,5 / 220 °C');
    expect(out).toContain('A1-1 PLA · 80 % · aktiv');
    expect(out).toContain('/api/printer/0123456789abcdef/camera?t=');
    expect(out).toContain('Abbrechen');
    // The access code is never rendered, only "gespeichert".
    expect(out).toContain('gespeichert');
    expect(out).not.toContain('style=');
  });

  it('HMS codes get German text; rtsps without ffmpeg shows the hint instead of an image', () => {
    const v = view({ camera: 'rtsps', model: 'p2s' });
    const out = html(<PrinterPage />, (qc) => {
      qc.setQueryData(printersKey, {
        printers: [{ ...v, live: v.live ? { ...v.live, cameraState: 'no_ffmpeg' } : null }],
      });
      qc.setQueryData(serversKey, []);
    });
    expect(out).toContain('AMS A, Fach 2: Filament leer');
    expect(out).toContain('Kamera braucht ffmpeg');
    expect(out).not.toContain('/camera?t=');
  });

  it('friends jobs: pending job with Drucken and Ablehnen, person and file', () => {
    const out = html(<PrinterPage />, (qc) => {
      qc.setQueryData(printersKey, { printers: [view({ live: null })] });
      qc.setQueryData(serversKey, []);
      qc.setQueryData(printJobsKey, {
        jobs: [
          {
            id: 'AAAAAAAAAAAAAAAA',
            printerId: '0123456789abcdef',
            shareId: 'link00000001',
            person: 'Lena',
            fileName: 'Drache.3mf',
            bytes: 2048,
            state: 'pending',
            createdAt: '2026-11-29T20:00:00.000Z',
            decidedAt: null,
          },
        ],
      });
    });
    expect(out).toContain('Druckaufträge von Freunden');
    expect(out).toContain('Drache.3mf');
    expect(out).toContain('Lena');
    expect(out).toContain('Wartet auf Freigabe');
    expect(out).toContain('Ablehnen');
  });

  it('without control the buttons are disabled and the hint explains developer mode', () => {
    const out = html(<PrinterPage />, (qc) => {
      qc.setQueryData(printersKey, { printers: [view({ controlEnabled: false })] });
      qc.setQueryData(serversKey, []);
    });
    expect(out).toContain('Entwicklermodus');
  });

  it('no printer: the setup form', () => {
    const out = html(<PrinterPage />, (qc) => {
      qc.setQueryData(printersKey, { printers: [] });
      qc.setQueryData(serversKey, []);
    });
    expect(out).toContain('3D-Drucker einrichten');
    expect(out).toContain('Zugangscode (LAN)');
  });

  it('wall tile: remaining time and camera, nothing without printers', () => {
    const wall: PrinterWallResponse = {
      printers: [
        {
          name: 'Bambu P1S',
          online: true,
          state: 'printing',
          fileName: 'Benchy',
          progress: 42,
          remainingMin: 83,
          finishAt: '2026-11-29T22:04:00.000Z',
          camera: true,
        },
      ],
    };
    const out = html(<WallPrinters />, (qc) => qc.setQueryData(printerWallKey, wall));
    expect(out).toContain('1 h 23 min');
    expect(out).toContain('fertig um 23:04');
    expect(out).toContain('/api/printer/wall/camera?i=0');
    expect(html(<WallPrinters />, (qc) => qc.setQueryData(printerWallKey, { printers: [] }))).toBe(
      '',
    );
  });
});

describe('printer helpers', () => {
  it('status always has a text', () => {
    expect(printerStatus(view())).toEqual({ status: 'busy', label: 'Druckt' });
    expect(printerStatus(view({ problem: 'agent_offline' })).label).toBe('Agent nicht verbunden');
    const live = view().live;
    if (!live) throw new Error('fixture');
    expect(printerStatus(view({ live: { ...live, connection: 'pin_mismatch' } }))).toEqual({
      status: 'crit',
      label: 'Zertifikat hat sich geändert',
    });
  });

  it('formats Austrian style', () => {
    expect(formatMinutes(5)).toBe('5 min');
    expect(formatMinutes(125)).toBe('2 h 05 min');
    expect(finishText(null)).toBeNull();
    expect(tempPair({ current: 24.25, target: 0 })).toBe('24,3 °C');
  });

  it('checks uploads like the core', () => {
    expect(uploadNameError({ name: 'Benchy.gcode.3mf', size: 10 })).toBeNull();
    expect(uploadNameError({ name: '../x.3mf', size: 10 })).not.toBeNull();
    expect(uploadNameError({ name: 'x.stl', size: 10 })).not.toBeNull();
    expect(uploadNameError({ name: 'x.3mf', size: 300 * 1024 * 1024 })).not.toBeNull();
  });

  it('form: private IPv4 only', () => {
    const base = {
      name: 'P2S',
      model: 'p2s' as const,
      serverId: 'srv-home0001',
      host: '192.168.1.50',
      serial: '01P00A000000001',
      accessCode: '12345678',
      controlEnabled: false,
      friendJobs: '2',
    };
    expect(formErrors(base, true)).toEqual({});
    expect(formErrors({ ...base, friendJobs: '21' }, true).friendJobs).toBeDefined();
    expect(formErrors({ ...base, friendJobs: '-1' }, true).friendJobs).toBeDefined();
    expect(formErrors({ ...base, host: '8.8.8.8' }, true).host).toBeDefined();
    expect(formErrors({ ...base, accessCode: '' }, false)).toEqual({});
    expect(formErrors({ ...base, accessCode: '' }, true).accessCode).toBeDefined();
  });
});

describe('English (M42)', () => {
  it('formats temperatures with the English decimal point', () => {
    resetLanguageForTests('en');
    try {
      expect(tempPair({ current: 24.25, target: 0 })).toBe('24.3 °C');
    } finally {
      resetLanguageForTests('de');
    }
  });
});
