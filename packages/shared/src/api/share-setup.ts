import { z } from 'zod';

/**
 * M26 "Freunde-Zugang einrichten": assistant that sets up the public share gateway in
 * one click (docs/M26-FREUNDE-ZUGANG-PLAN.md).
 *
 * Weg A (only way so far, decision of the admin 27.11.2026: no own domain): the gateway
 * runs as its own Tailscale node `hz-share` (tag:homelab-share) on a server whose agent
 * allows it (HZ_AGENT_ALLOW_SHARE=1). Only that node gets Funnel; the public address is
 * https://hz-share.<tailnet>.ts.net/s/<token>. Core and agents stay non-public.
 *
 * Steps (state machine in the core, visible, resumable after an error):
 *   oauth    Tailscale OAuth client of M11b is there
 *   acl      ACL: funnel only for tag:homelab-share, that tag only to Core:443
 *            (automatic with the policy_file scope after a preview, or copied by hand)
 *   key      single-use auth key for tag:homelab-share (never stored)
 *   install  agent share.install: fixed gateway stack in /opt/homelab/share/
 *   verify   share.status (node online, funnel on, host funnel off) + the gateway answers
 *   activate share gateway on with the node's address
 * Every call that changes something needs step-up.
 */

export const shareSetupStepIdSchema = z.enum([
  'oauth',
  'acl',
  'key',
  'install',
  'verify',
  'activate',
]);
export type ShareSetupStepId = z.infer<typeof shareSetupStepIdSchema>;

export const shareSetupStepStatusSchema = z.enum([
  'todo',
  'running',
  'done',
  /** Waits for the admin (ACL entered by hand). */
  'waiting',
  'failed',
]);

export const shareSetupStateSchema = z.enum([
  /** Nothing set up. */
  'off',
  'running',
  /** Waits for the admin (manual ACL). */
  'waiting',
  'failed',
  'active',
  'removing',
]);
export type ShareSetupState = z.infer<typeof shareSetupStateSchema>;

/** Fixed German error texts (never agent or API output). */
export const shareSetupErrorSchema = z.enum([
  'Tailscale-Anbindung fehlt. Erst unter Einstellungen → Tailscale eintragen.',
  'Tailscale hat den Auth-Key abgelehnt. Darf der OAuth-Client Keys für tag:homelab-share erzeugen?',
  'Tailscale nicht erreichbar',
  'Die ACL konnte nicht geändert werden. Bitte den Ausschnitt von Hand eintragen.',
  'Tailnet-Adresse der Zentrale nicht gefunden',
  'Server nicht verbunden',
  'Der Agent erlaubt das Gateway nicht. Agent mit --share neu installieren.',
  'Gateway-Container ließ sich nicht starten',
  'Funnel ist auf dem Server selbst an. Dort „tailscale funnel reset“ ausführen.',
  'Der Gateway-Knoten ist nicht online. Stimmt die ACL (tagOwners)?',
  'Funnel ist für den Gateway-Knoten nicht an. Stimmt die ACL (nodeAttrs funnel)?',
  'Das Gateway antwortet nicht',
  'Unterbrochen (Neustart der Zentrale)',
  'Die Tailnet-Policy ist zu offen (src "*" oder Funnel für andere Geräte). Erst einschränken, dann weiter.',
]);
export type ShareSetupError = z.infer<typeof shareSetupErrorSchema>;

export const shareSetupStepSchema = z.strictObject({
  id: shareSetupStepIdSchema,
  status: shareSetupStepStatusSchema,
  error: shareSetupErrorSchema.nullable(),
});

export const shareSetupCandidateSchema = z.strictObject({
  serverId: z.string().max(64),
  name: z.string().max(64),
  /** Agent connected and HZ_AGENT_ALLOW_SHARE=1. */
  ok: z.boolean(),
  reason: z.enum(['offline', 'no_share']).nullable(),
});

// GET /api/share-setup
export const shareSetupViewSchema = z.strictObject({
  mode: z.literal('funnel'),
  state: shareSetupStateSchema,
  serverId: z.string().max(64).nullable(),
  serverName: z.string().max(64).nullable(),
  /** https://hz-share.<tailnet>.ts.net once known. */
  publicUrl: z.url({ protocol: /^https$/ }).nullable(),
  steps: z.array(shareSetupStepSchema),
  /** How the ACL step runs: automatic (policy_file) or by hand. */
  acl: z.enum(['auto', 'manual']).nullable(),
  /** OAuth client of M11b is stored. */
  oauth: z.boolean(),
  /**
   * Funnel on the server's own node, from the last share.status: false (off), true (on,
   * setup stops) or null (could not be read: the admin checks `tailscale funnel status`).
   */
  hostFunnel: z.boolean().nullable(),
  candidates: z.array(shareSetupCandidateSchema),
  updatedAt: z.iso.datetime().nullable(),
});
export type ShareSetupView = z.infer<typeof shareSetupViewSchema>;

// GET /api/share-setup/acl -> the ACL snippet (preview before auto/manual)
export const shareSetupAclSchema = z.strictObject({
  /** HuJSON/JSON snippet to merge into the tailnet policy. */
  snippet: z.string().max(4000),
  /** Tailnet IP of the core node the gateway node may reach (port 443 only). */
  coreIp: z.string().max(64),
  /** Rules found in the current policy that let every device reach everything (auto only). */
  warnings: z.array(z.string().max(200)).max(10),
});

// POST /api/share-setup/start { serverId, acl } (step-up) -> view (runs in the background)
export const shareSetupStartRequestSchema = z.strictObject({
  serverId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  acl: z.enum(['auto', 'manual']),
});
// POST /api/share-setup/continue (step-up): ACL entered by hand, or retry after an error.
// POST /api/share-setup/remove (step-up): stack down, gateway off, gateway token renewed.
export const shareSetupEmptyRequestSchema = z.strictObject({});

/**
 * POST /api/share-setup/allow (2026-11-30, step-up): switches the friends gateway
 * capability of one server from the Zentrale, instead of install-agent.sh --share.
 * `fixed`: the server decides itself (HZ_AGENT_ALLOW_SHARE=1 keeps it on,
 * HZ_AGENT_NO_REMOTE_CAPABILITIES=1 refuses every change).
 */
export const shareAllowRequestSchema = z.strictObject({
  serverId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  allow: z.boolean(),
});
export type ShareAllowRequest = z.infer<typeof shareAllowRequestSchema>;

export const shareAllowResponseSchema = z.strictObject({
  share: z.boolean(),
  fixed: z.boolean(),
});
export type ShareAllowResponse = z.infer<typeof shareAllowResponseSchema>;
