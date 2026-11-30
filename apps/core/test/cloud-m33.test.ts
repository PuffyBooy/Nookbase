import { afterEach, describe, expect, it } from 'vitest';
import { cloudBudgetSchema, cloudMachineResponseSchema } from '@hz/shared';
import { localTime } from '../src/calendar.js';
import { until, withStepUp } from './agent-helpers.js';
import { cloudTick, machineOf, pass, req, SimAgent, untilState } from './cloud-helpers.js';
import {
  orderAt,
  priceOf,
  runningAt,
  withProviders,
  type ProviderSetup,
} from './cloud-providers-helpers.js';

let s: ProviderSetup | null = null;
let agents: SimAgent[] = [];

afterEach(async () => {
  for (const a of agents) await a.disconnect();
  agents = [];
  await s?.t.app.close();
  s = null;
});

async function setup(): Promise<ProviderSetup> {
  s = await withProviders();
  return s;
}

function setHours(c: ProviderSetup, id: string, h: number): void {
  const month = /^(\d{4}-\d{2})/.exec(new Date(c.t.clock.t).toISOString())?.[1] ?? '';
  c.t.db.sqlite
    .prepare(
      'INSERT INTO cloud_usage (machine_id, month, running_seconds) VALUES (?, ?, ?) ON CONFLICT (machine_id, month) DO UPDATE SET running_seconds = excluded.running_seconds',
    )
    .run(id, month, Math.round(h * 3600));
}

/** The simulated agents go with their VMs (off) and come back (running). */
function followPower(c: ProviderSetup, list: SimAgent[]): void {
  c.clouds.onPower = (vm, state) => {
    const a = list.find((x) => x.name === vm.name);
    if (a && state === 'off') void a.disconnect();
  };
}

describe('M33 total budget, hard stop, forecast', { timeout: 90_000 }, () => {
  it('at 100 % running machines are put to sleep (not deleted), orders need the override with step-up', async () => {
    const c = await setup();
    const hz = await runningAt(c, 'hetzner');
    const oci = await runningAt(c, 'oracle');
    agents.push(hz.agent, oci.agent);
    followPower(c, agents);
    // Lowering the limit needs no step-up.
    expect((await req(c, 'PUT', '/api/cloud/budget', { limitEur: 1 })).statusCode).toBe(200);
    setHours(c, oci.machine.id, 27);
    await cloudTick(c, 5_000, hz.agent);
    const warn = c.t.app.hzCore.alerts.active('cloud:budget');
    expect(warn?.level).toBe('warn');
    expect(c.t.app.hzCore.cloud.budget().state).toBe('warn');
    expect(machineOf(c, hz.machine.id).state).toBe('running');
    setHours(c, oci.machine.id, 40);
    await cloudTick(c, 5_000, hz.agent);
    const crit = c.t.app.hzCore.alerts.active('cloud:budget');
    expect(crit?.level).toBe('crit');
    expect(crit?.body).toContain('laufende Cloud-Server werden schlafen gelegt (nicht gelöscht)');
    for (const id of [hz.machine.id, oci.machine.id]) {
      expect(['stopping', 'deallocated']).toContain(machineOf(c, id).state);
    }
    await pass(c, 60_000);
    expect(machineOf(c, hz.machine.id).state).toBe('deallocated');
    expect(machineOf(c, oci.machine.id).state).toBe('deallocated');
    // Not deleted at the provider.
    expect(c.clouds.vmByName(hz.machine.name)?.status).toBe('off');
    expect(c.clouds.vmByName(oci.machine.name)?.status).toBe('off');
    const note = c.t.db.sqlite
      .prepare('SELECT body FROM alerts WHERE key = ? ORDER BY opened_at DESC')
      .get(`cloud:${hz.machine.id}:budget`) as { body: string };
    expect(note.body).toContain('Hetzner Cloud berechnet ihn auch ausgeschaltet weiter');
    // No new order without override; the override needs step-up.
    const size = 'cx23';
    const body = {
      provider: 'hetzner',
      name: 'hz-new',
      size,
      confirmEurPerHour: await priceOf(c, 'hetzner', size),
    };
    expect((await req(c, 'POST', '/api/cloud/machines', body)).json()).toMatchObject({
      error: 'over_budget',
    });
    expect(
      (await req(c, 'POST', '/api/cloud/machines', { ...body, overBudget: true })).statusCode,
    ).toBe(403);
    const ok = await withStepUp(c.t, () =>
      req(c, 'POST', '/api/cloud/machines', { ...body, overBudget: true }),
    );
    expect(ok.statusCode).toBe(202);
    expect(cloudMachineResponseSchema.parse(ok.json()).machine.budgetExempt).toBe(true);
    // Start with override: exempt this month, the hard stop leaves it running.
    const start = await withStepUp(c.t, () =>
      req(c, 'POST', `/api/cloud/machines/${oci.machine.id}/start`, { overBudget: true }),
    );
    expect(start.statusCode).toBe(202);
    for (let i = 0; i < 10 && c.clouds.vmByName(oci.machine.name)?.status !== 'running'; i++)
      await cloudTick(c);
    await oci.agent.reconnect(c);
    await untilState(c, oci.machine.id, 'running', oci.agent);
    await pass(c, 60_000, oci.agent);
    expect(machineOf(c, oci.machine.id).state).toBe('running');
    // Lifting the limit or switching the hard stop off: step-up.
    expect((await req(c, 'PUT', '/api/cloud/budget', { limitEur: 500 })).statusCode).toBe(403);
    expect((await req(c, 'PUT', '/api/cloud/budget', { hardStop: false })).statusCode).toBe(403);
    const raised = await withStepUp(c.t, () =>
      req(c, 'PUT', '/api/cloud/budget', { limitEur: 500 }),
    );
    expect(cloudBudgetSchema.parse(raised.json()).state).toBe('ok');
    await cloudTick(c, 5_000, oci.agent);
    expect(c.t.app.hzCore.alerts.active('cloud:budget')).toBeNull();
  });

  it('forecast: a Hetzner machine counts the whole month, Oracle the running share; per provider', async () => {
    const c = await setup();
    const hz = await runningAt(c, 'hetzner');
    agents.push(hz.agent);
    const b = cloudBudgetSchema.parse((await req(c, 'GET', '/api/cloud/budget')).json());
    expect(b.hardStop).toBe(true);
    expect(b.forecastEur).toBeGreaterThanOrEqual(b.monthEur);
    // Rest of November (from the 25th, 13:00) at 0,009 €/h plus the IPv4 share.
    expect(b.forecastEur).toBeGreaterThan(0.9);
    expect(b.forecastEur).toBeLessThan(5.5);
    expect(b.byProvider).toEqual([expect.objectContaining({ provider: 'hetzner', machines: 1 })]);
    // The legacy Azure budget field is the same total.
    const az = await req(c, 'GET', '/api/cloud/azure');
    expect(az.json()).toMatchObject({ budgetEurPerMonth: b.limitEur });
  });
});

