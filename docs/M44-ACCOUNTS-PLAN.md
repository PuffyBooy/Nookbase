# M44: Accounts and roles for friends

Requested on 2026-12-01: a friend who joined through an invitation link only saw the invited game server and could not create one. The owner wants lasting accounts and a real access system instead of temporary links.

## Root cause of the bug

- An accepted invitation (M39 part 2) created a friend with only the invited grant. The right to create own servers (M26b) was never set, and could only be set by hand per friend, and only with a PIN.
- So the portal showed no "Create server" tile (the core answers 404 on `friend/create` without a quota).

## What M44 adds

- **Accounts.** A friend gets a user name and a password. Login at `/s/login` (tailnet and public gateway) returns a session token; the share page keeps it in `localStorage` and sends it like a friend token. Sessions end after 30 days without use, after 180 days at the latest, at most 10 per account.
- **From link to account.** An invitation now asks for user name and password and makes the account at once. A friend who only has a personal link sees "Create your account" on the portal; after that the link stops working. Once an account has a login, its link opens nothing (401 `login_required`); the admin's "password link" sets a new password once within 7 days.
- **Roles.** Built-in `guest` (view only), `friend` (control, whitelist, world download, wish list, may request 1 server with 4 GB, the admin confirms), `trusted` (all game rights, own print access, 2 servers with 8 GB, confirmed), plus own roles (up to 20). A role
  - caps the rights on every game server of the account (applied on every request),
  - allows the own print access (print jobs still need the admin's approval),
  - allows creating own servers within a quota (empty game or server list means all).
  The door is never part of a role.
- **Default role.** A new account gets `friend` unless that would take away a right it already has on a game; then it stays without a role (rights unchanged) and the admin picks one.
- **Admin page** "Accounts & roles" (`/games/accounts`): users with role, print override, state, sessions and last login; lock/unlock, log out everywhere, password link, delete; role editor.

## API

Friend side (`/s/api/*` and `/api/share-gateway/*`): `POST account/login` (no token), `POST account/setup` (personal link + PIN), `POST account/logout` (session). Admin side: `GET/POST /api/accounts/roles`, `PUT/DELETE /api/accounts/roles/:roleId`, `PUT /api/friends/:id/access`, `POST /api/friends/:id/{disable,enable,logout,reset}`. Step-up for everything that grants or widens access.

## Storage

No migration. Login, role, print override and lock live on the friend (`share.friends`), roles in `share.roles`, sessions in `share.sessions` (SHA-256 only).

## Tests

`apps/core/test/accounts.security.test.ts`, `apps/share/test/accounts.security.test.ts`, `apps/share/ui/src/account.test.ts`, web page test.
