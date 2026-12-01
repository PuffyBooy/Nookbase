import {
  FRIEND_CREATE_RAM_GB_MAX,
  FRIEND_CREATE_SERVERS_MAX,
  FRIEND_SERVERS_MAX,
  friendCreateResponseSchema,
  friendServerOverviewSchema,
  friendResponseSchema,
  okResponseSchema,
  roleListResponseSchema,
  roleResponseSchema,
  type Friend,
  type FriendServerAdmin,
  type FriendServerOverview,
  type Role,
  type RoleCreate,
  type RoleCreateRequest,
  type SharePerm,
} from '@hz/shared';
import {
  useMutation,
  useQuery,
  useQueryClient,
  type UseMutationResult,
  type UseQueryResult,
} from '@tanstack/react-query';
import type { Status } from '@hz/ui';
import { api } from './api.js';
import { formatAgo, formatWhen } from './format.js';
import { friendState, removeFriend, revokeFriend, type FriendCreated } from './friends.js';
import { PERM_ORDER } from './shares.js';
import { tr } from '../i18n/dict.js';
import { gameAccountsDict } from '../pages/games/i18n.js';

const t = tr(gameAccountsDict);
const enc = encodeURIComponent;

/**
 * M44 "Konten und Rechte" (packages/shared/src/api/accounts.ts): roles with rights per
 * area and the account part of every friend. Everything that hands out or widens access
 * is a step-up route; api() asks for the code and retries once.
 */

export type { Role };
export const rolesKey = ['accounts', 'roles'] as const;
export const ACCOUNTS_HREF = '/games/accounts';
/** Where accounts sign in (apps/share LOGIN_PATH). */
export const ACCOUNT_LOGIN_PATH = '/s/login';

export async function fetchRoles(signal?: AbortSignal): Promise<Role[]> {
  const res = await api('/api/accounts/roles', { schema: roleListResponseSchema, signal });
  return res.roles;
}

/** Step-up route. */
export async function createRole(body: RoleCreateRequest): Promise<Role> {
  const res = await api('/api/accounts/roles', {
    method: 'POST',
    body,
    schema: roleResponseSchema,
  });
  return res.role;
}

/** Step-up route. Built-in roles keep their name (the core ignores a changed one). */
export async function updateRole(id: string, body: RoleCreateRequest): Promise<Role> {
  const res = await api(`/api/accounts/roles/${enc(id)}`, {
    method: 'PUT',
    body,
    schema: roleResponseSchema,
  });
  return res.role;
}

/** Step-up route. Only own roles without members (409 otherwise). */
export async function deleteRole(id: string): Promise<void> {
  await api(`/api/accounts/roles/${enc(id)}`, { method: 'DELETE', schema: okResponseSchema });
}

export interface AccessInput {
  roleId: string | null;
  /** Own print access of this account; null: from the role. */
  print: boolean | null;
}

/** Step-up route. */
export async function setFriendAccess(id: string, body: AccessInput): Promise<Friend> {
  const res = await api(`/api/friends/${enc(id)}/access`, {
    method: 'PUT',
    body,
    schema: friendResponseSchema,
  });
  return res.friend;
}

async function friendAction(id: string, action: 'disable' | 'enable' | 'logout'): Promise<Friend> {
  const res = await api(`/api/friends/${enc(id)}/${action}`, {
    method: 'POST',
    body: {},
    schema: friendResponseSchema,
  });
  return res.friend;
}

/** Locks at once (no step-up: taking access away must be quick). Ends every session. */
export const disableFriend = (id: string): Promise<Friend> => friendAction(id, 'disable');
/** Step-up route. Also clears the lock after wrong passwords. */
export const enableFriend = (id: string): Promise<Friend> => friendAction(id, 'enable');
/** Ends every session of the account (no step-up). */
export const logoutFriend = (id: string): Promise<Friend> => friendAction(id, 'logout');

