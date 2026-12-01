# App-Vorlagen (M21)

Ein Ordner pro App (`<id>` = Ordnername = `id` in `template.json`) mit:

- `template.json`: Metadaten und Parameter nach `appTemplateMetaSchema` (`packages/shared/src/api/apps.ts`).
- `compose.yml`: Docker Compose mit `${KEY}`-Platzhaltern. Der Core schreibt die Werte in `.env` (Modus 0600) neben die `compose.yml` in `/opt/homelab/apps/<appId>/`; Compose setzt sie beim Start ein.

Der Core liefert die Vorlagen im Image unter `/app/templates/apps` aus (`HZ_APP_TEMPLATES_DIR`). Eine neue Vorlage ist ein neuer Ordner; `apps/agent/test/app-templates.test.ts` prüft jede automatisch.

## Regeln

- Images auf eine konkrete Version gepinnt, nie `:latest`. Die Version der Haupt-App steht auch in `version`.
- Jeder Port als `'${BIND}:${<PORT_PARAM>}:<Containerport>'` (oder `'127.0.0.1:${…}:…'` für Dienste ohne eigene Anmeldung, die nur per `tailscale serve` freigegeben werden); `BIND` setzt der Core (Tailnet-IP, `127.0.0.1` oder `0.0.0.0`). Höchstens ein Port mit `web: true` (Link „Öffnen“).
- Daten nur als Bind-Mount `./data/<ordner>:<pfad>`, keine benannten Volumes, keine Pfade außerhalb des App-Ordners.
- Verboten (prüft auch der Core, `COMPOSE_FORBIDDEN`): `privileged`, `cap_add` und `devices` (außer als Ausnahme, siehe unten), Host-Netz/-PID/-IPC, `security_opt`, `build`, Docker-Socket, `container_name` außer `${APP_ID}…`, das Label `hz.role`, mehr als 10 Dienste.
- `restart: unless-stopped` bei jedem Dienst.
- Werte nur über `${KEY}`, ohne Compose-Standardwerte (`${A:-b}`). Reserviert und vom Core gesetzt: `APP_ID`, `APP_DIR`, `BIND`, `TZ`, `PUID`, `PGID` (1000).
- Passwörter und Schlüssel als Parameter `password` mit `generate: true`. Feste Länge mit `length` (z. B. Firefly `APP_KEY`: 32), `charset: "base64url"` für Werte, die in URLs oder Befehlen der Vorlage landen. Geheimnisse, die erst nach der Installation entstehen (API-Token, PEM-Schlüssel), als `password` mit `generate: false`, `optional: true`, `maxLength` und bei mehrzeiligen Schlüsseln `multiline: true` (nur privater Schlüssel im PKCS#8-PEM-Format; in `.env` landet nur der Base64-Inhalt in einer Zeile); der Admin fügt sie später unter „Werte ändern“ ein. Kein Dienst bekommt die ganze `.env` (`env_file`), nur die Werte, die er braucht.
- Ein Port ohne Anmeldung, der nur auf `127.0.0.1:${PORT}` lauscht, kann `https: { port: 8443-8499, path?, pathLabel? }` tragen (nur eingebaute Vorlagen, M43). Die Zentrale gibt ihn dann per Knopf mit `tailscale serve --https=<port>` im Tailnet frei (Agent-Aktion `app.https`) und zeigt `path` als fertige Adresse zum Kopieren, z. B. die Redirect-URL für Enable Banking.
- `importConfigs: "firefly-importer"` (nur eingebaute Vorlagen, 2026-12-01): Die Zentrale zeigt bei der App den Knopf „Import-Einstellung hochladen“ und schreibt die JSON-Datei nach `data/import` (Agent `compose.write` mit `readable`, Datei 0644). Der Zeitraum wird immer relativ gesetzt (Standard 90 Tage), CSV-Konfigurationen werden abgelehnt.
- Beschreibungen und Hinweise auf Deutsch, kurz.

## Vorlagen

| Vorlage          | Images                                                          | RAM min | Ports (Standard)       |
| ---------------- | --------------------------------------------------------------- | ------- | ---------------------- |
| `jellyfin`       | `jellyfin/jellyfin:10.11.11`                                    | 1024 MB | 8096                   |
| `nextcloud`      | `nextcloud:35.0.3-apache`, `mariadb:11.8.9`, `redis:7.4.12-alpine` | 1536 MB | 8180                |
| `vaultwarden`    | `vaultwarden/server:1.37.5`                                     | 128 MB  | 8222 (braucht HTTPS)   |
| `forgejo`        | `codeberg.org/forgejo/forgejo:15.0.7` (LTS)                     | 256 MB  | 3000, SSH 2222         |
| `paperless-ngx`  | `ghcr.io/paperless-ngx/paperless-ngx:3.5.1`, `postgres:17.12-alpine`, `redis:7.4.12-alpine` | 2048 MB | 8010 |
| `syncthing`      | `syncthing/syncthing:2.1.7`                                     | 128 MB  | 8384, Sync 22000/tcp   |
| `audiobookshelf` | `ghcr.io/advplyr/audiobookshelf:2.38.0`                         | 256 MB  | 13378                  |
| `navidrome`      | `deluan/navidrome:0.64.2`                                       | 128 MB  | 4533                   |
| `freshrss`       | `freshrss/freshrss:1.31.0`                                      | 128 MB  | 8280                   |
| `uptime-kuma`    | `louislam/uptime-kuma:2.5.12`                                   | 256 MB  | 3001                   |
| `mealie`         | `ghcr.io/mealie-recipes/mealie:v3.31.0`                         | 512 MB  | 9925                   |
| `firefly-iii`    | `fireflyiii/core:version-6.7.14`, `fireflyiii/data-importer:version-2.3.7`, `mariadb:11.8.9`, `redis:7.4.12-alpine` (Cron) | 1024 MB | 8380, Importer 8381 (braucht HTTPS für Enable Banking) |
| `ghostfolio`     | `ghostfolio/ghostfolio:3.100.0`, `postgres:17.12-alpine`, `redis:7.4.12-alpine` | 768 MB | 3333 |
| `ollama`         | `ollama/ollama:0.40.19` (M36, nur CPU, nur Bind `tailnet`, `binds` in `template.json`; eingerichtet unter Einstellungen → KI) | 2048 MB | API 11434 (kein Web) |
| `2fauth` | `2fauth/2fauth:9.1.0` | 128 MB | 8003 |
| `actual` | `actualbudget/actual-server:26.11.0` | 128 MB | 5006 |
| `adguard-home` | `adguard/adguardhome:v0.107.80` | 128 MB | 3004, 53, 53/udp (Ausnahme: low_port) |
| `bazarr` | `linuxserver/bazarr:v1.6.2-ls374` | 256 MB | 6767 |
| `beszel` | `henrygd/beszel:0.21.2` | 64 MB | 8091 |
| `bookstack` | `linuxserver/bookstack:v26.09.3-ls301`, `mariadb:11.8.10` | 512 MB | 6875 |
| `calibre-web` | `linuxserver/calibre-web:0.6.27-ls412` | 256 MB | 8183 |
| `changedetection` | `ghcr.io/dgtlmoon/changedetection.io:0.70.4` | 256 MB | 5003 |
| `code-server` | `codercom/code-server:4.146.0` | 1024 MB | 8443 |
| `cyberchef` | `ghcr.io/gchq/cyberchef:11.6.0` | 64 MB | 8187 |
| `emby` | `emby/embyserver:4.10.2.0` | 1024 MB | 8097 |
| `esphome` | `ghcr.io/esphome/esphome:2026.11.1` | 512 MB | 6052 |
| `filebrowser` | `filebrowser/filebrowser:v2.63.23` | 64 MB | 8095 |
| `frigate` | `ghcr.io/blakeblackshear/frigate:0.18.3` | 2048 MB | 8971, 8554, 8555, 8555/udp |
| `gitea` | `gitea/gitea:28.4.0` | 256 MB | 3002, 2223 |
| `gotify` | `gotify/server:3.1.1` | 64 MB | 8094 |
| `grafana` | `grafana/grafana:13.3.2` | 256 MB | 3010 |
| `healthchecks` | `linuxserver/healthchecks:v5.0.3-ls373` | 128 MB | 8005 |
| `heimdall` | `linuxserver/heimdall:v2.8.4-ls376` | 128 MB | 8186 |
| `home-assistant` | `ghcr.io/home-assistant/home-assistant:2026.11.3` | 1024 MB | 8123 |
| `immich` | `ghcr.io/immich-app/immich-server:v3.3.6`, `ghcr.io/immich-app/immich-machine-learning:v3.3.6`, `valkey/valkey:8.1.12-alpine`, `ghcr.io/immich-app/postgres:14-vectorchord0.4.3-pgvectors0.2.0` | 4096 MB | 2283 |
| `joplin-server` | `joplin/server:3.7.6`, `postgres:17.12-alpine` | 512 MB | 22300 |
| `kavita` | `jvmilazz0/kavita:0.9.1` | 256 MB | 5000 |
| `kiwix` | `ghcr.io/kiwix/kiwix-serve:3.8.2` | 128 MB | 8188 |
| `komga` | `gotson/komga:1.30.2` | 512 MB | 25600 |
| `lidarr` | `linuxserver/lidarr:3.1.6.5079-ls50` | 256 MB | 8686 |
| `linkding` | `sissbruecker/linkding:1.47.0` | 128 MB | 9095 |
| `localai` | `localai/localai:v5.1.0` | 4096 MB | 8082 |
| `loki` | `grafana/loki:3.7.11` | 256 MB | 3100 |
| `matrix` | `matrixdotorg/synapse:v1.166.0`, `vectorim/element-web:v1.12.36` | 1024 MB | 8088, 8008 |
| `mattermost` | `mattermost/mattermost-team-edition:12.1.0`, `postgres:17.12-alpine` | 2048 MB | 8065 |
| `memos` | `neosmemo/memos:26.11.3` | 64 MB | 5230 |
| `miniflux` | `miniflux/miniflux:2.3.6`, `postgres:17.12-alpine` | 128 MB | 8083 |
| `mosquitto` | `eclipse-mosquitto:2.0.23` | 64 MB | 1883 |
| `n8n` | `n8nio/n8n:2.49.8` | 512 MB | 5678 |
| `nginx-proxy-manager` | `jc21/nginx-proxy-manager:2.17.1` | 256 MB | 8181, 80, 443 (Ausnahme: low_port) |
| `node-red` | `nodered/node-red:5.0.10` | 256 MB | 1880 |
| `ntfy` | `binwiederhier/ntfy:v2.38.3` | 64 MB | 8093 |
| `open-webui` | `ghcr.io/open-webui/open-webui:v0.11.4`, `ollama/ollama:0.40.19` | 4096 MB | 3005 |
| `photoprism` | `photoprism/photoprism:261029` | 2048 MB | 2342 |
| `pihole` | `pihole/pihole:2026.11.0` | 256 MB | 8089, 53, 53/udp (Ausnahme: low_port) |
| `planka` | `ghcr.io/plankanban/planka:2.3.1`, `postgres:17.12-alpine` | 256 MB | 1337 |
| `plex` | `plexinc/pms-docker:1.43.5.11079-b3b13e506` | 1024 MB | 32400 |
| `prometheus` | `prom/prometheus:v3.16.0` | 512 MB | 9090 |
| `prowlarr` | `linuxserver/prowlarr:3.1.0.5799-ls170` | 256 MB | 9696 |
| `qbittorrent` | `linuxserver/qbittorrent:5.3.1_v2.1.3-ls491` | 256 MB | 8090, 6881, 6881/udp |
| `radarr` | `linuxserver/radarr:7.0.3.10918-ls329` | 256 MB | 7878 |
| `radicale` | `tomsquest/docker-radicale:3.9.2.0` | 64 MB | 5232 |
| `registry` | `registry:3.1.2` | 64 MB | 5001 |
| `sabnzbd` | `linuxserver/sabnzbd:5.1.3-ls283` | 256 MB | 8085 |
| `searxng` | `searxng/searxng:2026.11.29-ed70399f6` | 256 MB | 8889 |
| `seerr` | `ghcr.io/seerr-team/seerr:v3.5.2` | 256 MB | 5055 |
| `sonarr` | `linuxserver/sonarr:4.0.20.3014-ls7` | 256 MB | 8989 |
| `speedtest-tracker` | `linuxserver/speedtest-tracker:v1.15.2-ls184` | 256 MB | 8092 |
| `stirling-pdf` | `stirlingtools/stirling-pdf:3.5.0` | 1024 MB | 8086 |
| `tandoor` | `vabene1111/recipes:2.7.8`, `postgres:17.12-alpine` | 512 MB | 8087 |
| `tdarr` | `ghcr.io/haveagitgat/tdarr:3.10.00` | 1024 MB | 8265, 8266 |
| `trilium` | `triliumnext/trilium:v0.108.0` | 256 MB | 8098 |
| `unbound` | `klutchell/unbound:1.26.2` | 64 MB | 5335, 5335/udp |
| `vikunja` | `vikunja/vikunja:2.8.0` | 128 MB | 3456 |
| `wallabag` | `wallabag/wallabag:2.6.19` | 256 MB | 8084 |
| `wallos` | `bellamy/wallos:5.13.0` | 64 MB | 8282 |
| `wg-easy` | `ghcr.io/wg-easy/wg-easy:15.5.0` | 128 MB | 51821, 51820/udp (Ausnahme: cap_add, sysctl) |
| `whisper` | `onerahmet/openai-whisper-asr-webservice:v2.0.1` | 2048 MB | 9010 |
| `wikijs` | `ghcr.io/requarks/wiki:2.5.317`, `postgres:17.12-alpine` | 512 MB | 3003 |
| `woodpecker` | `woodpeckerci/woodpecker-server:v3.21.0` | 256 MB | 8004, 9002 |
| `zigbee2mqtt` | `koenkk/zigbee2mqtt:2.14.3` | 128 MB | 8099 |

Alle Images gibt es für amd64 und arm64, außer `mattermost` (nur amd64). Ausnahmen (M29, `exceptions` in `template.json`, nur eingebaute Vorlagen; Installieren, Aktualisieren, Werte ändern und Zurücksetzen mit Step-up und Bestätigung): `cap_add` aus einer festen Liste, Geräte, namespaced `sysctls`, Ports unter 1024. Nie `privileged`, nie der Docker-Socket, nie das Host-Netz; `sysctls` in eigenen oder importierten Vorlagen werden abgelehnt. Reihenfolge „beliebt“ und Pakete stehen in `store.json`. Beim Aktualisieren den Tag in `compose.yml` und `version` in `template.json` gemeinsam ändern. Große Sprünge (Nextcloud-Hauptversionen, PostgreSQL-Hauptversionen) nie überspringen: Nextcloud nur eine Hauptversion pro Update, PostgreSQL braucht eine Datenmigration.