describe('M33 machine settings', { timeout: 90_000 }, () => {
  it('deletion protection: no delete at all until switched off, switching off needs step-up', async () => {
    const c = await setup();
    const { machine, agent } = await runningAt(c, 'vultr', { protected: true });
    agents.push(agent);
    expect(machine.protected).toBe(true);
    const del = await withStepUp(c.t, () =>
      req(c, 'DELETE', `/api/cloud/machines/${machine.id}`, { confirmName: machine.name }),
    );
    expect(del.statusCode).toBe(409);
    expect(del.json()).toMatchObject({
      message: 'Löschschutz ist an: erst in den Einstellungen des Cloud-Servers ausschalten',
    });
    expect(
      (await req(c, 'PUT', `/api/cloud/machines/${machine.id}`, { protected: false })).statusCode,
    ).toBe(403);
    // Switching it on again never needs step-up.
    expect(
      (await req(c, 'PUT', `/api/cloud/machines/${machine.id}`, { protected: true })).statusCode,
    ).toBe(200);
    const off = await withStepUp(c.t, () =>
      req(c, 'PUT', `/api/cloud/machines/${machine.id}`, { protected: false }),
    );
    expect(off.statusCode).toBe(200);
    expect(cloudMachineResponseSchema.parse(off.json()).machine.protected).toBe(false);
    // Still: step-up and the name.
    expect(
      (await req(c, 'DELETE', `/api/cloud/machines/${machine.id}`, { confirmName: machine.name }))
        .statusCode,
    ).toBe(403);
    const wrong = await withStepUp(c.t, () =>
      req(c, 'DELETE', `/api/cloud/machines/${machine.id}`, { confirmName: 'hz-other' }),
    );
    expect(wrong.statusCode).toBe(400);
    const ok = await withStepUp(c.t, () =>
      req(c, 'DELETE', `/api/cloud/machines/${machine.id}`, { confirmName: machine.name }),
    );
    expect(ok.statusCode).toBe(202);
    const audit = c.t.db.sqlite
      .prepare(
        "SELECT details_json AS d FROM audit_log WHERE action = 'cloud.machine_updated' ORDER BY id",
      )
      .all() as { d: string }[];
    expect(audit.map((a) => JSON.parse(a.d).protected)).toEqual([true, false]);
  });

  it('auto-off at a time of day puts it to sleep once; a start afterwards that day stays on', async () => {
    const c = await setup();
    const { machine, agent } = await runningAt(c, 'oracle');
    agents.push(agent);
    followPower(c, agents);
    const at = localTime(c.t.clock.t + 10 * 60_000);
    const offAt = `${String(at.hour).padStart(2, '0')}:${String(at.minute).padStart(2, '0')}`;
    const weekday = at.weekday === 0 ? 7 : at.weekday;
    const other = weekday === 1 ? 2 : 1;
    // Another weekday only: nothing happens today.
    let res = await req(c, 'PUT', `/api/cloud/machines/${machine.id}`, {
      offAt,
      offDays: [other],
      idleMinutes: 0,
    });
    expect(res.statusCode).toBe(200);
    expect(cloudMachineResponseSchema.parse(res.json()).machine.autoOff).toEqual({
      offAt,
      offDays: [other],
    });
    await pass(c, 12 * 60_000, agent);
    expect(machineOf(c, machine.id).state).toBe('running');
    // Today: it was already past, the window starts with the next day; use a fresh time.
    const at2 = localTime(c.t.clock.t + 5 * 60_000);
    const offAt2 = `${String(at2.hour).padStart(2, '0')}:${String(at2.minute).padStart(2, '0')}`;
    res = await req(c, 'PUT', `/api/cloud/machines/${machine.id}`, { offAt: offAt2, offDays: [] });
    expect(res.statusCode).toBe(200);
    await pass(c, 7 * 60_000, agent);
    await untilState(c, machine.id, 'deallocated');
    const log = c.t.db.sqlite
      .prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'cloud.machine_auto_off'")
      .get() as { n: number };
    expect(log.n).toBe(1);
    // Started again the same day: stays on.
    expect((await req(c, 'POST', `/api/cloud/machines/${machine.id}/start`, {})).statusCode).toBe(
      202,
    );
    for (let i = 0; i < 10 && c.clouds.vmByName(machine.name)?.status !== 'running'; i++)
      await cloudTick(c);
    await agent.reconnect(c);
    await untilState(c, machine.id, 'running', agent);
    await pass(c, 10 * 60_000, agent);
    expect(machineOf(c, machine.id).state).toBe('running');
    // Invalid times are refused.
    expect(
      (await req(c, 'PUT', `/api/cloud/machines/${machine.id}`, { offAt: '24:00' })).statusCode,
    ).toBe(400);
    expect(
      (await req(c, 'PUT', `/api/cloud/machines/${machine.id}`, { offDays: [8] })).statusCode,
    ).toBe(400);
  });

  it('a provider module off: its routes 404, no orders; off is refused while it has machines', async () => {
    const c = await setup();
    const { agent, machine } = await runningAt(c, 'digitalocean');
    agents.push(agent);
    const off = await withStepUp(c.t, () =>
      req(c, 'PUT', '/api/settings/modules', { clouddigitalocean: false }),
    );
    expect(off.statusCode).toBe(409);
    expect(off.body).toContain('Erst alle Cloud-Server bei DigitalOcean löschen');
    expect((await req(c, 'PUT', '/api/settings/modules', { cloudvultr: false })).statusCode).toBe(
      200,
    );
    expect((await req(c, 'GET', '/api/cloud/vultr')).json()).toMatchObject({
      error: 'module_disabled',
    });
    expect((await req(c, 'GET', '/api/cloud/vultr/prices')).statusCode).toBe(404);
    const o = await req(c, 'POST', '/api/cloud/machines', {
      provider: 'vultr',
      name: 'hz-vu',
      size: 'vc2-2c-4gb',
      confirmEurPerHour: 0.0258,
    });
    expect(o.statusCode).toBe(409);
    expect(o.json()).toMatchObject({ message: 'Vultr ist unter Module ausgeschaltet' });
    const overview = await req(c, 'GET', '/api/cloud');
    expect(overview.json().providers.map((p: { provider: string }) => p.provider)).not.toContain(
      'vultr',
    );
    await until(() => machineOf(c, machine.id).state === 'running');
  });

  it('idle sleep at a provider that bills while off says so', async () => {
    const c = await setup();
    const m = await orderAt(c, 'hetzner', { idleMinutes: 5 });
    await untilState(c, m.id, 'installing', undefined, 40);
    const agent = new SimAgent(m.name);
    agents.push(agent);
    await agent.enroll(c, c.clouds.onboardingCode(m.name) ?? '');
    await untilState(c, m.id, 'running', agent);
    followPower(c, agents);
    await pass(c, 7 * 60_000, agent);
    await untilState(c, m.id, 'deallocated');
    const note = c.t.db.sqlite
      .prepare('SELECT body FROM alerts WHERE key = ?')
      .get(`cloud:${m.id}:sleep`) as { body: string };
    expect(note.body).toContain(
      'Hetzner Cloud berechnet ihn auch ausgeschaltet weiter; nur Löschen spart Geld.',
    );
  });

  it('a deleted machine keeps its month cost in the budget', async () => {
    const c = await setup();
    const { machine, agent } = await runningAt(c, 'oracle');
    agents.push(agent);
    followPower(c, agents);
    setHours(c, machine.id, 20);
    const before = c.t.app.hzCore.cloud.budget();
    expect(before.monthEur).toBeGreaterThan(0);
    const del = await withStepUp(c.t, () =>
      req(c, 'DELETE', `/api/cloud/machines/${machine.id}`, { confirmName: machine.name }),
    );
    expect(del.statusCode).toBe(202);
    for (let i = 0; i < 40 && c.t.app.hzCore.cloud.overview().machines.length > 0; i++)
      await cloudTick(c, 5_000);
    expect(c.t.app.hzCore.cloud.overview().machines).toHaveLength(0);
    const after = c.t.app.hzCore.cloud.budget();
    expect(after.monthEur).toBeGreaterThanOrEqual(before.monthEur);
    expect(after.forecastEur).toBeGreaterThanOrEqual(after.monthEur);
    expect(after.byProvider).toEqual([
      expect.objectContaining({ provider: 'oracle', machines: 0 }),
    ]);
  });

  it('a machine with this month override also wakes for a game start over budget', async () => {
    const c = await setup();
    const { machine, agent } = await runningAt(c, 'oracle');
    agents.push(agent);
    followPower(c, agents);
    expect((await req(c, 'POST', `/api/cloud/machines/${machine.id}/stop`)).statusCode).toBe(202);
    await pass(c, 60_000);
    await untilState(c, machine.id, 'deallocated');
    expect((await req(c, 'PUT', '/api/cloud/budget', { limitEur: 1 })).statusCode).toBe(200);
    setHours(c, machine.id, 60);
    const cloud = c.t.app.hzCore.cloud;
    expect(cloud.budget().state).toBe('over');
    const serverId = machineOf(c, machine.id).serverId ?? '';
    expect(cloud.startGate(serverId)).toBe('over_budget');
    // Started over budget with step-up this month: the gate lets it wake.
    cloud.meta.patch(machine.id, { budgetExemptMonth: localMonth(c) });
    expect(cloud.startGate(serverId)).toBe('wake');
  });

  it('Oracle: a network delete that keeps answering 409 gives up with a crit alert', async () => {
    const c = await setup();
    const m = await orderAt(c, 'oracle');
    await untilState(c, m.id, 'installing', undefined, 40);
    c.clouds.override = (r) =>
      r.method === 'DELETE' && r.path.includes('/subnets/')
        ? { status: 409, body: { code: 'IncorrectState', message: 'busy' } }
        : null;
    const del = await withStepUp(c.t, () =>
      req(c, 'DELETE', `/api/cloud/machines/${m.id}`, { confirmName: m.name }),
    );
    expect(del.statusCode).toBe(202);
    for (let i = 0; i < 60 && machineOf(c, m.id).state !== 'failed'; i++) await cloudTick(c, 5_000);
    const failed = machineOf(c, m.id);
    expect(failed.state).toBe('failed');
    expect(failed.error).toBe('Löschen beim Anbieter hängt fest');
    expect(c.t.app.hzCore.alerts.active(`cloud:${m.id}:failed`)?.level).toBe('crit');
    const tries = c.clouds.requests.filter(
      (r) => r.method === 'DELETE' && r.path.includes('/subnets/'),
    ).length;
    expect(tries).toBeLessThanOrEqual(40);
    // The admin fixes it at Oracle and deletes again: a fresh counter, everything goes.
    c.clouds.override = null;
    const again = await withStepUp(c.t, () =>
      req(c, 'DELETE', `/api/cloud/machines/${m.id}`, { confirmName: m.name }),
    );
    expect(again.statusCode).toBe(202);
    for (let i = 0; i < 40 && c.t.app.hzCore.cloud.overview().machines.length > 0; i++)
      await cloudTick(c, 5_000);
    expect(c.t.app.hzCore.cloud.overview().machines).toHaveLength(0);
    expect(c.clouds.oci_.size).toBe(0);
  });
});

function localMonth(c: ProviderSetup): string {
  const w = localTime(c.t.clock.t);
  return `${w.year}-${String(w.month).padStart(2, '0')}`;
}