/** Step-up route. One-time link that sets a new password (or creates the login). */
export function resetFriendLogin(id: string): Promise<FriendCreated> {
  return api(`/api/friends/${enc(id)}/reset`, {
    method: 'POST',
    body: {},
    schema: friendCreateResponseSchema,
  });
}

/**
 * Deleting an account: revoke (step-up) while it is still active, then delete the entry.
 * The core only deletes revoked or expired friends.
 */
export async function deleteAccount(f: Pick<Friend, 'id' | 'state'>): Promise<void> {
  if (f.state === 'active') await revokeFriend(f.id);
  await removeFriend(f.id);
}

// ---- account rows --------------------------------------------------------------------

export interface AccountStateView {
  status: Status;
  tag: string;
  /** Extra line, e.g. "Nach falschen Passwörtern gesperrt bis 23:19". */
  note: string | null;
}

export function loginLocked(f: Friend, now: Date = new Date()): boolean {
  const until = f.account.loginLockedUntil;
  return until !== null && new Date(until).getTime() > now.getTime();
}

/** Revoked and expired first (from the friend), then locked by the admin, then wrong passwords. */
export function accountState(f: Friend, now: Date = new Date()): AccountStateView {
  if (f.state !== 'active') {
    const s = friendState(f, now);
    return { status: s.status, tag: s.tag, note: s.when };
  }
  if (f.account.disabled) {
    return { status: 'off', tag: t('tagDisabled'), note: t('disabledNote') };
  }
  if (loginLocked(f, now) && f.account.loginLockedUntil) {
    return {
      status: 'warn',
      tag: t('tagLoginLocked'),
      note: t('loginLockedUntil', { until: formatWhen(new Date(f.account.loginLockedUntil), now) }),
    };
  }
  return { status: 'ok', tag: t('tagActive'), note: null };
}

/** "lena · 2 Sitzungen · zuletzt angemeldet vor 4 Min" */
export function accountSub(f: Friend, now: Date = new Date()): string {
  const a = f.account;
  if (a.username === null) return t('noLogin');
  const sessions =
    a.sessions === 0
      ? t('sessionsNone')
      : a.sessions === 1
        ? t('sessionsOne')
        : t('sessionsMany', { n: a.sessions });
  const last = a.lastLoginAt
    ? t('lastLogin', { ago: formatAgo(new Date(a.lastLoginAt), now) })
    : t('neverLogin');
  return [a.username, sessions, last].join(' · ');
}

/** Name of a role in the UI language (built-in roles by id, own roles as named). */
export function roleName(r: Pick<Role, 'id' | 'name' | 'builtin'>): string {
  if (!r.builtin) return r.name;
  if (r.id === 'guest') return t('roleGuest');
  if (r.id === 'friend') return t('roleFriend');
  if (r.id === 'trusted') return t('roleTrusted');
  return r.name;
}

/** Short line for the friends page: "Login lena · Rolle Freund". */
export function accountLine(f: Friend, roles: readonly Role[]): string {
  const login = f.account.username ? t('loginAs', { name: f.account.username }) : t('noLoginShort');
  const role = roles.find((r) => r.id === f.account.roleId);
  return [login, role ? t('roleIs', { name: roleName(role) }) : t('noRole')].join(' · ');
}

export type PrintChoice = 'role' | 'on' | 'off';

export function printChoiceOf(print: boolean | null): PrintChoice {
  return print === null ? 'role' : print ? 'on' : 'off';
}

export function printOf(choice: PrintChoice): boolean | null {
  return choice === 'role' ? null : choice === 'on';
}

/**
 * Select options; '' stands for "Ohne Rolle", offered only to an account that has no role
 * yet (one with a role never goes back: its grants may rely on the role's cap).
 */
export function roleOptions(
  roles: readonly Role[],
  withNone = true,
): { value: string; label: string }[] {
  return [
    ...(withNone ? [{ value: '', label: t('noRole') }] : []),
    ...roles.map((r) => ({ value: r.id, label: roleName(r) })),
  ];
}

export function printOptions(): { value: PrintChoice; label: string }[] {
  return [
    { value: 'role', label: t('printRole') },
    { value: 'on', label: t('printOn') },
    { value: 'off', label: t('printOff') },
  ];
}

