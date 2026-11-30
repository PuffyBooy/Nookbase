import { eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  NAS_ALERT_PREFIX,
  NAS_MAX_MOUNTS,
  NAS_MOUNT_ROOT,
  nasAlertKey,
  nasMountInputSchema,
  nasMountNameSchema,
  nasMountStatusSchema,
  nasSshErrorSchema,
  nasSshInputSchema,
  nasSshStatusSchema,
  nasStatusDataSchema,
  smbVersionSchema,
  sshFingerprintSchema,
  type NasMountInput,
  type NasMountStatus,
  type NasResponse,
  type NasSshError,
  type NasSshInput,
  type NasSshScanResponse,
} from '@hz/shared';
import type { FastifyBaseLogger } from 'fastify';
import type { AgentHub } from '../agents/hub.js';
import type { AlertService } from '../alerts/service.js';
import type { Clock } from '../clock.js';
import type { SecretBox } from '../crypto.js';
import { writeAudit } from '../db/audit.js';
import type { Db } from '../db/index.js';
import { servers } from '../db/schema.js';
import { readSetting, writeSetting } from '../db/settings.js';
import {
  SshFailure,
  authorizedKeyLine,
  collectStatus,
  generateSshKey,
  type SshClient,
} from './nas-ssh.js';

/**
 * M41 NAS-Integration tiefer (contract in @hz/shared api/nas.ts, agent-nas.ts).
 * Part of module `storage`; everything lives in the settings table (no migration).
 *
 * Secrets: the SMB password of each mount and the SSH private key are stored
 * AES-256-GCM encrypted with their own AAD and are never returned, logged or
 * audited. The SMB password goes to the agent only when it is set or when the
 * agent reports that its credentials file is missing.
 *
 * Every 5 minutes: nas.status for each server with mounts; a share that should be
 * mounted (wanted && autoRemount) but is not is mounted again; down/stale -> warn
 * alert, OK once it is back. Every 15 minutes the SSH status is refreshed when SSH
 * is set up and a host key is pinned; a changed host key raises a crit alert.
 */

const MOUNTS_KEY = 'nas_mounts';
const MOUNTS_STATE_KEY = 'nas_mounts_state';
const SSH_KEY = 'nas_ssh';
const SSH_STATE_KEY = 'nas_ssh_state';
const MOUNT_CHECK_MS = 5 * 60_000;
const SSH_CHECK_MS = 15 * 60_000;
const STATUS_TIMEOUT_MS = 30_000;
const MOUNT_TIMEOUT_MS = 60_000;

const storedMountSchema = z.object({
  name: nasMountNameSchema,
  serverId: z.string(),
  host: z.string(),
  share: z.string(),
  username: z.string(),
  domain: z.string().nullable(),
  passwordEnc: z.string(),
  vers: smbVersionSchema,
  readOnly: z.boolean(),
  uid: z.number().int(),
  gid: z.number().int(),
  autoRemount: z.boolean(),
  /** The admin wants it mounted (false after "Aushängen"). */
  wanted: z.boolean(),
});
type StoredMount = z.infer<typeof storedMountSchema>;
const mountsSchema = z.object({ mounts: z.array(storedMountSchema).max(NAS_MAX_MOUNTS) });
const mountsStateSchema = z.record(
  z.string(),
  z.object({ status: nasMountStatusSchema.nullable(), statusAt: z.number().nullable() }),
);

const storedSshSchema = z.object({
  host: z.string().nullable(),
  port: z.number().int(),
  username: z.string().nullable(),
  keyEnc: z.string().nullable(),
  publicKey: z.string().nullable(),
  keyCreatedAt: z.number().nullable(),
  hostKey: z
    .object({ fingerprint: sshFingerprintSchema, algo: z.string(), pinnedAt: z.number() })
    .nullable(),
});
type StoredSsh = z.infer<typeof storedSshSchema>;
const SSH_DEFAULTS: StoredSsh = {
  host: null,
  port: 22,
  username: null,
  keyEnc: null,
  publicKey: null,
  keyCreatedAt: null,
  hostKey: null,
};
const sshStateSchema = z.object({
  status: nasSshStatusSchema.nullable(),
  statusAt: z.number().nullable(),
  error: nasSshErrorSchema.nullable(),
  errorAt: z.number().nullable(),
});
type SshState = z.infer<typeof sshStateSchema>;

