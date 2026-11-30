import { like } from 'drizzle-orm';
import { z } from 'zod';
import {
  DEVICE_SKIPPED,
  DEVICES_DISMISSED_MAX,
  DEVICES_KNOWN_MAX,
  NEW_DEVICES_MAX,
  newDevicesResponseSchema,
  type DeviceSource,
  type FritzDevice,
  type haAvailableEntitySchema,
  type NewDevice,
  type NewDevicesResponse,
} from '@hz/shared';
import type { Clock } from '../clock.js';
import { sha256Hex } from '../crypto.js';
import type { Db } from '../db/index.js';
import { settings } from '../db/schema.js';
import { readSetting, writeSetting } from '../db/settings.js';
import { HttpError } from '../http/errors.js';

/**
 * M39 "Neues Gerät erkannt → anbinden?" (docs/M39-KOMFORT-PLAN.md). Reads only what the
 * hub already has: the FRITZ!Box host list of the M14 integration and the Home Assistant
 * entities of M8, each only while its module is on. Nothing is scanned and nothing is
 * enrolled: "Anbinden" in the web opens the M11 dialog, which asks for a code itself.
 *
 * Stored in `settings` (`comfort.devices`, no migration): per source whether the
 * baseline was taken, the ids seen (sha256 prefix, never a MAC) and the dismissed ids.
 */

export const DEVICES_SETTING = 'comfort.devices';

type HaAvailableEntity = z.infer<typeof haAvailableEntitySchema>;

const idList = z.array(z.string().regex(/^[a-f0-9]{16}$/));
const storedSchema = z.object({
  baseline: z.array(z.enum(['fritzbox', 'homeassistant'])).default([]),
  /** id -> first seen (ms); 0 = there when the source was first read (never new). */
  known: z.record(z.string().regex(/^[a-f0-9]{16}$/), z.number().int().nonnegative()).default({}),
  dismissed: idList.default([]),
});
type Stored = z.infer<typeof storedSchema>;

export interface DevicesDeps {
  db: Db;
  now: Clock;
  /** Host list of the box; null while module fritzbox is off or not set up. */
  fritz: () => Promise<FritzDevice[] | null>;
  /** Entities HA offers; null while module homeassistant is off or not connected. */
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

export const deviceId = (source: DeviceSource, key: string): string =>
  sha256Hex(`${source}:${key.toLowerCase()}`).slice(0, 16);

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

  private read(): Stored {
    const parsed = storedSchema.safeParse(readSetting(this.deps.db, DEVICES_SETTING));
    return parsed.success ? parsed.data : { baseline: [], known: {}, dismissed: [] };
  }

  private write(s: Stored): void {
    // Keep the lists bounded: the oldest ids go first.
    const known = Object.entries(s.known)
      .sort((a, b) => b[1] - a[1])
      .slice(0, DEVICES_KNOWN_MAX);
    writeSetting(
      this.deps.db,
      DEVICES_SETTING,
      {
        baseline: s.baseline,
        known: Object.fromEntries(known),
        dismissed: s.dismissed.slice(-DEVICES_DISMISSED_MAX),
      },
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
          id: deviceId('fritzbox', key),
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
          id: deviceId('homeassistant', e.entityId),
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

  /** Current hints. Takes the baseline of a source on its first read. */
  async list(): Promise<NewDevicesResponse> {
    const now = this.deps.now();
    const s = this.read();
    const { list, sources } = await this.candidates();
    let changed = false;
    const dismissed = new Set(s.dismissed);
    const out: NewDevice[] = [];
    const seen = new Set<string>();
    for (const c of list) {
      if (seen.has(c.id)) continue;
      seen.add(c.id);
      let first = s.known[c.id];
      if (first === undefined) {
        // Baseline: everything there on the first read of a source is not new.
        first = s.baseline.includes(c.source) ? now : 0;
        s.known[c.id] = first;
        changed = true;
      }
      if (first === 0 || dismissed.has(c.id)) continue;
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
      if (!s.baseline.includes(src)) {
        s.baseline.push(src);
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

  /** "Ignorieren": the id stays hidden for good. Only ids the hub has seen. */
  async dismiss(id: string): Promise<NewDevicesResponse> {
    const s = this.read();
    const first = s.known[id];
    if (first === undefined || first === 0) throw new HttpError(404, 'not_found');
    if (!s.dismissed.includes(id)) {
      s.dismissed.push(id);
      this.write(s);
    }
    return this.list();
  }
}