// ---- role editor -----------------------------------------------------------------------

export interface RoleDraft {
  name: string;
  gamePerms: SharePerm[];
  print: boolean;
  canCreate: boolean;
  maxServers: string;
  maxRamGb: string;
  /** Empty: every game. */
  templateIds: string[];
  /** Empty: every server; else in the order of preference. */
  serverIds: string[];
  approval: RoleCreate['approval'];
  /** M45: how many own servers an account may connect (0..FRIEND_SERVERS_MAX). */
  ownServers: string;
  /** Kept from the loaded role (the page does not edit it). */
  connect: RoleCreate['connect'];
}

const DEFAULT_CONNECT: RoleCreate['connect'] = {
  address: '',
  ingressServerId: null,
  portForward: false,
};

export function emptyRoleDraft(): RoleDraft {
  return {
    name: '',
    gamePerms: ['power'],
    print: false,
    canCreate: false,
    maxServers: '1',
    maxRamGb: '4',
    templateIds: [],
    serverIds: [],
    approval: 'confirm',
    ownServers: '0',
    connect: { ...DEFAULT_CONNECT },
  };
}

export function draftOfRole(r: Role): RoleDraft {
  const c = r.create;
  return {
    name: r.name,
    gamePerms: PERM_ORDER.filter((p) => r.gamePerms.includes(p)),
    print: r.print,
    canCreate: c !== null,
    maxServers: String(c?.maxServers ?? 1),
    maxRamGb: String(c?.maxRamGb ?? 4),
    templateIds: [...(c?.templateIds ?? [])],
    serverIds: [...(c?.serverIds ?? [])],
    approval: c?.approval ?? 'confirm',
    ownServers: String(r.ownServers),
    connect: c ? { ...c.connect } : { ...DEFAULT_CONNECT },
  };
}

/** An ingress or a router port forward needs "Ich bestätige" (the core checks it too). */
export function roleMustConfirm(d: RoleDraft): boolean {
  return d.connect.ingressServerId !== null || d.connect.portForward;
}

export type RoleDraftErrors = Partial<Record<'name' | 'maxRamGb' | 'ownServers', string>>;

export function validateRole(d: RoleDraft): {
  errors: RoleDraftErrors;
  body: RoleCreateRequest | null;
} {
  const errors: RoleDraftErrors = {};
  const name = d.name.trim();
  if (!name) errors.name = t('nameEnter');
  else if (name.length > 40) errors.name = t('nameLong');
  const ram = d.maxRamGb.trim();
  const maxRamGb = Number(ram);
  if (d.canCreate && (!/^\d+$/.test(ram) || maxRamGb < 1 || maxRamGb > FRIEND_CREATE_RAM_GB_MAX)) {
    errors.maxRamGb = t('ramRange', { max: FRIEND_CREATE_RAM_GB_MAX });
  }
  const own = d.ownServers.trim();
  const ownServers = Number(own);
  if (!/^\d+$/.test(own) || ownServers > FRIEND_SERVERS_MAX) {
    errors.ownServers = t('ownServersRange', { max: FRIEND_SERVERS_MAX });
  }
  if (Object.keys(errors).length) return { errors, body: null };
  const maxServers = Math.min(
    Math.max(1, Math.trunc(Number(d.maxServers)) || 1),
    FRIEND_CREATE_SERVERS_MAX,
  );
  return {
    errors,
    body: {
      name,
      gamePerms: PERM_ORDER.filter((p) => d.gamePerms.includes(p)),
      print: d.print,
      create: d.canCreate
        ? {
            maxServers,
            maxRamGb,
            templateIds: [...new Set(d.templateIds)],
            serverIds: [...new Set(d.serverIds)],
            approval: roleMustConfirm(d) ? 'confirm' : d.approval,
            connect: { ...d.connect },
          }
        : null,
      ownServers,
    },
  };
}