export class NasError extends Error {
  constructor(
    public readonly code:
      | 'unknown_server'
      | 'password_required'
      | 'not_found'
      | 'offline'
      | 'not_configured'
      | 'busy'
      | 'fingerprint_changed'
      | 'too_many',
  ) {
    super(code);
    this.name = 'NasError';
  }
}

export interface NasDeps {
  db: Db;
  hub: AgentHub;
  alerts: AlertService;
  box: SecretBox;
  now: Clock;
  ssh: SshClient;
  log: FastifyBaseLogger;
}

const mountAad = (name: string) => `settings.nas_mounts:${name}`;
const SSH_AAD = 'settings.nas_ssh.key';

export class NasService {
  private moduleOn = true;
  private sshRunning = false;
  private lastMountCheck = 0;
  private lastSshCheck = 0;
  private ticking = false;

  constructor(private readonly deps: NasDeps) {}

  setEnabled(on: boolean): void {
    this.moduleOn = on;
    if (!on) this.deps.alerts.resolveAllWithPrefix(NAS_ALERT_PREFIX);
  }

  // ---- storage ----------------------------------------------------------------------

  private mounts(): StoredMount[] {
    const r = mountsSchema.safeParse(readSetting(this.deps.db, MOUNTS_KEY));
    return r.success ? r.data.mounts : [];
  }
  private saveMounts(list: StoredMount[]): void {
    writeSetting(this.deps.db, MOUNTS_KEY, { mounts: list }, this.deps.now());
  }
  private mountsState(): z.infer<typeof mountsStateSchema> {
    const r = mountsStateSchema.safeParse(readSetting(this.deps.db, MOUNTS_STATE_KEY));
    return r.success ? r.data : {};
  }
  private saveMountStatus(name: string, status: NasMountStatus | null): void {
    const st = Object.fromEntries(Object.entries(this.mountsState()).filter(([k]) => k !== name));
    if (status !== null) st[name] = { status, statusAt: this.deps.now() };
    writeSetting(this.deps.db, MOUNTS_STATE_KEY, st, this.deps.now());
  }
  private ssh(): StoredSsh {
    const r = storedSshSchema.safeParse(readSetting(this.deps.db, SSH_KEY));
    return r.success ? r.data : { ...SSH_DEFAULTS };
  }
  private saveSsh(s: StoredSsh): void {
    writeSetting(this.deps.db, SSH_KEY, s, this.deps.now());
  }
  private sshState(): SshState {
    const r = sshStateSchema.safeParse(readSetting(this.deps.db, SSH_STATE_KEY));
    return r.success ? r.data : { status: null, statusAt: null, error: null, errorAt: null };
  }
  private saveSshState(patch: Partial<SshState>): void {
    writeSetting(this.deps.db, SSH_STATE_KEY, { ...this.sshState(), ...patch }, this.deps.now());
  }
  private serverName(id: string): string {
    return (
      this.deps.db.select({ name: servers.name }).from(servers).where(eq(servers.id, id)).get()
        ?.name ?? id
    );
  }
  private audit(action: string, target: string | null, details?: Record<string, unknown>): void {
    writeAudit(this.deps.db, this.deps.now(), {
      actor: 'admin',
      action,
      ...(target ? { target } : {}),
      ...(details ? { details } : {}),
    });
  }

  // ---- view -------------------------------------------------------------------------

