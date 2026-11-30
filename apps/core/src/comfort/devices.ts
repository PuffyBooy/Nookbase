import { like } from 'drizzle-orm';
import { z } from 'zod';
import {
  DEVICE_SKIPPED,
  DEVICES_FRESH_MAX,
  DEVICES_QUIET_MAX,
  NEW_DEVICES_MAX,
  newDevicesResponseSchema,
  type DeviceSource,
  type FritzDevice,
  type haAvailableEntitySchema,
  type NewDevice,
  type NewDevicesResponse,
} from '@hz/shared';
import type { Clock } from '../clock.js';
import { hmacSha256Hex } from '../crypto.js';
import type { Db } from '../db/index.js';
import { settings } from '../db/schema.js';
import { readSetting, writeSetting } from '../db/settings.js';
import { HttpError } from '../http/errors.js';

/**
 * M39 "Neues Gerät erkannt → anbinden?" (docs/M39-KOMFORT-PLAN.md). Reads only what the
 * hub already has: the FRITZ!Box host list of the M14 integration and the Home Assistant
 * entities of M8, each only while its module is on and the source answered. Nothing is
 * scanned and nothing is enrolled: "Anbinden" in the web opens the M11 dialog, which
 * asks for a code itself.
 *
 * Stored in `settings` (`comfort.devices`, no migration). Ids are an HMAC with a key
 * derived from HZ_SECRET_KEY (never a MAC, not guessable from one):
 * - `sources`: the sources whose baseline was taken,
 * - `quiet`: ids never shown again (the baseline and everything dismissed), kept as
 *   long as possible; only beyond DEVICES_QUIET_MAX the oldest go,
 * - `fresh`: [id, first seen] of devices that showed up after the baseline; trimmed
 *   oldest first beyond DEVICES_FRESH_MAX.
 */

export const DEVICES_SETTING = 'comfort.devices';

type HaAvailableEntity = z.infer<typeof haAvailableEntitySchema>;

const idSchema = z.string().regex(/^[a-f0-9]{16}$/);
const storedSchema = z.object({
  sources: z.array(z.enum(['fritzbox', 'homeassistant'])).default([]),
  quiet: z.array(idSchema).default([]),
  fresh: z.array(z.tuple([idSchema, z.number().int().nonnegative()])).default([]),
});

interface State {
  sources: DeviceSource[];
  quiet: Set<string>;
  /** Insertion order = first seen. */
  fresh: Map<string, number>;
}

export interface DevicesDeps {
  db: Db;
  now: Clock;
  /** Key for the device ids (deriveSubkey of HZ_SECRET_KEY). */
  idKey: Buffer;
  /**
   * Host list of the box; null while module fritzbox is off, not set up, never fetched
   * or failing (an unavailable source never takes a baseline).
   */
  fritz: () => Promise<FritzDevice[] | null>;
  /** Entities HA offers; null while module homeassistant is off, not connected or empty. */
  ha: () => HaAvailableEntity[] | null;
  /** Names of the servers (a device with such a host name is already connected). */
  serverNames: () => string[];
}

interface Candidate {
  id: string;
  source: DeviceSource;
  name: string;
  detail: string;
  ip: string | null;
  enrollable: boolean;
}

/** The box's list, or null while it never answered or is failing (no empty baseline). */
export function fritzDevicesOf(st: {
  fetchedAt: string | null;
  error: string | null;
  devices: FritzDevice[];
}): FritzDevice[] | null {
  return st.fetchedAt === null || st.error !== null ? null : st.devices;
}

/** HA entities, or null while the cache is empty (not loaded yet). */
export function haEntitiesOf(list: HaAvailableEntity[]): HaAvailableEntity[] | null {
  return list.length > 0 ? list : null;
}

export const DEVICE_ID_INFO = 'hz:comfort-device-id:v1';

export const deviceId = (idKey: Buffer, source: DeviceSource, key: string): string =>
  hmacSha256Hex(idKey, `${source}:${key.toLowerCase()}`).slice(0, 16);

const IFACE: Record<FritzDevice['interface'], string> = {
  lan: 'LAN',
  wlan: 'WLAN',
  other: 'Heimnetz',
};

/** MACs of the servers' Wake-on-LAN entries (`wol.<serverId>`). */
function wolMacs(db: Db): Set<string> {
  const out = new Set<string>();
  const rows = db.select().from(settings).where(like(settings.key, 'wol.%')).all();
  for (const r of rows) {
    try {
      const v = z.object({ mac: z.string() }).safeParse(JSON.parse(r.valueJson));
      if (v.success) out.add(v.data.mac.toUpperCase());
    } catch {
      // A broken entry counts as not set up.
    }
  }
  return out;
}