/** Rights on game servers: "Starten/Stoppen · Neustart" (or "keine Rechte auf Gameservern"). */
export function rolePermsLine(r: Role, permsText: (p: readonly SharePerm[]) => string): string {
  return r.gamePerms.length ? permsText(r.gamePerms) : t('noGameRights');
}

/** "eigener Druckzugang · darf 1 Server mit 4 GB erstellen"; null when neither. */
export function roleExtrasLine(r: Role): string | null {
  const parts: string[] = [];
  if (r.print) parts.push(t('ownPrint'));
  if (r.create) {
    parts.push(
      r.create.maxServers === 1
        ? t('createOne', { ram: r.create.maxRamGb })
        : t('createMany', { n: r.create.maxServers, ram: r.create.maxRamGb }),
    );
  }
  return parts.length ? parts.join(' · ') : null;
}

/** "Eigene Server: 1" (0: "Eigene Server: keine"). */
export function roleOwnServersLine(r: Pick<Role, 'ownServers'>): string {
  return t('ownServersLine', { n: r.ownServers === 0 ? t('ownServersNone') : r.ownServers });
}

export function membersText(n: number): string {
  if (n === 0) return t('membersNone');
  return n === 1 ? t('membersOne') : t('membersMany', { n });
}

// ---- friends' servers (M45) ------------------------------------------------------------

export type { FriendServerAdmin, FriendServerOverview };
export const friendServersKey = ['accounts', 'servers'] as const;
export const TAILSCALE_SETTINGS_HREF = '/settings#tailscale';

export function fetchFriendServers(signal?: AbortSignal): Promise<FriendServerOverview> {
  return api('/api/accounts/servers', { schema: friendServerOverviewSchema, signal });
}

/**
 * Step-up route. auto: the core writes the tailnet rule; manual: you pasted the snippet
 * into the Tailscale policy yourself. A 409 carries the reason in the error body.
 */
export function setFriendServerAcl(mode: 'auto' | 'manual'): Promise<FriendServerOverview> {
  return api('/api/accounts/servers/acl', {
    method: 'POST',
    body: { mode },
    schema: friendServerOverviewSchema,
  });
}

/** The id the remove route takes: the server id once connected, else the onboarding id. */
export function friendServerRouteId(s: Pick<FriendServerAdmin, 'id' | 'serverId'>): string {
  return s.serverId ?? s.id;
}

/** Step-up route. */
export function removeFriendServer(
  s: Pick<FriendServerAdmin, 'id' | 'serverId'>,
): Promise<FriendServerOverview> {
  return api(`/api/accounts/servers/${enc(friendServerRouteId(s))}`, {
    method: 'DELETE',
    schema: friendServerOverviewSchema,
  });
}

export function useFriendServers(): UseQueryResult<FriendServerOverview> {
  return useQuery({
    queryKey: friendServersKey,
    queryFn: ({ signal }) => fetchFriendServers(signal),
  });
}

export function useFriendServerAcl(): UseMutationResult<
  FriendServerOverview,
  unknown,
  'auto' | 'manual'
> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: setFriendServerAcl,
    onSuccess: (data) => qc.setQueryData(friendServersKey, data),
  });
}

export function useRemoveFriendServer(): UseMutationResult<
  FriendServerOverview,
  unknown,
  FriendServerAdmin
> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (s: FriendServerAdmin) => removeFriendServer(s),
    onSuccess: (data) => qc.setQueryData(friendServersKey, data),
  });
}

export interface FriendServerStateView {
  status: Status;
  tag: string;
  note: string | null;
}

/** waiting: OFF + "wartet auf Installation"; connected: UP or OFF. */
export function friendServerState(
  s: Pick<FriendServerAdmin, 'state' | 'online'>,
): FriendServerStateView {
  if (s.state === 'waiting') {
    return { status: 'off', tag: t('fsTagWaiting'), note: t('fsWaiting') };
  }
  return s.online
    ? { status: 'ok', tag: t('fsTagUp'), note: null }
    : { status: 'off', tag: t('fsTagOff'), note: t('fsOffline') };
}
