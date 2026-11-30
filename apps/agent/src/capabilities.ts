import { randomBytes } from 'node:crypto';
import { chmod, mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

/**
 * Capabilities the admin switched on from the Zentrale (2026-11-30, "Freunde-Zugang per
 * Knopf"): only `share` so far. Kept in /data/capabilities.json next to agent.json. The
 * env flags (HZ_AGENT_ALLOW_SHARE=1 from install-agent.sh --share) still win: a server
 * set up with the flag stays allowed, a remote "off" cannot take it back.
 * HZ_AGENT_NO_REMOTE_CAPABILITIES=1 on the server ignores this file completely.
 */
export const capabilitiesFileSchema = z.strictObject({
  share: z.boolean(),
  savedAt: z.iso.datetime(),
});
export type CapabilitiesFile = z.infer<typeof capabilitiesFileSchema>;

export const CAPABILITIES_FILE = 'capabilities.json';

export async function loadCapabilities(dataDir: string): Promise<{ share: boolean }> {
  let raw: string;
  try {
    raw = await readFile(path.join(dataDir, CAPABILITIES_FILE), 'utf8');
  } catch {
    return { share: false };
  }
  try {
    const parsed = capabilitiesFileSchema.safeParse(JSON.parse(raw));
    return { share: parsed.success ? parsed.data.share : false };
  } catch {
    return { share: false };
  }
}

/** Atomic write like saveState: exclusive 0600 temp file, fsync, rename. */
export async function saveCapabilities(dataDir: string, share: boolean): Promise<void> {
  const body: CapabilitiesFile = { share, savedAt: new Date().toISOString() };
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const target = path.join(dataDir, CAPABILITIES_FILE);
  const tmp = path.join(dataDir, `.${CAPABILITIES_FILE}.${randomBytes(6).toString('hex')}.tmp`);
  const fh = await open(tmp, 'wx', 0o600);
  try {
    await fh.writeFile(`${JSON.stringify(body)}\n`, 'utf8');
    await fh.sync();
  } catch (err) {
    await fh.close();
    await unlink(tmp).catch(() => undefined);
    throw err;
  }
  await fh.close();
  await chmod(tmp, 0o600);
  await rename(tmp, target);
}

/** Live view of the share capability: env flag or remote grant (unless remote is off). */
export class ShareCapability {
  private remote: boolean;
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly o: {
      dataDir: string;
      /** HZ_AGENT_ALLOW_SHARE=1. */
      env: boolean;
      /** HZ_AGENT_NO_REMOTE_CAPABILITIES=1: the Zentrale cannot switch anything. */
      remoteDisabled: boolean;
      initial: boolean;
    },
  ) {
    this.remote = o.remoteDisabled ? false : o.initial;
  }

  get allowed(): boolean {
    return this.o.env || this.remote;
  }

  /** "fixed": the env flag decides (or remote switching is off on this server). */
  get fixed(): boolean {
    return this.o.env || this.o.remoteDisabled;
  }

  /** Stores the admin's choice. Returns the resulting state; never throws on "fixed". */
  set(allow: boolean): Promise<{ share: boolean; fixed: boolean; changed: boolean }> {
    // One change at a time, so file and memory always end on the same value.
    const run = this.queue.then(async () => {
      if (this.fixed) return { share: this.allowed, fixed: true, changed: false };
      const before = this.allowed;
      await saveCapabilities(this.o.dataDir, allow);
      this.remote = allow;
      return { share: this.allowed, fixed: false, changed: before !== this.allowed };
    });
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}
