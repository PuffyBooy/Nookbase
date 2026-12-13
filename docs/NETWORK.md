# Netzwerk

## Grundregel

**Die Zentrale ist nie öffentlich erreichbar.** Core und Agents sprechen nur über Tailscale miteinander, und der Browser erreicht die Zentrale nur über Tailscale. Es braucht keine gekaufte Domain.

## Gegebenheiten

- Zu Hause: ein Router mit eigener öffentlicher **IPv4** und **DDNS-Name** (Beispiel-Setup)
- Oracle Cloud: reservierte öffentliche IP
- Alle Server sind im selben Tailnet

## Zugriff auf die Zentrale

1. Der Core lauscht auf `127.0.0.1:8080` (`HZ_HOST=127.0.0.1`).
2. Auf dem Heimserver gibt `tailscale serve --bg --https=443 http://127.0.0.1:8080` den Core als `https://heimserver.<tailnet>.ts.net` im Tailnet frei, mit gültigem HTTPS-Zertifikat von Tailscale. Das braucht die PWA für Web-Push und den Service Worker.
3. MagicDNS ist im Tailnet aktiv, dadurch heißen alle Server einfach `heimserver`, `oracle-a1`, `pi`. Eigene DNS-Einträge im Router sind nicht nötig.
4. **Nicht** `tailscale funnel` für den Core verwenden.

## App-Store-Vorlagen (Unraid, CasaOS, umbrelOS)

- Der Core teilt sich den Netz-Namespace mit einem eigenen Tailscale-Container (`tailscale/tailscale`, gepinnt, Kernel-Netz mit `NET_ADMIN` nur im eigenen Namespace, Label `hz.role=core-net`) und lauscht dort auf `127.0.0.1:8080`. Kein Port wird veröffentlicht.
- Der Tailscale-Container schreibt beim Start eine feste Serve-Konfiguration: HTTPS 443 im Tailnet auf `127.0.0.1:8080`, kein Funnel.
- CasaOS und umbrelOS brauchen einen „Öffnen“-Knopf mit LAN-Port. Dafür läuft eine statische Info-Seite in einem eigenen Container (`dist/appstore-info.js`), ohne Weg zum Core. Sie nennt nur die ts.net-Adresse.
- Tests: `apps/core/test/appstore-templates.security.test.ts`. Details: `docs/APP-STORES.md`.

## Agents

- Der Agent verbindet sich ausgehend zu `wss://heimserver.<tailnet>.ts.net/agent`.
- Auf keinem Server wird ein Port für den Agent geöffnet.
- **Ausnahme Game-Relay (M15):** Auf einem als Eingang markierten Server (nur mit `HZ_AGENT_ALLOW_RELAY=1`) lauscht der Agent auf den Spielports der zugewiesenen Gameserver und leitet sie Byte für Byte über Tailscale an den Server weiter, auf dem das Spiel läuft. Ziele nur im Tailnet (100.64.0.0/10, fd7a:115c:a1e0::/48), Ports ab 1024 und nur im eingestellten Bereich, den man in der Firewall des Anbieters öffnet. Zu Hause ist dann keine Portweiterleitung nötig. Empfehlung: Eingang nur auf Cloud-VMs/VPS, nie am Heimserver.
- **Ausnahme Schlafmodus (M12):** Solange ein Gameserver schläft, lauscht der Agent auf genau den Spielports dieses Gameservers (die ohnehin für Freunde weitergeleitet sind), damit der erste Verbindungsversuch ihn weckt. Er antwortet nur mit „Schläft“ bzw. „Server startet“, leitet nie Daten weiter, begrenzt Größe, Zeit und Verbindungen und schließt die Ports, bevor das Spiel startet. Kein anderer Port, nie die Agent-Verbindung selbst. Wer das nicht will, schaltet „Beim Verbinden aufwecken“ aus.

