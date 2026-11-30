import { describe, expect, it } from 'vitest';
import {
  extsOf,
  FILE_REQUEST_MAX_BYTES,
  fileRequestCreateSchema,
  fileRequestFolderSchema,
  fileRequestGuestInfoSchema,
  fileRequestNameHeaderSchema,
  fileRequestSizeHeaderSchema,
  fileTypeOfExt,
  sanitizeUploadName,
} from './file-requests.js';

const ch = (code: number): string => String.fromCharCode(code);

describe('M40 sanitizeUploadName', () => {
  it('keeps only the last part of a path (never a client path)', () => {
    expect(sanitizeUploadName('../../etc/passwd.stl')).toBe('passwd.stl');
    expect(sanitizeUploadName('C:\\Users\\a\\teil.3mf')).toBe('teil.3mf');
    expect(sanitizeUploadName('/abs/x/y.stl')).toBe('y.stl');
    expect(sanitizeUploadName('a/..')).toBeNull();
  });

  it('removes control, format and bidi characters', () => {
    expect(sanitizeUploadName(`rech${ch(0x202e)}nung.stl`)).toBe('rechnung.stl');
    expect(sanitizeUploadName(`a${ch(0)}b${ch(0x1b)}c.stl`)).toBe('abc.stl');
    expect(sanitizeUploadName(`x${ch(0x200b)}y${ch(0xfeff)}.stl`)).toBe('xy.stl');
    expect(sanitizeUploadName(`line${ch(10)}break.stl`)).toBe('linebreak.stl');
  });

  it('allows letters, digits and a few signs; no leading dots; lower-case extension', () => {
    expect(sanitizeUploadName('Größe (2)+final.STL')).toBe('Größe (2)+final.stl');
    expect(sanitizeUploadName('a<b>:c|d?.stl')).toBe('a_b_c_d_.stl');
    expect(sanitizeUploadName('...hidden.stl')).toBe('hidden.stl');
    expect(sanitizeUploadName('name.stl...')).toBe('name.stl');
    expect(sanitizeUploadName('  spaced   name .stl')).toBe('spaced name.stl');
  });

  it('needs an extension of 1-8 [a-z0-9]', () => {
    expect(sanitizeUploadName('README')).toBeNull();
    expect(sanitizeUploadName('x.')).toBeNull();
    expect(sanitizeUploadName('x.verylongext')).toBeNull();
    expect(sanitizeUploadName('x.st_l')).toBeNull();
  });

  it('defuses Windows device names, fills an empty stem and bounds the length', () => {
    expect(sanitizeUploadName('CON.stl')).toBe('_CON.stl');
    expect(sanitizeUploadName('lpt1.stl')).toBe('_lpt1.stl');
    expect(sanitizeUploadName('.stl')).toBeNull();
    expect(sanitizeUploadName('___.stl')).toBe('datei.stl');
    const long = sanitizeUploadName(`${'ä'.repeat(300)}.stl`);
    expect(long).toBe(`${'ä'.repeat(80)}.stl`);
  });

  it('is idempotent', () => {
    for (const raw of ['../a b.stl', 'Größe (2).3MF', `x${ch(0x202e)}y.stl`, 'con.stl']) {
      const once = sanitizeUploadName(raw);
      expect(once).not.toBeNull();
      expect(sanitizeUploadName(once ?? '')).toBe(once);
    }
  });
});

describe('M40 schemas', () => {
  it('folder names stay one plain level below the root', () => {
    for (const ok of ['Drucker', '3D Druck', 'a_b-c', 'x'.repeat(48)]) {
      expect(fileRequestFolderSchema.safeParse(ok).success, ok).toBe(true);
    }
    for (const bad of [
      '',
      '.',
      '..',
      '../x',
      'a/b',
      'a\\b',
      '.quarantine',
      ' x',
      'x ',
      'ä',
      'x'.repeat(49),
    ]) {
      expect(fileRequestFolderSchema.safeParse(bad).success, bad).toBe(false);
    }
  });

  it('the name header is only what encodeURIComponent produces', () => {
    expect(fileRequestNameHeaderSchema.safeParse(encodeURIComponent('Größe (2).stl')).success).toBe(
      true,
    );
    for (const bad of ['a b.stl', 'a/b.stl', 'x'.repeat(601), '', 'a\r\nb']) {
      expect(fileRequestNameHeaderSchema.safeParse(bad).success, bad).toBe(false);
    }
  });

  it('the size header is a positive integer within the cap', () => {
    expect(fileRequestSizeHeaderSchema.parse('1')).toBe(1);
    expect(fileRequestSizeHeaderSchema.parse(String(FILE_REQUEST_MAX_BYTES))).toBe(
      FILE_REQUEST_MAX_BYTES,
    );
    for (const bad of ['0', '-1', '01', '1.5', '1e3', String(FILE_REQUEST_MAX_BYTES + 1), ' 1']) {
      expect(fileRequestSizeHeaderSchema.safeParse(bad).success, bad).toBe(false);
    }
  });

  it('types come from the catalog, extensions map back only to allowed types', () => {
    expect(extsOf(['3mf', 'step'])).toEqual(['.3mf', '.step', '.stp']);
    expect(fileTypeOfExt('STL', ['stl'])).toBe('stl');
    expect(fileTypeOfExt('stp', ['stl'])).toBeNull();
    expect(fileTypeOfExt('exe', ['stl', 'zip'])).toBeNull();
    const base = { label: 'x', folder: 'x', maxMb: 1, maxUploads: 1, expires: '1d' };
    expect(fileRequestCreateSchema.safeParse({ ...base, types: ['exe'] }).success).toBe(false);
    expect(fileRequestCreateSchema.safeParse({ ...base, types: ['stl'], extra: 1 }).success).toBe(
      false,
    );
    expect(
      fileRequestCreateSchema.safeParse({ ...base, label: `a${ch(0x202e)}b`, types: ['stl'] })
        .success,
    ).toBe(false);
  });

  it('the guest info is strict (no folder, ids or paths can slip through)', () => {
    const info = {
      label: 'x',
      exts: ['.stl'],
      maxBytes: 1,
      expiresAt: '2026-11-30T12:00:00.000Z',
      remaining: 1,
    };
    expect(fileRequestGuestInfoSchema.safeParse(info).success).toBe(true);
    expect(fileRequestGuestInfoSchema.safeParse({ ...info, folder: 'Drucker' }).success).toBe(
      false,
    );
    expect(fileRequestGuestInfoSchema.safeParse({ ...info, exts: ['stl'] }).success).toBe(false);
  });
});
