import { describe, expect, it } from 'vitest';
import { haUsernameProblem, normalizeHaUsername, oneClickPasswordProblem } from './oneclick.js';

describe('Home Assistant user name in the one-click wizard', () => {
  it('turns capitals into lower case, so "Alex" is accepted', () => {
    const u = normalizeHaUsername('Alex');
    expect(u).toBe('alex');
    expect(haUsernameProblem(u)).toBeNull();
  });

  it('names the reason for a refused name', () => {
    expect(haUsernameProblem('')).toBe('usernameRequired');
    expect(haUsernameProblem('   ')).toBe('usernameRequired');
    expect(haUsernameProblem('anna muster')).toBe('usernameChars');
    expect(haUsernameProblem('jörg')).toBe('usernameChars');
    expect(haUsernameProblem('a'.repeat(41))).toBe('usernameLong');
    expect(haUsernameProblem('anna.muster-2')).toBeNull();
  });
});

describe('self-chosen app password', () => {
  it('explains what is wrong', () => {
    expect(oneClickPasswordProblem('kurz')).toBe('tooShort');
    expect(oneClickPasswordProblem('abcdefgh$ijklmnop')).toBe('pwChars');
    expect(oneClickPasswordProblem('abcdefgh ijklmnop')).toBe('pwChars');
    expect(oneClickPasswordProblem('x'.repeat(129))).toBe('pwLong');
    expect(oneClickPasswordProblem('abcdefgh-ijklmnop')).toBeNull();
  });
});
