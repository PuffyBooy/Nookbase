import { describe, expect, it } from 'vitest';
import { parseClamdReply } from '../src/filerequest/clamav.js';
import { looksLikeText, magicOk } from '../src/filerequest/magic.js';
import { ipKey, sizeText } from '../src/filerequest/service.js';

const b = (...x: number[]): Buffer => Buffer.from(x);
const s = (t: string): Buffer => Buffer.from(t);

describe('M40 magic bytes', () => {
  it('zip based types need the local file header', () => {
    expect(magicOk('3mf', b(0x50, 0x4b, 0x03, 0x04, 0), 5)).toBe(true);
    expect(magicOk('3mf', b(0x50, 0x4b, 0x05, 0x06), 4)).toBe(false);
    expect(magicOk('zip', b(0x50, 0x4b, 0x05, 0x06), 4)).toBe(true);
    expect(magicOk('3mf', s('solid x'), 7)).toBe(false);
  });

  it('pdf, png, jpeg and step by their signatures', () => {
    expect(magicOk('pdf', s('%PDF-1.7'), 8)).toBe(true);
    expect(magicOk('pdf', s('<html>%PDF-'), 11)).toBe(false);
    expect(magicOk('png', b(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a), 8)).toBe(true);
    expect(magicOk('png', b(0x89, 0x50, 0x4e, 0x47), 4)).toBe(false);
    expect(magicOk('jpg', b(0xff, 0xd8, 0xff, 0xe0), 4)).toBe(true);
    expect(magicOk('step', s('\ufeff  ISO-10303-21;\nHEADER;'), 30)).toBe(true);
    expect(magicOk('step', s('MZ'), 2)).toBe(false);
  });

  it('stl: binary by its triangle count, or ASCII "solid" text', () => {
    const bin = Buffer.alloc(84 + 100);
    bin.writeUInt32LE(2, 80);
    expect(magicOk('stl', bin, bin.length)).toBe(true);
    expect(magicOk('stl', bin, bin.length + 1)).toBe(false);
    // A binary STL whose header starts with "solid" is still binary.
    s('solid binary').copy(bin);
    expect(magicOk('stl', bin, bin.length)).toBe(true);
    expect(magicOk('stl', s('solid x\nendsolid x\n'), 19)).toBe(true);
    expect(magicOk('stl', s('solid x\u0000'), 8)).toBe(false);
    expect(magicOk('stl', s('MZ\u0090\u0000'), 4)).toBe(false);
  });

  it('text types refuse NUL and control bytes', () => {
    expect(looksLikeText(s('G1 X10 Y10\r\n\tok'))).toBe(true);
    expect(looksLikeText(s('Grüße'))).toBe(true);
    expect(looksLikeText(b(0x47, 0x00))).toBe(false);
    expect(looksLikeText(b(0x1b, 0x5b))).toBe(false);
    expect(looksLikeText(b())).toBe(false);
    expect(magicOk('gcode', b(0x7f, 0x45, 0x4c, 0x46), 4)).toBe(false);
  });
});

describe('M40 clamd reply', () => {
  it('only a clear OK is clean, FOUND names the signature, anything else failed', () => {
    expect(parseClamdReply(s('stream: OK\u0000'))).toEqual({ kind: 'clean' });
    expect(parseClamdReply(s('stream: Eicar-Test-Signature FOUND\u0000'))).toEqual({
      kind: 'infected',
      signature: 'Eicar-Test-Signature',
    });
    expect(parseClamdReply(s('stream: <img src=x> FOUND\u0000'))).toEqual({
      kind: 'infected',
      signature: '_img_src_x_',
    });
    expect(parseClamdReply(s('INSTREAM size limit exceeded. ERROR\u0000'))).toEqual({
      kind: 'failed',
    });
    expect(parseClamdReply(s(''))).toEqual({ kind: 'failed' });
    expect(parseClamdReply(s('stream: OK trailing'))).toEqual({ kind: 'failed' });
  });
});

describe('M40 helpers', () => {
  it('IPv6 clients are keyed by their /64', () => {
    expect(ipKey('203.0.113.7')).toBe('203.0.113.7');
    expect(ipKey('2001:db8:1:2::5')).toBe('2001:db8:1:2::/64');
    expect(ipKey('2001:db8:1:2:aaaa::1')).toBe(ipKey('2001:db8:1:2::9'));
  });

  it('sizes in the Austrian format', () => {
    expect(sizeText(8_178_892)).toBe('7,8 MB');
    expect(sizeText(512 * 1024)).toBe('512 KB');
    expect(sizeText(10)).toBe('1 KB');
    expect(sizeText(1024 ** 3)).toBe('1 GB');
  });
});
