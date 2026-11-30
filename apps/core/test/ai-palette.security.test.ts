import { afterEach, describe, expect, it } from 'vitest';
import { aiPaletteResponseSchema } from '@hz/shared';
import type { WsClient } from './agent-helpers.js';
import { fakeModel, req, withAi } from './ai-helpers.js';
import type { TestApp } from './helpers.js';

let t: TestApp | undefined;
const clients: WsClient[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.ws.terminate();
  await t?.app.close();
  t = undefined;
});

const limit = (title: string) => ({
  area: 'server',
  severity: 'warn',
  title,
  why: 'container-1 nimmt sich alle Kerne von server-1.',
  evidence: ['CPU 95 %'],
  targetRef: 'container-1',
  action: {
    type: 'container.setCpuLimit',
    paramsJson: JSON.stringify({ containerId: 'container-1', cpus: 1 }),
  },
});

describe('AI in the command palette (M24 extra)', () => {
  it('acceptance: "warum ist der pi langsam" gets a short answer with an action button, nothing runs', async () => {
    const model = fakeModel({
      text: 'server-1 ist langsam, weil container-1 alle Kerne nutzt.',
      suggestions: [limit('A'), limit('B'), limit('C'), limit('D')],
    });
    const s = await withAi(clients, { model });
    t = s.t;
    s.t.app.hzCore.ai.setKey('test-key-' + 'k'.repeat(12));
    const res = await req(s, 'POST', '/api/ai/palette', { text: 'warum ist der pi langsam' });
    expect(res.statusCode, res.body).toBe(200);
    const body = aiPaletteResponseSchema.parse(res.json());
    expect(body.answer).toBe('heimserver ist langsam, weil webapp alle Kerne nutzt.');
    // At most three buttons.
    expect(body.suggestions).toHaveLength(3);
    expect(body.suggestions[0]?.action?.type).toBe('container.setCpuLimit');
    // The palette never runs an action: no RPC went to the agent.
    expect(s.rpcs.filter((r) => r.action === 'container.limit')).toHaveLength(0);
    // The question went out marked as a short palette question.
    expect(model.requests[0]?.input).toContain('command palette');
    // A button opens the normal preview; only "Anwenden" (a separate POST) acts.
    const id = body.suggestions[0]?.id ?? '';
    const preview = await req(s, 'GET', `/api/suggestions/${id}/preview`);
    expect(preview.statusCode, preview.body).toBe(200);
    expect(s.rpcs.filter((r) => r.action === 'container.limit')).toHaveLength(0);
    const applied = await req(s, 'POST', `/api/suggestions/${id}/apply`, {});
    expect(applied.statusCode, applied.body).toBe(200);
    expect(s.rpcs.filter((r) => r.action === 'container.limit')).toHaveLength(1);
  });

  it('404 without a key and with the module off; no model request', async () => {
    const model = fakeModel();
    const s = await withAi(clients, { model });
    t = s.t;
    const noKey = await req(s, 'POST', '/api/ai/palette', { text: 'warum ist der pi langsam' });
    expect(noKey.statusCode).toBe(404);
    s.t.app.hzCore.modules.set({ ai: false });
    s.t.app.hzCore.ai.setKey('test-key-' + 'k'.repeat(12));
    const off = await req(s, 'POST', '/api/ai/palette', { text: 'warum ist der pi langsam' });
    expect(off.statusCode).toBe(404);
    expect(model.requests).toHaveLength(0);
  });

  it('the palette route takes only { text } and no action', async () => {
    const model = fakeModel();
    const s = await withAi(clients, { model });
    t = s.t;
    s.t.app.hzCore.ai.setKey('test-key-' + 'k'.repeat(12));
    const res = await req(s, 'POST', '/api/ai/palette', {
      text: 'starte webapp neu',
      action: { type: 'container.restart', params: { containerId: 'x' } },
    });
    expect(res.statusCode).toBe(400);
    expect(model.requests).toHaveLength(0);
    expect(s.rpcs).toHaveLength(0);
  });
});