  view(): NasResponse {
    const state = this.mountsState();
    const ssh = this.ssh();
    const sshSt = this.sshState();
    return {
      mountRoot: NAS_MOUNT_ROOT,
      mounts: this.mounts().map((m) => ({
        name: m.name,
        serverId: m.serverId,
        serverName: this.serverName(m.serverId).slice(0, 64),
        online: this.deps.hub.isConnected(m.serverId),
        host: m.host,
        share: m.share,
        username: m.username,
        domain: m.domain,
        passwordSet: m.passwordEnc.length > 0,
        vers: m.vers,
        readOnly: m.readOnly,
        uid: m.uid,
        gid: m.gid,
        autoRemount: m.autoRemount,
        path: `${NAS_MOUNT_ROOT}/${m.name}`,
        status: state[m.name]?.status ?? null,
        statusAt: state[m.name]?.statusAt ?? null,
      })),
      ssh: {
        host: ssh.host,
        port: ssh.port,
        username: ssh.username,
        authorizedKey: ssh.publicKey ? authorizedKeyLine(ssh.publicKey) : null,
        keyCreatedAt: ssh.keyCreatedAt,
        hostKey: ssh.hostKey,
        running: this.sshRunning,
        status: sshSt.status,
        statusAt: sshSt.statusAt,
        error: sshSt.error,
        errorAt: sshSt.errorAt,
      },
    };
  }

  /** Server that mounts this share (backup target selection, M13b), null when unknown. */
  serverOf(name: string): string | null {
    return this.mounts().find((m) => m.name === name)?.serverId ?? null;
  }

  // ---- mounts -----------------------------------------------------------------------

  private find(name: string): StoredMount {
    const m = this.mounts().find((x) => x.name === name);
    if (!m) throw new NasError('not_found');
    return m;
  }

  private agentParams(m: StoredMount, withPassword: boolean) {
    return {
      name: m.name,
      host: m.host,
      share: m.share,
      username: m.username,
      domain: m.domain,
      vers: m.vers,
      readOnly: m.readOnly,
      uid: m.uid,
      gid: m.gid,
      ...(withPassword ? { password: this.deps.box.decrypt(m.passwordEnc, mountAad(m.name)) } : {}),
    };
  }

  /** Creates or changes a mount and mounts it. Throws NasError. */
  async putMount(name: string, input: NasMountInput): Promise<void> {
    const v = nasMountInputSchema.parse(input);
    const known = this.deps.db
      .select({ id: servers.id })
      .from(servers)
      .where(eq(servers.id, v.serverId))
      .get();
    if (!known) throw new NasError('unknown_server');
    const list = this.mounts();
    const old = list.find((m) => m.name === name);
    if (!old && list.length >= NAS_MAX_MOUNTS) throw new NasError('too_many');
    // Like the integrations: a new host, share, user or server drops the old password.
    const sameTarget =
      !!old &&
      old.serverId === v.serverId &&
      old.host === v.host &&
      old.share === v.share &&
      old.username === v.username &&
      old.domain === v.domain;
    if (v.password === undefined && !sameTarget) throw new NasError('password_required');
    const passwordEnc =
      v.password !== undefined
        ? this.deps.box.encrypt(v.password, mountAad(name))
        : (old?.passwordEnc ?? '');
    const next: StoredMount = {
      name,
      serverId: v.serverId,
      host: v.host,
      share: v.share,
      username: v.username,
      domain: v.domain,
      passwordEnc,
      vers: v.vers,
      readOnly: v.readOnly,
      uid: v.uid,
      gid: v.gid,
      autoRemount: v.autoRemount,
      wanted: true,
    };
    // A changed target: take the old mount down first (on its old server). With the old
    // server offline its mount and credentials file would stay behind: refuse.
    if (old && !sameTarget) {
      if (!this.deps.hub.isConnected(old.serverId)) throw new NasError('offline');
      const moved = old.serverId !== v.serverId;
      const down = nasMountStatusSchema.parse(
        await this.deps.hub.call(
          old.serverId,
          'nas.unmount',
          { name, forget: moved },
          {
            timeoutMs: MOUNT_TIMEOUT_MS,
          },
        ),
      );
      if (
        down.state === 'mounted' ||
        down.state === 'read_only' ||
        down.state === 'stale' ||
        (moved && down.credentials)
      ) {
        this.saveMountStatus(name, down);
        throw new NasError('busy');
      }
    }
    this.saveMounts([...list.filter((m) => m.name !== name), next]);
    this.audit(old ? 'storage.nas.mount.update' : 'storage.nas.mount.create', name, {
      serverId: v.serverId,
      host: v.host,
      share: v.share,
      readOnly: v.readOnly,
      passwordChanged: v.password !== undefined,
    });
    if (this.deps.hub.isConnected(v.serverId)) {
      // The password always goes along here: the admin just confirmed it with step-up.
      await this.runMount(next, true);
    }
  }

