import { afterEach, describe, expect, it } from 'vitest';
import { CLOUD_EXTRA_PROVIDERS, type CloudExtraProvider } from '@hz/shared';
import { withStepUp } from './agent-helpers.js';
import { cloudTick, req, untilState } from './cloud-helpers.js';
import { orderAt, withProviders, type ProviderSetup } from './cloud-providers-helpers.js';

let s: ProviderSetup | null = null;

afterEach(async () => {
  await s?.t.app.close();
  s = null;
});

const REGION: Record<CloudExtraProvider, string> = {
  hetzner: 'fsn1',
  digitalocean: 'fra1',
  vultr: 'fra',
  oracle: 'eu-frankfurt-1',
};

/**
 * M33 review: resources are adopted and deleted only by the per-machine tag set at create
 * time. Foreign resources with the same names (VM, firewall, SSH key, OCI network) are
 * never adopted and survive a delete, also when the Zentrale lost its refs.
 */
describe('M33 cloud providers: foreign resources with our names', { timeout: 90_000 }, () => {
  for (const p of CLOUD_EXTRA_PROVIDERS) {
    it(`${p}: a same-named foreign VM is neither adopted nor deleted (refs lost too)`, async () => {
      const c = (s = await withProviders());
      const name = `hz-${p.slice(0, 6)}`;
      const before = c.clouds.addForeign(p, name, REGION[p]);
      const m = await orderAt(c, p);
      await untilState(c, m.id, 'installing', undefined, 40);
      // Ours is a new VM: the foreign one was not taken over and still runs.
      const ours = c.clouds.vmByName(name);
      expect(ours).toBeDefined();
      expect(before).not.toContain(ours?.id);
      expect(c.clouds.vms.get(before[0] ?? '')?.status).toBe('running');
      expect(c.clouds.onboardingCode(name)).toMatch(/^[2-9A-Z]{4}-[2-9A-Z]{4}$/);
      // A second foreign set with the same names, then the Zentrale forgets every ref.
      const after = c.clouds.addForeign(p, name, REGION[p]);
      const meta = c.t.app.hzCore.cloud.meta;
      meta.saveRefs(
        m.id,
        Object.fromEntries(Object.keys(meta.get(m.id).refs).map((k) => [k, null])),
      );
      const del = await withStepUp(c.t, () =>
        req(c, 'DELETE', `/api/cloud/machines/${m.id}`, { confirmName: m.name }),
      );
      expect(del.statusCode).toBe(202);
      for (let i = 0; i < 40 && c.t.app.hzCore.cloud.overview().machines.length > 0; i++)
        await cloudTick(c, 5_000);
      expect(c.t.app.hzCore.cloud.overview().machines).toHaveLength(0);
      // Ours is gone (found again by its tag), both foreign sets are untouched.
      expect(c.clouds.vmByName(name)).toBeUndefined();
      expect(c.clouds.existing([...before, ...after])).toEqual([...before, ...after]);
      const foreign = new Set([...before, ...after]);
      expect([...c.clouds.vms.keys()].filter((id) => !foreign.has(id))).toEqual([]);
      expect([...c.clouds.firewalls.keys()].filter((id) => !foreign.has(id))).toEqual([]);
      expect([...c.clouds.sshKeys.keys()].filter((id) => !foreign.has(id))).toEqual([]);
      if (p === 'oracle')
        expect([...c.clouds.oci_.keys()].filter((id) => !foreign.has(id))).toEqual([]);
      // Nothing was ever sent to a foreign id.
      const touched = c.clouds.requests.filter(
        (r) => r.method !== 'GET' && [...foreign].some((id) => r.path.includes(id)),
      );
      expect(touched).toEqual([]);
    });
  }
});