## Server von Freunden (M45)
- Freunde mit Konto verbinden eigene Server über das Tailnet des Admins, mit eigenem Tag `tag:nookbase-friend`. Die Tailnet-Regel erlaubt diesem Tag nur die Zentrale auf Port 443 (Agent-WebSocket, Install-Skript, Code-Tausch). Kein anderes Gerät, kein Funnel.
- Der Admin setzt die Regel einmal auf „Konten & Rechte“ (automatisch mit dem OAuth-Client oder als Ausschnitt zum Einfügen).

## Router-Einstellungen

- **Adressreservierung** (DHCP-Reservierung im Router) für den Heimserver und jedes Gerät mit festen Diensten.
- **Portweiterleitung** nur für Gameserver, die zu Hause laufen und von außen erreichbar sein sollen. Die Zentrale zeigt beim Anlegen genau an, welche Ports (TCP/UDP) nötig sind.
- **DDNS** wird nur für Gameserver-Adressen zu Hause verwendet (`<ddns-name>:25565`).

## Gameserver von außen

| Wo läuft der Gameserver? | Adresse für Freunde | Nötig |
| --- | --- | --- |
| `oracle-a1` (empfohlen) | öffentliche Oracle-IP oder DDNS/DuckDNS-Name, Port | Ingress-Regel in der Oracle Security List und Firewall auf der VM (`iptables`/`ufw`) |
| `heimserver` | DDNS-Name zu Hause, Port | Portweiterleitung im Router |

Die Zentrale speichert pro Gameserver die `external_address` und zeigt sie zum Kopieren an.

## Share-Gateway (optional, Standard: aus)

Benutzerlinks funktionieren standardmäßig nur im Tailnet. Sollen Freunde ohne Tailscale einen Gameserver steuern:

- `apps/share` läuft auf `oracle-a1` als eigener Container hinter Caddy (automatisches HTTPS) unter einem kostenlosen DDNS-Namen.
- Das Gateway spricht über Tailscale mit dem Core, und zwar nur mit `/api/share-gateway/*`, authentifiziert mit `HZ_SHARE_GATEWAY_TOKEN`.
- Der Core akzeptiert auf dieser API nur: Share-Token prüfen, Status eines Gameservers lesen und die erlaubten Aktionen dieses Tokens ausführen.
- Rate-Limit am Gateway: 10 Anfragen pro Minute pro IP, 5 falsche PINs sperren den Link für 15 Min.

### Freunde-Zugang mit einem Klick (M26, Weg A)

Statt Caddy und DDNS kann die Zentrale das Gateway selbst einrichten (Einstellungen → Freunde-Zugang, mit Step-up):

- Auf einem Server, dessen Agent mit `install-agent.sh --share` (`HZ_AGENT_ALLOW_SHARE=1`) installiert ist, startet der Agent eine feste Compose-Datei: einen eigenen Tailscale-Knoten `hz-share` (Tag `tag:homelab-share`) und das Gateway im selben Netz-Namespace.
- Funnel gibt **nur** den Pfad `/s/` dieses Knotens frei. Der Host selbst, die Zentrale und alle Agents bleiben ohne Funnel; hat der Host Funnel an, bricht die Einrichtung ab.
- Die Tailnet-ACL erlaubt `tag:homelab-share` nur `hz-core:443` und gibt nur diesem Tag das Funnel-Attribut. Die Zentrale trägt das automatisch ein (OAuth-Recht `policy_file`) oder zeigt den Ausschnitt zum Kopieren.
- Erlaubt die Policy allen Geräten Zugriff (`src: ["*"]` in `acls` oder `grants`, so die Standard-Policy eines neuen Tailnets) oder Funnel für andere Geräte, bricht der ACL-Schritt ab, automatisch wie von Hand (dann beim „Weiter“, sofern die Zentrale die Policy lesen darf). Erst `"*"` durch `autogroup:member` ersetzen und Funnel auf `tag:homelab-share` beschränken.
- Die Tailnet-IPs des Knotens sperrt der Core ab der Installation, in jedem Zustand, bis der Agent den Knoten entfernt hat.
- Anfragen von den Tailnet-IPs des Knotens bekommen im Core 404 für alles außer `/api/share-gateway/*`, noch vor der Anmeldung.
- Der Auth-Key (einmalig, mit Tag) und das Gateway-Token liegen nur im Arbeitsspeicher und in den Env-Dateien des Agents (0600); der Auth-Key wird nach dem Start gelöscht.