export class NewDeviceService {
  constructor(private readonly deps: DevicesDeps) {}

  private read(): State {
    const p = storedSchema.safeParse(readSetting(this.deps.db, DEVICES_SETTING));
    const d = p.success ? p.data : { sources: [], quiet: [], fresh: [] };
    return { sources: d.sources, quiet: new Set(d.quiet), fresh: new Map(d.fresh) };
  }

  private write(s: State): void {
    // Bounded: the oldest fresh ids go first; quiet ids (baseline, dismissed) only
    // beyond their own, generous limit.
    const fresh = [...s.fresh].slice(-DEVICES_FRESH_MAX);
    const quiet = [...s.quiet].slice(-DEVICES_QUIET_MAX);
    writeSetting(
      this.deps.db,
      DEVICES_SETTING,
      { sources: s.sources, quiet, fresh },
      this.deps.now(),
    );
  }

  private async candidates(): Promise<{ list: Candidate[]; sources: DeviceSource[] }> {
    const list: Candidate[] = [];
    const sources: DeviceSource[] = [];
    const servers = new Set(this.deps.serverNames().map((n) => n.toLowerCase()));
    // A box that does not answer is no source this time (never an error for the page).
    const fritz = await this.deps.fritz().catch((): FritzDevice[] | null => null);
    if (fritz) {
      sources.push('fritzbox');
      const macs = wolMacs(this.deps.db);
      for (const d of fritz) {
        const key = d.mac ?? d.name;
        if (!key) continue;
        if (servers.has(d.name.toLowerCase())) continue;
        if (d.mac && macs.has(d.mac.toUpperCase())) continue;
        list.push({
          id: deviceId(this.deps.idKey, 'fritzbox', key),
          source: 'fritzbox',
          name: d.name || 'Unbekanntes Gerät',
          detail: `${IFACE[d.interface]}${d.active ? '' : ', gerade nicht verbunden'}`,
          ip: d.ip,
          enrollable: true,
        });
      }
    }
    const ha = this.deps.ha();
    if (ha) {
      sources.push('homeassistant');
      for (const e of ha) {
        list.push({
          id: deviceId(this.deps.idKey, 'homeassistant', e.entityId),
          source: 'homeassistant',
          name: e.name,
          detail: e.area ? `Home Assistant, ${e.area}` : 'Home Assistant',
          ip: null,
          enrollable: false,
        });
      }
    }
    return { list, sources };
  }

  /** Current hints. Takes the baseline of a source on its first successful read. */
  async list(): Promise<NewDevicesResponse> {
    const { list, sources } = await this.candidates();
    // Read the settings only after the await, and write without another await in
    // between: a dismiss that ran meanwhile is never overwritten.
    const now = this.deps.now();
    const s = this.read();
    let changed = false;
    const out: NewDevice[] = [];
    const seen = new Set<string>();
    for (const c of list) {
      if (seen.has(c.id)) continue;
      seen.add(c.id);
      if (s.quiet.has(c.id)) continue;
      let first = s.fresh.get(c.id);
      if (first === undefined) {
        changed = true;
        // Baseline: everything there on the first read of a source is not new.
        if (!s.sources.includes(c.source)) {
          s.quiet.add(c.id);
          continue;
        }
        first = now;
        s.fresh.set(c.id, first);
      }
      out.push({
        id: c.id,
        source: c.source,
        name: c.name.slice(0, 200),
        detail: c.detail,
        ip: c.ip,
        firstSeenAt: new Date(first).toISOString(),
        enrollable: c.enrollable,
      });
    }
    for (const src of sources) {
      if (!s.sources.includes(src)) {
        s.sources.push(src);
        changed = true;
      }
    }
    if (changed) this.write(s);
    out.sort((a, b) => b.firstSeenAt.localeCompare(a.firstSeenAt) || a.id.localeCompare(b.id));
    return newDevicesResponseSchema.parse({
      devices: out.slice(0, NEW_DEVICES_MAX),
      sources,
      skipped: [...DEVICE_SKIPPED],
    });
  }

  /** "Ignorieren": the id is never shown again. Only ids shown as new (404 otherwise). */
  async dismiss(id: string): Promise<NewDevicesResponse> {
    const s = this.read();
    if (!s.fresh.has(id)) throw new HttpError(404, 'not_found');
    s.fresh.delete(id);
    s.quiet.add(id);
    this.write(s);
    return this.list();
  }
}