  /** Mount again (or check); sends the password only if the agent lost the file. */
  async mount(name: string): Promise<void> {
    const list = this.mounts();
    const m = this.find(name);
    if (!this.deps.hub.isConnected(m.serverId)) throw new NasError('offline');
    if (!m.wanted) {
      this.saveMounts(list.map((x) => (x.name === name ? { ...x, wanted: true } : x)));
      this.audit('storage.nas.mount.mount', name);
    }
    await this.runMount({ ...m, wanted: true }, false);
  }

  private async runMount(m: StoredMount, withPassword: boolean): Promise<NasMountStatus> {
    let status = nasMountStatusSchema.parse(
      await this.deps.hub.call(m.serverId, 'nas.mount', this.agentParams(m, withPassword), {
        timeoutMs: MOUNT_TIMEOUT_MS,
      }),
    );
    if (status.error === 'no_credentials' && !withPassword && m.passwordEnc) {
      status = nasMountStatusSchema.parse(
        await this.deps.hub.call(m.serverId, 'nas.mount', this.agentParams(m, true), {
          timeoutMs: MOUNT_TIMEOUT_MS,
        }),
      );
    }
    this.saveMountStatus(m.name, status);
    this.alertMount(m, status);
    return status;
  }

  async unmount(name: string): Promise<void> {
    const m = this.find(name);
    if (!this.deps.hub.isConnected(m.serverId)) throw new NasError('offline');
    this.saveMounts(this.mounts().map((x) => (x.name === name ? { ...x, wanted: false } : x)));
    this.audit('storage.nas.mount.unmount', name);
    const status = nasMountStatusSchema.parse(
      await this.deps.hub.call(
        m.serverId,
        'nas.unmount',
        { name, forget: false },
        {
          timeoutMs: MOUNT_TIMEOUT_MS,
        },
      ),
    );
    this.saveMountStatus(name, status);
    this.deps.alerts.resolve(nasAlertKey({ kind: 'mount', name }));
  }

  /** Unmount, delete the credentials file on the server and forget the mount. */
  async remove(name: string): Promise<void> {
    const m = this.find(name);
    // The credentials file must go too: never leave it behind on an offline server.
    if (!this.deps.hub.isConnected(m.serverId)) throw new NasError('offline');
    const status = nasMountStatusSchema.parse(
      await this.deps.hub.call(
        m.serverId,
        'nas.unmount',
        { name, forget: true },
        {
          timeoutMs: MOUNT_TIMEOUT_MS,
        },
      ),
    );
    if (status.state === 'mounted' || status.state === 'read_only' || status.credentials) {
      this.saveMountStatus(name, status);
      throw new NasError('busy');
    }
    this.saveMounts(this.mounts().filter((x) => x.name !== name));
    this.saveMountStatus(name, null);
    this.deps.alerts.resolve(nasAlertKey({ kind: 'mount', name }));
    this.audit('storage.nas.mount.delete', name);
  }

