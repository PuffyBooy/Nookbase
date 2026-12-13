# Nookbase on Unraid, CasaOS and umbrelOS

Templates for home-server systems with an app store, so you can try Nookbase without a terminal. Files: [`deploy/appstores/`](../deploy/appstores).

| System | Template | How to add it |
| --- | --- | --- |
| **Unraid** 6.12+ | [`unraid/nookbase-tailscale.xml`](../deploy/appstores/unraid/nookbase-tailscale.xml) + [`unraid/nookbase.xml`](../deploy/appstores/unraid/nookbase.xml) | Community Applications (once listed), or by hand, see below |
| **CasaOS / ZimaOS** | [`casaos/docker-compose.yml`](../deploy/appstores/casaos/docker-compose.yml) | App Store → **Custom Install** → Import → paste the file |
| **umbrelOS** 1.x | [`umbrel/`](../deploy/appstores/umbrel) (community app store) | App Store → ⋯ → **Community App Stores** → add the store URL |

The CasaOS file is a plain Compose file and also works in Portainer, Dockge or `docker compose up -d`. For a Compose setup with a `.env` file (TrueNAS, Synology, Unraid Compose Manager) see also [`deploy/apps/`](../deploy/apps/README.md).

## How it stays private

Nookbase is **never on your LAN or the internet**, also not in these templates ([`NETWORK.md`](NETWORK.md)). Each template runs two containers, plus a small info page on CasaOS and umbrelOS:

```
your devices ──(Tailscale, HTTPS)──▶ nookbase-tailscale ──▶ core on 127.0.0.1:8080
                                      (own tailnet node,     (shares the network of
                                       tailscale serve)       the Tailscale container)

LAN "Open" button ──▶ info page (static: "open https://nookbase.<tailnet>.ts.net")
```

- **`nookbase-tailscale`** is the official `tailscale/tailscale` image (pinned). It joins your tailnet as the machine `nookbase` and serves `https://nookbase.<your-tailnet>.ts.net` to `127.0.0.1:8080`, written as a fixed serve config at start. Kernel networking (`/dev/net/tun`, `NET_ADMIN`, `NET_RAW`, acting only inside this container's own network namespace), so Nookbase can also reach devices in your tailnet (checks, Home Assistant, Ollama). No Funnel, no published port. Label `hz.role=core-net`: the agent never stops or replaces it from the UI.
- **The core** joins the network namespace of that container and binds `127.0.0.1` there. No port is published, so nothing on your LAN can reach it. Read-only file system, all capabilities dropped, `no-new-privileges`.
- **The info page** (CasaOS and umbrelOS only) exists because those systems want an "Open" button with a LAN port. It is a separate container from the same image (`node dist/appstore-info.js`), serves one static page with the tailnet address and answers nothing else. It has no route to the core.
- **The secret key** (`HZ_SECRET_KEY`) is generated on the first start into its own volume as `/secrets/hz.key` (mode 0600) via `HZ_SECRET_KEY_FILE`. If that file is missing but a database exists, the core refuses to start instead of making a new key, because every stored token would become unreadable. **Back up that folder or volume** together with the data.

Tests: `apps/core/test/appstore-templates.security.test.ts` checks every template for exactly this (loopback, no published core port, same serve config, no Funnel, hardening).

## Before you start

1. A Tailscale account. In the [admin console under DNS](https://login.tailscale.com/admin/dns) switch on **MagicDNS** and **HTTPS Certificates**.
2. Optional: an [auth key](https://login.tailscale.com/admin/settings/keys) (one-off is enough). Without one, you log in once with the link from the Tailscale container's log.

## Unraid

Until the templates are listed in Community Applications, add them by hand:

1. In the Unraid terminal:
   ```bash
   cd /boot/config/plugins/dockerMan/templates-user
   wget -O my-Nookbase-Tailscale.xml https://raw.githubusercontent.com/PuffyBooy/Nookbase/main/deploy/appstores/unraid/nookbase-tailscale.xml
   wget -O my-Nookbase.xml https://raw.githubusercontent.com/PuffyBooy/Nookbase/main/deploy/appstores/unraid/nookbase.xml
   ```
2. **Docker → Add Container**, template **Nookbase-Tailscale**. Optionally paste the auth key, **Apply**. Without a key: open its log and follow the login link.
3. **Add Container**, template **Nookbase**, **Apply**. Keep the name `Nookbase-Tailscale` in step 2: the Nookbase container joins its network by that name.
4. Open the log of **Nookbase**. It shows `Ersteinrichtung: http://127.0.0.1:8080/setup#token=…`. Replace `http://127.0.0.1:8080` with `https://nookbase.<your-tailnet>.ts.net` and open it on a device in your tailnet.

Data lives in `/mnt/user/appdata/nookbase/` (`data`, `secrets`, `tailscale`); the core runs as `99:100` (nobody:users). After updating **Nookbase-Tailscale**, restart **Nookbase** so it joins the new network.

## CasaOS / ZimaOS

1. **App Store → Custom Install → Import**, paste [`casaos/docker-compose.yml`](../deploy/appstores/casaos/docker-compose.yml), **Submit**.
2. Optional: in the settings of `nookbase-tailscale` set `TS_AUTHKEY`. Without one, open its log and follow the login link.
3. The setup link is in the log of the `nookbase` container; replace `http://127.0.0.1:8080` with your ts.net address as above.

The **Open** button shows the info page on port 8480. Data and key are in the Docker volumes `nookbase_nookbase-data` and `nookbase_nookbase-secrets`, the Tailscale login in `/DATA/AppData/nookbase/tailscale`.

## umbrelOS

1. **App Store → ⋯ (top right) → Community App Stores**, add the store URL (see "Store listings" below), open **Nookbase**, **Install**.
2. Settings → **Troubleshoot** → app Nookbase: follow the Tailscale login link from the `tailscale` container once.
3. In the same logs the `core` container shows the setup link; replace `http://127.0.0.1:8080` with your ts.net address.

Data is in the app's `data/` folder (`core`, `secrets`, `tailscale`) and part of umbrelOS app backups.

## Agents on the same box

The templates run the core only. Servers, including the app-store box itself, are added as usual with **Add server** ([`INSTALL.md`](INSTALL.md)); the agent needs Docker and Tailscale on that host. On CasaOS (Debian) the one-line installer works as on any Debian server. On Unraid and umbrelOS the host is not a normal Debian system: the one-liner is not tested there yet.

## Updates

All templates use `ghcr.io/puffybooy/homelab-core:latest`. Update with the system's normal update button. The Tailscale image is pinned by version and digest and is bumped in this repository.

## Store listings

| Store | Status | What is needed |
| --- | --- | --- |
| Unraid Community Applications | prepared | Template repository registered with the Community Applications moderators, plus a support thread in the Unraid forum |
| CasaOS official app store | prepared | Pull request to [IceWhaleTech/CasaOS-AppStore](https://github.com/IceWhaleTech/CasaOS-AppStore) with `Apps/Nookbase/docker-compose.yml` |
| umbrelOS community app store | prepared | umbrelOS reads a store from the **root** of a git repository, so `deploy/appstores/umbrel/` needs its own small repository (e.g. `PuffyBooy/nookbase-umbrel`) |
| umbrelOS official app store | later | Pull request to [getumbrel/umbrel-apps](https://github.com/getumbrel/umbrel-apps); app id without the `puffybooy-` prefix and versioned image tags instead of `latest` |