### Datei-Sammel-Link (M40)

- Das Gateway nimmt zusätzlich `/s/u/<token>` (Seite), `GET /s/api/file-request` und `POST /s/api/file-request/upload` an und leitet nur an `/api/share-gateway/file-request[/upload]` weiter; das Token geht im Header `X-Upload-Token`, nie in der URL zum Core.
- Uploads nur als `application/octet-stream` mit `Content-Length` gleich `X-Upload-Size`, ohne `Transfer-Encoding`, gestreamt ohne Puffern. Limits: 30 Info-Abrufe pro Minute und IP, 20 Uploads pro Stunde und IP (der Core zählt IPv6 pro /64), 30 pro Stunde und Link, höchstens 4 gleichzeitig (2 pro Link, 2 pro IP), Gesamtzeit nach Größe (mindestens 1 Mbit/s).
- Weg B (Caddy): `request_body` bis 1 GB nur für den Upload-Pfad, sonst 8 KB.
- ClamAV läuft nur lokal (`127.0.0.1:3310`) oder im Tailnet; der Core akzeptiert für `HZ_CLAMAV_ADDR` nur Loopback, private Adressen oder `*.ts.net`.

## Checks von außen

Damit „Website erreichbar“ auch wirklich von außen geprüft wird, kann ein Check auf `oracle-a1` ausgeführt werden (`from_agent_id`). So erkennt man z. B., ob die Heim-IP oder eine Portweiterleitung ausgefallen ist.

## Lokale KI (M36, optional)

- Ollama lauscht nur auf der Tailnet-IP des gewählten Servers, Port 11434 (fest), nie auf `0.0.0.0`. Der Core ruft nur `http://<Tailnet-IP>:11434` mit festen Pfaden auf.
- Ollama hat **keine Anmeldung**: jedes Gerät im Tailnet kann den Port erreichen. Sollen andere Geräte ihn nicht nutzen, Port 11434 per Tailscale-ACL auf den Server der Zentrale beschränken, z. B. `{"action": "accept", "src": ["tag:zentrale"], "dst": ["tag:ki:11434"]}` und keine andere Regel für diesen Port.
- Modelle lädt Ollama selbst aus `registry.ollama.ai` (ausgehend, HTTPS).

## Ausgehende Verbindungen der Zusatzmodule (M18)

- **Discord-Bot:** Core → `https://discord.com/api/v10` (REST) und `wss://gateway.discord.gg` (Gateway), nur ausgehend. Es gibt keinen öffentlichen Endpunkt für Discord.
- **Schwachstellen-Scan:** Der Trivy-Container auf jedem Server lädt sein Image (Docker Hub), die Schwachstellen-Datenbank (`ghcr.io`/`mirror.gcr.io`) und die Image-Metadaten aus der jeweiligen Registry. Kein Port wird geöffnet.
- **Sprachsteuerung:** nutzt nur die bestehende Verbindung Core → Home Assistant. Alexa spricht mit Home Assistant (Nabu Casa oder `emulated_hue` im LAN), nie mit der Zentrale.
- **Store-Bilder (design round 2):** Core → `https://store.steampowered.com` (Spieldetails), `https://*.steamstatic.com` (Spielbilder) und `https://cdn.jsdelivr.net` (App-Logos von dashboard-icons). Nur feste Hosts, Weiterleitungen nur zu diesen, höchstens 4 MB, nur JPEG/PNG/WebP. Der Browser lädt die Bilder nur von der Zentrale (`/api/media`). Abschaltbar unter Einstellungen → Darstellung.
