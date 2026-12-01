# M45: Friends connect their own servers

Request of the admin (2026-12-01): friends with an account should be able to add their own servers. The admin chose to let them join **the admin's tailnet**, with their own tag, instead of a separate tunnel.

## Design

- **Right:** a role right `ownServers` (0 to 5) in `roleRightsSchema` (`packages/shared/src/api/accounts.ts`). Built-in roles: guest 0, friend 1, trusted 3. Only an account with a login has it; a bare link never.
- **Tailnet rule (once, admin, step-up):** tag `tag:nookbase-friend`, owned by the admins and the OAuth client's tag; one ACL entry `tag:nookbase-friend -> hz-core:443`. "Auto" writes it with the OAuth client (needs the policy scope), "manual" records that the admin pasted the snippet. A policy with `src: ["*"]` or a wider rule for the friend tag is refused. Until the rule is set, friends get `not_ready`.
- **Adding (friend, portal "My servers"):** `POST account/servers { name }` makes an ordinary onboarding code (name `<user>-<name>`, location `friend`) and mints a single-use, preauthorized key tagged only with the friend tag (`mintTagged`). The answer is the bootstrap one-liner, shown once, never stored. Limits: the role's count, 5 open codes over all friends (the admin keeps the rest of the 10), 6 commands per friend and hour.
- **Ownership:** settings `share.friendServers` (onboarding id, friend, name, server id once connected). No migration. Entries of expired codes and deleted servers are dropped on read.
- **Friend view:** `GET account/servers` (own servers only: state, online, CPU/RAM/disk, game count), `POST account/servers/remove { id }` (removes the server like the admin's delete: agent token, connection, alerts, row; or cancels a waiting code and revokes its key). Another friend's id is "not found".
- **Kept apart from the admin:** friend servers are never in a role's "every server" (and an admin quota naming one is refused), never in the scheduled updates (OS, agent, reboot), throttling, self-heal or storage alerts, never a move target of suggestions. Ownership is bound when the agent first connects. A command never gets the name of an existing server; if an enrollment still re-used an older row, its agent is cut off and nothing is handed over. A friend's own servers come first in their own create quota; there the admin's ingress and router port forward never apply.
- **Ends:** revoking or deleting the friend removes their servers; locking the account cancels waiting codes (connected servers stay, the friend sees nothing).
- **Admin page "Accounts & rights":** section "Friends' servers" with the rule (auto, snippet, manual), the list with owner, remove (step-up). Routes: `GET /api/accounts/servers`, `POST /api/accounts/servers/acl`, `DELETE /api/accounts/servers/:id`.
- **Gateway:** three strict routes, friend level. The enroll answer may name the core's own tailnet host inside `command` and nothing else internal (no other `*.ts.net`, no tailnet IP, nothing in the other fields).

## Known trade-offs

- A friend server can reach the core's HTTPS port, so it sees the admin login page (protected by password + TOTP) like any tailnet device.
- Removing a server in the hub does not remove the node from the tailnet; the admin removes it in the Tailscale console (it can no longer enroll: the agent token is revoked).
- The bootstrap one-liner skips joining when the server is already in another tailnet; the portal says the server must not be in another tailnet.
