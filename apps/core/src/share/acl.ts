import { SHARE_NODE_TAG } from '@hz/shared';

/**
 * M26 Weg A: the tailnet policy the share gateway node needs, and nothing more.
 *
 * - tagOwners: the tag exists, owned by the tailnet admins and by the tag of the OAuth
 *   client (Settings → Tailscale, default tag:homelab-server): a client may only mint
 *   keys for its own tags or tags they own, so without that owner the key step fails.
 * - nodeAttrs: Funnel only for tag:homelab-share. Never for the core or agent nodes.
 * - acls: the gateway node may reach only the core node on port 443 (tailscale serve).
 *   No rule lets anything else reach the gateway node (it needs no inbound tailnet
 *   traffic, Funnel comes in from outside).
 */

export const SHARE_CORE_HOST = 'hz-core';

export interface ShareAcl {
  tagOwners: Record<string, string[]>;
  hosts: Record<string, string>;
  nodeAttrs: { target: string[]; attr: string[] }[];
  acls: { action: 'accept'; src: string[]; dst: string[] }[];
}

const TAG_RE = /^tag:[a-z0-9][a-z0-9-]{0,62}$/;

/** Owners of the share tag: the admins, plus the OAuth client's tag when it is valid. */
function shareTagOwners(ownerTag?: string): string[] {
  return ownerTag !== undefined && TAG_RE.test(ownerTag) && ownerTag !== SHARE_NODE_TAG
    ? ['autogroup:admin', ownerTag]
    : ['autogroup:admin'];
}

export function shareAcl(coreIp: string, ownerTag?: string): ShareAcl {
  return {
    tagOwners: { [SHARE_NODE_TAG]: shareTagOwners(ownerTag) },
    hosts: { [SHARE_CORE_HOST]: coreIp },
    nodeAttrs: [{ target: [SHARE_NODE_TAG], attr: ['funnel'] }],
    acls: [{ action: 'accept', src: [SHARE_NODE_TAG], dst: [`${SHARE_CORE_HOST}:443`] }],
  };
}

/** The snippet shown for copying (JSON is valid HuJSON). */
export function shareAclSnippet(coreIp: string, ownerTag?: string): string {
  return `// Homelab-Zentrale, Freunde-Zugang (M26): in die Tailnet-Policy einfügen.\n${JSON.stringify(
    shareAcl(coreIp, ownerTag),
    null,
    2,
  )}\n`;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === 'object' && !Array.isArray(v);
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * Merges the share entries into a policy (JSON). Existing entries are kept as they are;
 * ours are added only when missing. Throws when the policy is no object.
 */
export function mergeShareAcl(policy: unknown, coreIp: string, ownerTag?: string): Obj {
  if (!isObj(policy)) throw new Error('policy is not an object');
  const want = shareAcl(coreIp, ownerTag);
  const next: Obj = { ...policy };
  const tagOwners = isObj(next['tagOwners']) ? { ...next['tagOwners'] } : {};
  const owners = tagOwners[SHARE_NODE_TAG];
  if (!Array.isArray(owners)) tagOwners[SHARE_NODE_TAG] = want.tagOwners[SHARE_NODE_TAG];
  else {
    // Keep existing owners, add the missing ones (the OAuth tag must own the share tag).
    const add = (want.tagOwners[SHARE_NODE_TAG] ?? []).filter((o) => !owners.includes(o));
    if (add.length > 0) tagOwners[SHARE_NODE_TAG] = [...(owners as unknown[]), ...add];
  }
  next['tagOwners'] = tagOwners;
  const hosts = isObj(next['hosts']) ? { ...next['hosts'] } : {};
  hosts[SHARE_CORE_HOST] = coreIp;
  next['hosts'] = hosts;
  const attrs = Array.isArray(next['nodeAttrs']) ? [...(next['nodeAttrs'] as unknown[])] : [];
  if (!attrs.some((a) => same(a, want.nodeAttrs[0]))) attrs.push(want.nodeAttrs[0]);
  next['nodeAttrs'] = attrs;
  const acls = Array.isArray(next['acls']) ? [...(next['acls'] as unknown[])] : [];
  if (!acls.some((a) => same(a, want.acls[0]))) acls.push(want.acls[0]);
  next['acls'] = acls;
  return next;
}

/**
 * Rules that let every device (also the gateway node) reach more than the core:
 * `src: ["*"]` in acls or grants. Funnel for anything else than the share tag too.
 */
export function aclWarnings(policy: unknown): string[] {
  if (!isObj(policy)) return [];
  const out: string[] = [];
  const rules = [
    ...(Array.isArray(policy['acls']) ? (policy['acls'] as unknown[]) : []),
    ...(Array.isArray(policy['grants']) ? (policy['grants'] as unknown[]) : []),
  ];
  if (rules.some((r) => isObj(r) && Array.isArray(r['src']) && r['src'].includes('*'))) {
    out.push(
      'Eine Regel erlaubt allen Geräten (src "*") Zugriff. Dann erreicht auch der Gateway-Knoten mehr als die Zentrale: "*" in src durch "autogroup:member" und den Tag der Server (z. B. "tag:homelab-server") ersetzen, sonst verlieren getaggte Server die Verbindung.',
    );
  }
  const attrs = Array.isArray(policy['nodeAttrs']) ? (policy['nodeAttrs'] as unknown[]) : [];
  const funnelElsewhere = attrs.some(
    (a) =>
      isObj(a) &&
      Array.isArray(a['attr']) &&
      a['attr'].includes('funnel') &&
      Array.isArray(a['target']) &&
      a['target'].some((t) => t !== SHARE_NODE_TAG),
  );
  if (funnelElsewhere) {
    out.push(
      'Funnel ist in der Policy auch für andere Geräte erlaubt (neue Tailnets: nodeAttrs funnel für autogroup:member). Diesen Eintrag löschen; Funnel nur für tag:homelab-share.',
    );
  }
  return out;
}
