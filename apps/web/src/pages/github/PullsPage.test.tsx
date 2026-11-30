import type { PullSummary, WorkflowInput } from '@hz/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { dispatchDefaults, dispatchValues, failedJobs } from '../../lib/githubExt.js';
import { PullRow } from './PullsPage.js';

const NOW = new Date('2026-11-29T12:00:00.000Z');
const noop = (): void => undefined;

function pull(over: Partial<PullSummary> = {}): PullSummary {
  return {
    repoId: 'repo-000001',
    repoFullName: 'admin/blog',
    number: 7,
    title: 'Neue Startseite',
    author: 'friend',
    headRef: 'feature',
    baseRef: 'main',
    headSha: 'a'.repeat(40),
    draft: false,
    createdAt: '2026-11-28T12:00:00.000Z',
    htmlUrl: 'https://github.com/admin/blog/pull/7',
    ci: 'ok',
    review: 'approved',
    mergeable: true,
    conflict: false,
    writeEnabled: true,
    canMerge: true,
    mergeBlock: null,
    ...over,
  };
}

const html = (p: PullSummary): string =>
  renderToStaticMarkup(
    <MemoryRouter>
      <PullRow pull={p} now={NOW} onAct={noop} />
    </MemoryRouter>,
  ).replace(/<!-- -->/g, '');

describe('PullRow', () => {
  it('green and mergeable: shows the Mergen button with CI shape and text', () => {
    const out = html(pull());
    expect(out).toContain('hz-status hz-status-ok');
    expect(out).toContain('CI grün');
    expect(out).toContain('>Mergen<');
    expect(out).toContain('Review: freigegeben');
  });

  it('red: no Mergen button, the reason instead', () => {
    const out = html(pull({ ci: 'crit', canMerge: false, mergeBlock: 'CI ist nicht grün' }));
    expect(out).not.toContain('>Mergen<');
    expect(out).toContain('CI ist nicht grün');
  });

  it('without write access: no writing buttons at all', () => {
    const out = html(pull({ writeEnabled: false, canMerge: false }));
    expect(out).not.toContain('>Mergen<');
    expect(out).not.toContain('Branch aktualisieren');
    expect(out).not.toContain('Schließen');
    expect(out).toContain('nur lesen');
  });

  it('PR text with HTML/script is shown as text', () => {
    const out = html(pull({ title: '<script>alert(1)</script><img src=x onerror=alert(2)>' }));
    expect(out).not.toContain('<script>');
    expect(out).not.toContain('<img');
    expect(out).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  });
});

describe('workflow dispatch form', () => {
  const inputs: WorkflowInput[] = [
    {
      name: 'env',
      type: 'choice',
      description: '',
      required: true,
      default: null,
      options: ['staging', 'prod'],
    },
    { name: 'dry', type: 'boolean', description: '', required: false, default: true, options: [] },
    { name: 'count', type: 'number', description: '', required: false, default: null, options: [] },
    { name: 'note', type: 'string', description: '', required: true, default: null, options: [] },
  ];

  it('starts from the defaults of the workflow file', () => {
    expect(dispatchDefaults(inputs)).toEqual({ env: 'staging', dry: true, count: '', note: '' });
  });

  it('checks values: required, numbers with comma, choices', () => {
    expect(dispatchValues(inputs, { env: 'prod', dry: false, count: '', note: '' })).toEqual({
      error: '„note“ ist Pflicht.',
    });
    expect(dispatchValues(inputs, { env: 'prod', dry: false, count: '2,5', note: 'x' })).toEqual({
      inputs: { env: 'prod', dry: false, count: 2.5, note: 'x' },
    });
    expect(dispatchValues(inputs, { env: 'evil', dry: false, count: '', note: 'x' })).toEqual({
      error: '„env“: Wert nicht erlaubt.',
    });
    expect(dispatchValues(inputs, { env: 'prod', dry: false, count: 'zwei', note: 'x' })).toEqual({
      error: '„count“ muss eine Zahl sein.',
    });
  });

  it('failed jobs are the red ones', () => {
    const base = {
      status: 'completed',
      conclusion: null,
      startedAt: null,
      completedAt: null,
      steps: [],
    };
    expect(
      failedJobs([
        { ...base, id: 1, name: 'a', ci: 'ok' },
        { ...base, id: 2, name: 'b', ci: 'crit' },
      ]).map((j) => j.id),
    ).toEqual([2]);
  });
});
