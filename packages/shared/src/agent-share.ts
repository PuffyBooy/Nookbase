import { z } from 'zod';

/**
 * M26 "Freunde-Zugang mit einem Klick", Weg A (Tailscale Funnel): agent actions that
 * install the share gateway as its own small Tailscale node `hz-share` on one server.
 * Kept apart from agent-protocol.ts like agent-docker.ts; this file must not import
 * agent-protocol.ts (it is spread into rpcParamsByAction at module load).
 *
 * Rules the agent enforces (apps/agent/src/actions/share.ts):
 * - Only with HZ_AGENT_ALLOW_SHARE=1 (install-agent.sh --share); otherwise `not_allowed`.
 * - The core never sends a compose file, an image, a path or a command. The agent writes
 *   its own fixed compose file (gateway + Tailscale sidecar, pinned images) and nothing
 *   else, only into /opt/homelab/share/ (env file 0600).
 * - Funnel is switched on only inside the sidecar, i.e. only for the node `hz-share`, and
 *   only for port 443 -> the gateway on 127.0.0.1:8090 in the same network namespace.
 *   Never on the host's own Tailscale node (share.status reports the host's funnel state,
 *   the core refuses to go on while it is on).
 * - The auth key is used once and removed from the env file after the first start.
 * - Secrets (auth key, gateway token) never appear in a result, an error or the log.
 */

/** Single-use Tailscale auth key (same rule as TAILSCALE_AUTH_KEY_RE in api/tailscale.ts). */
export const shareAuthKeySchema = z.string().regex(/^tskey-auth-[A-Za-z0-9_-]{8,200}$/);
/** Gateway token (32 random bytes, base64url) as in api/share.ts. */
export const shareGatewayTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
/** Origin of the core in the tailnet: https://<name>.<tailnet>.ts.net, nothing else. */
export const shareCoreUrlSchema = z
  .string()
  .max(200)
  .regex(/^https:\/\/[a-z0-9](?:[a-z0-9-]{0,62})(?:\.[a-z0-9](?:[a-z0-9-]{0,62}))*\.ts\.net$/);
/** Hostname of the gateway node in the tailnet. Fixed. */
export const SHARE_NODE_HOSTNAME = 'hz-share';
/** Tag of the gateway node (ACL: funnel only for this tag, only Core:443). */
export const SHARE_NODE_TAG = 'tag:homelab-share';
/** Folder of the gateway stack on the server. */
export const SHARE_DIR = '/opt/homelab/share/';

export const shareRpcParams = {
  /**
   * Writes the fixed gateway stack to /opt/homelab/share/ and starts it (compose project
   * hz-share). Idempotent: a second install rewrites the env and recreates the stack.
   * `authKey` is optional on a re-install (the node state lives in a volume).
   */
  'share.install': z.strictObject({
    mode: z.literal('funnel'),
    authKey: shareAuthKeySchema.optional(),
    gatewayToken: shareGatewayTokenSchema,
    coreUrl: shareCoreUrlSchema,
  }),
  /** Stops the stack (`down --volumes`: the node state goes too) and deletes the folder. */
  'share.remove': z.strictObject({}),
  /** State of the stack and of the funnel of the gateway node and of the host. */
  'share.status': z.strictObject({}),
  /**
   * Switches the share capability itself (2026-11-30, button in the server settings,
   * step-up in the core). Always allowed: it only stores the choice in
   * /data/capabilities.json. HZ_AGENT_ALLOW_SHARE=1 keeps it on (`fixed`);
   * HZ_AGENT_NO_REMOTE_CAPABILITIES=1 refuses every change (`fixed`). On a change the
   * agent reconnects so the hello carries the new capability.
   */
  'share.allow': z.strictObject({ allow: z.boolean() }),
} as const;

/** Result of share.allow. */
export const shareAllowDataSchema = z.strictObject({
  share: z.boolean(),
  fixed: z.boolean(),
});
export type ShareAllowData = z.infer<typeof shareAllowDataSchema>;

/** Result of share.install / share.remove. */
export const shareInstallDataSchema = z.strictObject({ ok: z.literal(true) });
export const shareRemoveDataSchema = z.strictObject({ removed: z.boolean() });

/** Result of share.status. Only names and addresses, never a key or token. */
export const shareStatusDataSchema = z.strictObject({
  installed: z.boolean(),
  running: z.boolean(),
  /** The gateway node logged in ("Running" in tailscale status). */
  online: z.boolean(),
  /** MagicDNS name of the gateway node without trailing dot, e.g. hz-share.tail1234.ts.net. */
  dnsName: z
    .string()
    .max(253)
    .regex(/^[a-z0-9.-]+\.ts\.net$/)
    .nullable(),
  /** Tailscale IPs of the gateway node (the core keeps it away from every other route). */
  ips: z.array(z.string().max(64)).max(4),
  /** Funnel is on for the gateway node (port 443). */
  funnel: z.boolean(),
  /** Funnel is on for the host's own Tailscale node. null: unknown (no host access). */
  hostFunnel: z.boolean().nullable(),
});
export type ShareStatusData = z.infer<typeof shareStatusDataSchema>;
