import { describe, expect, it } from 'vitest';
import { cpuHasAvx2 } from '../src/collect/system.js';

describe('M36 cpuHasAvx2', () => {
  it('reads the flags line of /proc/cpuinfo', () => {
    const with2 = 'processor\t: 0\nflags\t\t: fpu vme sse sse2 avx avx2 bmi2\n';
    expect(cpuHasAvx2(with2)).toBe(true);
    expect(cpuHasAvx2('processor\t: 0\nflags\t\t: fpu sse sse2 avx\n')).toBe(false);
    // avx512f contains "avx" but is not avx2.
    expect(cpuHasAvx2('flags : avx avx512f\n')).toBe(false);
  });

  it('unknown without a flags line or file', () => {
    expect(cpuHasAvx2(null)).toBeNull();
    expect(cpuHasAvx2('Features\t: fp asimd\n')).toBeNull();
  });
});
