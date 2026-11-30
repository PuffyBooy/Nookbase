import { SHARE_NODE_TAG } from '@hz/shared';

/**
 * M26 Weg A: the tailnet policy the share gateway node needs, and nothing more.
 *
 * - tagOwners: the tag exists (owned by the tailnet admins), so the OAuth client can
 *   mint a key for it.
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

export function shareAcl(coreIp: string): ShareAcl {
  return {
    tagOwners: { [SHARE_NODE_TAG]: ['autogroup:admin'] },
    hosts: { [SHARE_CORE_HOST]: coreIp },
    nodeAttrs: [{ target: [SHARE_NODE_TAG], attr: ['funnel'] }],
    acls: [{ action: 'accept', src: [SHARE_NODE_TAG], dst: [`${SHARE_CORE_HOST}:443`] }],
  };
}

/** The snippet shown for copying (JSON is valid HuJSON). */
export function shareAclSnippet(coreIp: string): string {
  return `// Homelab-Zentrale, Freunde-Zugang (M26): in die Tailnet-Policy einfügen.\n${JSON.stringify(
    shareAcl(coreIp),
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
export function mergeShareAcl(policy: unknown, coreIp: string): Obj {
  if (!isObj(policy)) throw new Error('policy is not an object');
  const want = shareAcl(coreIp);
  const next: Obj = { ...policy };
  const tagOwners = isObj(next['tagOwners']) ? { ...next['tagOwners'] } : {};
  if (!(SHARE_NODE_TAG in tagOwners)) tagOwners[SHARE_NODE_TAG] = want.tagOwners[SHARE_NODE_TAG];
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
      'Eine Regel erlaubt allen Geräten (src "*") Zugriff. Dann erreicht auch der Gateway-Knoten mehr als die Zentrale: "*" durch "autogroup:member" ersetzen.',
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
      'Funnel ist in der Policy auch für andere Geräte erlaubt. Für die Zentrale nie Funnel einschalten.',
    );
  }
  return out;
}
