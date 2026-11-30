import { describe, expect, it } from 'vitest';
import { parseRpc } from '../agent-protocol.js';
import {
  isSecretEnvKey,
  looksLikeSecretValue,
  redactSecretText,
  STACK_SECRET_PLACEHOLDER as P,
} from '../agent-stack-revisions.js';
import { lineDiff, stackImagesRequestSchema } from './stack-revisions.js';

// Fake tokens, split so no scanner takes them for real ones.
const GH = 'ghp_' + 'a1'.repeat(18);
const SLACK = 'xoxb-' + '12345-'.repeat(3) + 'abc';
const JWT = 'eyJ' + 'h'.repeat(12) + '.' + 'eyJ' + 'p'.repeat(12) + '.' + 's'.repeat(10);
const KEY_BLOCK = [
  '-----BEGIN ' + 'PRIVATE KEY-----',
  'MIIE' + 'q'.repeat(40),
  '-----END PRIVATE KEY-----',
];

describe('stack revision redaction', () => {
  it('treats password-like keys and token-like values as secret', () => {
    for (const k of [
      'DB_PASSWORD',
      'api_key',
      'GITHUB_TOKEN',
      'SECRET',
      'MYSQL_ROOT_PWD',
      'SALT',
    ]) {
      expect(isSecretEnvKey(k)).toBe(true);
    }
    for (const k of ['TZ', 'PUID', 'PORT', 'LOG_LEVEL']) expect(isSecretEnvKey(k)).toBe(false);
    for (const v of [GH, SLACK, JWT, 'Ab3' + 'kq9Z'.repeat(8), 'postgres://u:' + 'pw@db/x']) {
      expect(looksLikeSecretValue(v)).toBe(true);
    }
    for (const v of ['Europe/Vienna', '1000', 'nginx:1.27', 'true', 'info']) {
      expect(looksLikeSecretValue(v)).toBe(false);
    }
  });

  it('removes secrets from compose text, keeps references and harmless values', () => {
    const text = [
      'services:',
      '  app:',
      '    image: ghcr.io/x/app:1.2',
      '    environment:',
      '      DB_PASSWORD: "geheim123"',
      '      - API_KEY=abc',
      `      NOTE: token ${GH} here`,
      `      HOOK: ${SLACK}`,
      '      DATABASE_URL: postgres://app:' + 'pw1@db:5432/app',
      '      REF: ${DB_PASSWORD}',
      '      TZ: Europe/Vienna',
      '    configs:',
      '      key: |',
      ...KEY_BLOCK.map((l) => `        ${l}`),
      '    command: ["run"]',
    ].join('\n');
    const out = redactSecretText(text);
    for (const s of ['geheim123', 'abc\n', GH, SLACK, 'pw1', 'MIIE']) expect(out).not.toContain(s);
    expect(out).toContain(`DB_PASSWORD: ${P}`);
    expect(out).toContain(`- API_KEY=${P}`);
    expect(out).toContain('REF: ${DB_PASSWORD}');
    expect(out).toContain('TZ: Europe/Vienna');
    expect(out).toContain('image: ghcr.io/x/app:1.2');
    expect(out).toContain('command: ["run"]');
  });
});

describe('stack revision schemas', () => {
  it('stack.apply only takes known fields and image refs', () => {
    const rpc = (params: unknown) =>
      parseRpc({ type: 'rpc', id: 'abcdefgh', action: 'stack.apply', params });
    expect(rpc({ project: 'web', images: { web: 'nginx:1.28' }, rollback: null }).ok).toBe(true);
    expect(rpc({ project: 'web', images: { web: '-v' }, rollback: null }).ok).toBe(false);
    expect(rpc({ project: 'web', images: { '../x': 'nginx' }, rollback: null }).ok).toBe(false);
    expect(
      rpc({ project: 'web', images: {}, rollback: null, files: { 'compose.yml': 'x' } }).ok,
    ).toBe(false);
    expect(stackImagesRequestSchema.safeParse({ images: {} }).success).toBe(false);
  });

  it('lineDiff marks added and removed lines', () => {
    expect(lineDiff(['a: 1', 'b: 1'], ['a: 1', 'b: 2'])).toEqual([
      { op: 'same', text: 'a: 1' },
      { op: 'del', text: 'b: 1' },
      { op: 'add', text: 'b: 2' },
    ]);
  });
});
