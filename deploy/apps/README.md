# Nookbase as one Compose app

[`docker-compose.yml`](docker-compose.yml) runs Nookbase without the installer and without touching the host: no script, no systemd, no open port. It fits every system that takes a Compose file: CasaOS and ZimaOS, Unraid (Compose Manager plugin), TrueNAS SCALE, Portainer, Dockge, Synology Container Manager, or plain `docker compose`.

It starts two containers:

| Container | What it does |
| --- | --- |
| `tailscale` | Its own Tailscale node (default name `nookbase`). It shares the core in your tailnet with `tailscale serve`, so you open `https://nookbase.<tailnet>.ts.net` with a real HTTPS certificate. |
| `core` | Nookbase itself, inside the network of the `tailscale` container, bound to `127.0.0.1`. Nothing is reachable from your LAN or the internet. |

Use the installer ([`deploy/install.sh`](../install.sh)) instead when the server already runs Tailscale and you want Nookbase on the host's own tailnet name.

## What you need

1. A Tailscale account with **MagicDNS** and **HTTPS certificates** switched on ([DNS page](https://login.tailscale.com/admin/dns)). Note your tailnet DNS name there, for example `tail1234.ts.net`.
2. An **auth key** ([Keys page](https://login.tailscale.com/admin/settings/keys)). A one-off key is enough: it is only used for the first login, then the node keeps its state in a volume and you can clear `TS_AUTHKEY` again.
3. A **secret key** for Nookbase: `openssl rand -base64 32`. Every stored token is encrypted with it, so put it in your password manager.

| Variable | Required | Example |
| --- | --- | --- |
| `TS_AUTHKEY` | yes (first start) | `tskey-auth-...` |
| `TAILNET_DNS_NAME` | yes | `tail1234.ts.net` |
| `HZ_SECRET_KEY` | yes | output of `openssl rand -base64 32` |
| `NOOKBASE_HOSTNAME` | no | `nookbase` (default) |
| `HZ_TIMEZONE` | no | `Europe/Vienna` |
| `HZ_DEFAULT_LANGUAGE` | no | `en` or `de` |

## Plain Docker Compose

```bash
git clone https://github.com/PuffyBooy/Nookbase.git && cd Nookbase
cp deploy/apps/.env.example deploy/apps/.env && chmod 600 deploy/apps/.env
# fill in TS_AUTHKEY, TAILNET_DNS_NAME and HZ_SECRET_KEY
docker compose -f deploy/apps/docker-compose.yml up -d
docker compose -f deploy/apps/docker-compose.yml logs core | grep setup
```

The last line prints the one-time link `https://nookbase.<tailnet>.ts.net/setup#token=...`. Open it on a device in your tailnet, create the admin account (password plus TOTP) and the setup wizard starts.

## CasaOS and ZimaOS

1. App Store → **Custom Install** → **Import** (top right).
2. Paste the content of [`docker-compose.yml`](docker-compose.yml) and confirm.
3. In the `core` and `tailscale` tabs, fill in `HZ_SECRET_KEY`, `TAILNET_DNS_NAME` and `TS_AUTHKEY`, then **Install**.
4. Open the core's log (app → **Logs**) and copy the `setup#token=` link.

The tile on the CasaOS dashboard does not open Nookbase, because Nookbase is not on your LAN on purpose. Open `https://nookbase.<tailnet>.ts.net` instead.

## Unraid

1. Install **Docker Compose Manager** from Community Applications.
2. Docker tab → **Add New Stack** → name it `nookbase` → **Edit Stack** → paste [`docker-compose.yml`](docker-compose.yml).
3. **Edit Env** → paste [`.env.example`](.env.example) and fill it in → **Compose Up**.

## TrueNAS SCALE (24.10 or newer)

Apps → **Discover Apps** → **⋮** → **Install via YAML**. Paste the file, then replace `${HZ_SECRET_KEY:?...}`, `${TAILNET_DNS_NAME:?...}` and `${TS_AUTHKEY:-}` with your own, because this screen has no env file.

## Portainer, Dockge, Synology Container Manager

Create a new stack from [`docker-compose.yml`](docker-compose.yml) and add the three variables in the stack's environment section.

## Add your servers

Nookbase sees nothing on its own; every server, this one included, gets a small agent. In Nookbase open **Servers → Add server** and run the one-line command it shows on that server. The agent dials out to `https://nookbase.<tailnet>.ts.net`, so the server must be in the same tailnet (the command can install Tailscale for you).

## Update, back up, remove

| Task | How |
| --- | --- |
| Update | `docker compose -f deploy/apps/docker-compose.yml pull && docker compose -f deploy/apps/docker-compose.yml up -d` (or the app's update button) |
| Back up | the `data` volume plus your `HZ_SECRET_KEY` |
| Remove | `docker compose -f deploy/apps/docker-compose.yml down` (add `-v` to delete data and the Tailscale node state) |

## Troubleshooting

- **`set HZ_SECRET_KEY` / `set TAILNET_DNS_NAME`**: a required variable is empty.
- **No `nookbase` device in the Tailscale admin console**: the auth key expired or was already used. Create a new one, set `TS_AUTHKEY`, recreate the `tailscale` container.
- **The setup link or the agent command points at the wrong name**: the name `nookbase` was already taken in your tailnet, so Tailscale called the node `nookbase-1`. Remove the old device in the admin console, or set `NOOKBASE_HOSTNAME` to the name Tailscale shows, and recreate both containers.
- **The page loads without HTTPS or shows a certificate error**: HTTPS certificates are off in the tailnet's DNS settings, or the first certificate is still being issued (wait a minute).
- **`operation not permitted` when a container starts**: Docker from Snap or inside an LXC container refuses `no-new-privileges`. Use Docker from your distribution's or Docker's own packages, or remove the two `security_opt` blocks.
- **`configs.content` is not supported**: update Docker Compose to 2.23.1 or newer.

## Why there is no Umbrel app yet

Umbrel apps must be reachable on the LAN through Umbrel's own proxy. Nookbase is reachable only inside your tailnet (see [`docs/NETWORK.md`](../../docs/NETWORK.md)), so an Umbrel app would have to break that rule. On Umbrel, use the plain Docker Compose steps above.
