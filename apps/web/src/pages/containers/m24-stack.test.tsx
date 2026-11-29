import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  filterTags,
  isPinned,
  pinKey,
  stackPinnedKey,
  jobStatus,
  revisionStatus,
  shortImage,
  startStackJob,
  tagOf,
  withTag,
} from '../../lib/stackRevisions.js';
import { container } from '../../test-fixtures.js';
import { StackActions } from './StackActions.js';
import { DiffView } from './StackPage.js';

function html(el: ReactElement, qc = new QueryClient()): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <MemoryRouter>{el}</MemoryRouter>
    </QueryClientProvider>,
  ).replace(/<!-- -->/g, '');
}

afterEach(() => vi.unstubAllGlobals());

const D = `sha256:${'a'.repeat(64)}`;

describe('M24 stack versions: helpers', () => {
  it('tags and digests', () => {
    expect(tagOf('nginx:1.27')).toBe('1.27');
    expect(tagOf('localhost:5000/app')).toBeNull();
    expect(tagOf(`ghcr.io/a/b:2@${D}`)).toBe('2');
    expect(withTag(`ghcr.io/a/b:2@${D}`, '3')).toBe('ghcr.io/a/b:3');
    expect(withTag('nginx', '1.28')).toBe('nginx:1.28');
    expect(isPinned(`nginx:1@${D}`)).toBe(true);
    expect(isPinned('nginx:1')).toBe(false);
    expect(shortImage(`nginx:1@${D}`)).toBe(`nginx:1@${'a'.repeat(12)}`);
    expect(filterTags(['1.27-alpine', '1.27', 'latest'], 'ALP')).toEqual(['1.27-alpine']);
  });

  it('status always with text, not colour alone', () => {
    expect(revisionStatus({ status: 'good' })).toEqual({ status: 'ok', label: 'UP' });
    expect(revisionStatus({ status: 'failed' })).toEqual({ status: 'crit', label: 'DOWN' });
    const base = {
      kind: 'switch',
      startedAt: 1,
      finishedAt: null,
      targetRevisionId: null,
    } as const;
    expect(jobStatus({ ...base, status: 'running', message: null }).label).toMatch(/Health-Gate/);
    expect(jobStatus({ ...base, status: 'rolled_back', message: null }).status).toBe('warn');
  });

  it('builds the job routes', async () => {
    const job = {
      kind: 'pin',
      status: 'running',
      startedAt: 1,
      finishedAt: null,
      targetRevisionId: null,
      message: null,
    };
    const f = vi.fn<typeof fetch>();
    f.mockImplementation(async () => new Response(JSON.stringify({ job }), { status: 202 }));
    vi.stubGlobal('fetch', f);
    await startStackJob('srv-home0001', 'web', { kind: 'pin' });
    await startStackJob('srv-home0001', 'web', { kind: 'switch', revisionId: 'b'.repeat(16) });
    await startStackJob('srv-home0001', 'web', { kind: 'images', images: { web: 'nginx:1.28' } });
    expect(f.mock.calls.map((c) => c[0])).toEqual([
      '/api/servers/srv-home0001/stacks/web/pin',
      `/api/servers/srv-home0001/stacks/web/revisions/${'b'.repeat(16)}/switch`,
      '/api/servers/srv-home0001/stacks/web/images',
    ]);
    expect(f.mock.calls[2]?.[1]?.body).toBe('{"images":{"web":"nginx:1.28"}}');
  });
});

describe('M24 stack versions: views', () => {
  it('the diff marks changes with + and - (not colour alone)', () => {
    const out = html(
      <DiffView
        lines={[
          { op: 'same', text: 'db: postgres:16' },
          { op: 'del', text: 'web: nginx:1.27' },
          { op: 'add', text: 'web: nginx:1.28' },
        ]}
      />,
    );
    expect(out).toContain('- web: nginx:1.27');
    expect(out).toContain('+ web: nginx:1.28');
    expect(out).toContain('app-diff-add');
  });

  it('the stack actions link to the versions page', () => {
    const out = html(
      <StackActions
        serverId="srv-home0001"
        serverName="heimserver"
        project="web"
        containers={[container({ composeProject: 'web' })]}
        offline={false}
      />,
    );
    expect(out).toContain('href="/containers/stacks/srv-home0001/web"');
    expect(out).toContain('Versionen');
  });

  it('a pinned stack shows the badge "festgenagelt"', () => {
    const qc = new QueryClient();
    qc.setQueryData(stackPinnedKey, new Set([pinKey('srv-home0001', 'web')]));
    const props = {
      serverId: 'srv-home0001',
      serverName: 'heimserver',
      containers: [container({ composeProject: 'web' })],
      offline: false,
    };
    expect(html(<StackActions {...props} project="web" />, qc)).toContain('festgenagelt');
    expect(html(<StackActions {...props} project="blog" />, qc)).not.toContain('festgenagelt');
  });
});
