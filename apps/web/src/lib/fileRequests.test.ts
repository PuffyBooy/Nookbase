import { describe, expect, it } from 'vitest';
import type { FileUpload } from '@hz/shared';
import {
  canRelease,
  canRescan,
  emptyDraft,
  folderFromLabel,
  toggleType,
  typesText,
  uploadState,
  validateDraft,
} from './fileRequests.js';

const UPLOAD: FileUpload = {
  id: 'u'.repeat(22),
  linkId: 'l'.repeat(22),
  linkLabel: 'Druck',
  name: 'teil.stl',
  size: 10,
  sha256: '0'.repeat(64),
  type: 'stl',
  uploadedAt: '2026-11-30T12:00:00.000Z',
  scan: 'unscanned',
  scanDetail: null,
  state: 'quarantine',
  releasedAt: null,
  path: null,
  queued: false,
};

describe('M40 file requests (web)', () => {
  it('derives a safe folder from the label', () => {
    expect(folderFromLabel('3D-Druck für Max')).toBe('3D-Druck fuer Max');
    expect(folderFromLabel('../../etc')).toBe('etc');
    expect(folderFromLabel('Café/Bar')).toBe('CafeBar');
  });

  it('validates the draft like the server', () => {
    const ok = validateDraft({ ...emptyDraft, label: 'Druck', folder: 'Druck' });
    expect(ok.body).toMatchObject({ label: 'Druck', folder: 'Druck', maxMb: 100, maxUploads: 10 });
    const bad = validateDraft({
      ...emptyDraft,
      label: '',
      folder: '../x',
      types: [],
      maxUploads: '0',
    });
    expect(bad.body).toBeNull();
    expect(Object.keys(bad.errors).sort()).toEqual(['folder', 'label', 'maxUploads', 'types']);
  });

  it('keeps types in catalog order', () => {
    expect(toggleType(['stl'], '3mf', true)).toEqual(['3mf', 'stl']);
    expect(toggleType(['3mf', 'stl'], '3mf', false)).toEqual(['stl']);
    expect(typesText(['3mf', 'jpg'])).toBe('.3mf, .jpg, .jpeg');
  });

  it('shows the scan state with shape and text; release only without a result', () => {
    expect(uploadState(UPLOAD)).toMatchObject({ status: 'warn', tag: 'QUARANTÄNE' });
    expect(canRelease(UPLOAD)).toBe(true);
    expect(canRescan(UPLOAD, 'none')).toBe(false);
    expect(canRescan(UPLOAD, 'clamav')).toBe(true);
    const infected = { ...UPLOAD, scan: 'infected' as const, scanDetail: 'Eicar' };
    expect(uploadState(infected)).toMatchObject({ status: 'crit', tag: 'VIRUS' });
    expect(canRelease(infected)).toBe(false);
    expect(canRelease({ ...UPLOAD, scan: 'pending' })).toBe(false);
    // Clean but not placed (no room on the target): the admin may release it later.
    const waiting = { ...UPLOAD, scan: 'clean' as const };
    expect(canRelease(waiting)).toBe(true);
    expect(uploadState(waiting)).toMatchObject({ status: 'warn', tag: 'SAUBER' });
    const released = { ...UPLOAD, state: 'released' as const, path: 'Druck/teil.stl' };
    expect(uploadState(released).text).toBe('abgelegt in Druck/teil.stl');
    expect(canRelease(released)).toBe(false);
  });
});