  private alertMount(m: StoredMount, s: NasMountStatus): void {
    if (!this.moduleOn) return;
    const key = nasAlertKey({ kind: 'mount', name: m.name });
    const server = this.serverName(m.serverId);
    if (s.state === 'mounted' || s.state === 'read_only') {
      this.deps.alerts.resolve(key, {
        title: `NAS-Freigabe ${m.name} wieder eingebunden`,
        body: `${m.share} ist auf ${server} wieder unter ${s.path} erreichbar.`,
      });
      return;
    }
    if (!m.wanted) return;
    const why: Record<NonNullable<NasMountStatus['error']>, string> = {
      cifs_missing: 'Auf dem Server fehlt cifs-utils (sudo apt install cifs-utils).',
      auth: 'Benutzer oder Passwort wurden vom NAS abgelehnt.',
      unreachable: 'Das NAS oder die Freigabe ist nicht erreichbar.',
      busy: 'Die Freigabe wird noch benutzt.',
      no_credentials: 'Die Zugangsdaten fehlen auf dem Server, bitte neu speichern.',
      host_exec: 'Der Agent darf keine Befehle auf dem Host ausführen (HZ_AGENT_HOST_EXEC).',
      failed: 'Einbinden fehlgeschlagen.',
    };
    const body =
      s.state === 'stale'
        ? `Die Freigabe ${m.share} auf ${server} antwortet nicht mehr (NAS aus oder Netz weg).`
        : `${s.error ? why[s.error] : 'Die Freigabe ist nicht eingebunden.'} Es wird nichts dorthin geschrieben.`;
    this.deps.alerts.raise(
      key,
      'warn',
      `NAS-Freigabe ${m.name} auf ${server} nicht eingebunden`,
      body,
      m.serverId,
      'system',
    );
  }

  /** Called every minute by the scheduler. */
  async tick(): Promise<void> {
    if (!this.moduleOn || this.ticking) return;
    this.ticking = true;
    try {
      const now = this.deps.now();
      if (now - this.lastMountCheck >= MOUNT_CHECK_MS) {
        this.lastMountCheck = now;
        await this.checkMounts();
      }
      const ssh = this.ssh();
      if (ssh.host && ssh.keyEnc && ssh.hostKey && now - this.lastSshCheck >= SSH_CHECK_MS) {
        this.lastSshCheck = now;
        await this.refresh().catch(() => undefined);
      }
    } finally {
      this.ticking = false;
    }
  }

  /** Status of all mounts; remounts what should be mounted. */
  async checkMounts(): Promise<void> {
    const byServer = new Map<string, StoredMount[]>();
    for (const m of this.mounts())
      byServer.set(m.serverId, [...(byServer.get(m.serverId) ?? []), m]);
    for (const [serverId, list] of byServer) {
      if (!this.deps.hub.isConnected(serverId)) continue;
      try {
        const data = nasStatusDataSchema.parse(
          await this.deps.hub.call(
            serverId,
            'nas.status',
            { names: list.map((m) => m.name) },
            {
              timeoutMs: STATUS_TIMEOUT_MS,
            },
          ),
        );
        for (const m of list) {
          const s = data.mounts.find((x) => x.name === m.name);
          if (!s) continue;
          const down = s.state === 'missing' || s.state === 'not_mounted';
          if (down && m.wanted && m.autoRemount) {
            // The share was lost: tell the admin first, then mount again (OK alert on success).
            this.saveMountStatus(m.name, s);
            this.alertMount(m, s);
            await this.runMount(m, false).catch((err: unknown) =>
              this.logError(err, 'nas remount failed'),
            );
          } else {
            this.saveMountStatus(m.name, s);
            this.alertMount(m, s);
          }
        }
      } catch (err) {
        this.logError(err, 'nas status failed');
      }
    }
  }

  // ---- SSH --------------------------------------------------------------------------

  putSsh(input: NasSshInput): void {
    const v = nasSshInputSchema.parse(input);
    const old = this.ssh();
    const moved = old.host !== v.host || old.port !== v.port;
    this.saveSsh({
      ...old,
      host: v.host,
      port: v.port,
      username: v.username,
      // Another address: the pinned host key no longer applies.
      hostKey: moved ? null : old.hostKey,
    });
    if (moved) this.saveSshState({ status: null, statusAt: null, error: null, errorAt: null });
    this.audit('storage.nas.ssh.update', null, { host: v.host, port: v.port, hostKeyReset: moved });
  }

  newKey(): void {
    const pair = generateSshKey();
    this.saveSsh({
      ...this.ssh(),
      keyEnc: this.deps.box.encrypt(pair.privateKey, SSH_AAD),
      publicKey: pair.publicKey,
      keyCreatedAt: this.deps.now(),
    });
    this.audit('storage.nas.ssh.key', null);
  }

  deleteSsh(): void {
    this.saveSsh({ ...SSH_DEFAULTS });
    this.saveSshState({ status: null, statusAt: null, error: null, errorAt: null });
    this.deps.alerts.resolve(nasAlertKey({ kind: 'ssh' }));
    this.deps.alerts.resolve(nasAlertKey({ kind: 'hostkey' }));
    this.audit('storage.nas.ssh.delete', null);
  }

  async scan(): Promise<NasSshScanResponse> {
    const s = this.ssh();
    if (!s.host) throw new NasError('not_configured');
    const r = await this.deps.ssh.scan({ host: s.host, port: s.port });
    const pinned = s.hostKey?.fingerprint ?? null;
    return {
      fingerprint: r.fingerprint,
      algo: r.algo.slice(0, 40),
      pinned: pinned === r.fingerprint,
      changed: pinned !== null && pinned !== r.fingerprint,
    };
  }

  /** Pins the host key, but only if the NAS shows exactly the confirmed one right now. */
  async trust(fingerprint: string): Promise<void> {
    const s = this.ssh();
    if (!s.host) throw new NasError('not_configured');
    const r = await this.deps.ssh.scan({ host: s.host, port: s.port });
    if (r.fingerprint !== fingerprint) throw new NasError('fingerprint_changed');
    this.saveSsh({
      ...s,
      hostKey: { fingerprint, algo: r.algo.slice(0, 40), pinnedAt: this.deps.now() },
    });
    this.deps.alerts.resolve(nasAlertKey({ kind: 'hostkey' }));
    this.audit('storage.nas.ssh.trust', null, { fingerprint });
  }

  get isSshRunning(): boolean {
    return this.sshRunning;
  }

  /** Runs the fixed command list. Stores the result or the error code. */
  async refresh(): Promise<void> {
    const s = this.ssh();
    if (!s.host || !s.username || !s.keyEnc) throw new NasError('not_configured');
    if (this.sshRunning) throw new NasError('busy');
    this.sshRunning = true;
    try {
      if (!s.hostKey) {
        this.sshFailed('host_key_unknown');
        return;
      }
      let session;
      try {
        session = await this.deps.ssh.open(
          { host: s.host, port: s.port, username: s.username },
          this.deps.box.decrypt(s.keyEnc, SSH_AAD),
          s.hostKey.fingerprint,
        );
      } catch (err) {
        this.sshFailed(err instanceof SshFailure ? err.code : 'failed');
        return;
      }
      try {
        const status = nasSshStatusSchema.parse(await collectStatus(session));
        this.saveSshState({ status, statusAt: this.deps.now(), error: null, errorAt: null });
        this.deps.alerts.resolve(nasAlertKey({ kind: 'ssh' }));
        this.deps.alerts.resolve(nasAlertKey({ kind: 'hostkey' }));
      } catch (err) {
        this.sshFailed(err instanceof SshFailure ? err.code : 'failed');
      } finally {
        session.close();
      }
    } finally {
      this.sshRunning = false;
    }
  }

  private sshFailed(code: NasSshError): void {
    this.saveSshState({ error: code, errorAt: this.deps.now() });
    if (!this.moduleOn) return;
    if (code === 'host_key_mismatch') {
      this.deps.alerts.raise(
        nasAlertKey({ kind: 'hostkey' }),
        'crit',
        'NAS-Host-Schlüssel hat sich geändert',
        'Das NAS zeigt einen anderen SSH-Host-Schlüssel als den bestätigten. Die Zentrale hat die Verbindung abgebrochen und nichts gesendet. Wurde das NAS neu installiert, den Schlüssel unter Einstellungen → Backup → NAS neu bestätigen.',
        null,
        'system',
      );
    }
  }

  private logError(err: unknown, msg: string): void {
    this.deps.log.error({ err: err instanceof Error ? err.name : 'error' }, msg);
  }
}
