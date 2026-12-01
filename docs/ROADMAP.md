# Roadmap

Arbeite die Meilensteine **in dieser Reihenfolge** ab. Jeder Meilenstein bekommt einen Branch `m<N>-<name>` und endet mit einem PR auf `main`. Fertig ist er erst, wenn
- alle Abnahmekriterien erfüllt sind,
- `pnpm check` grün ist (lint, typecheck, test),
- der Playwright-Smoke-Test des Meilensteins grün ist,
- `docs/CHANGELOG.md` einen Eintrag hat.

**Sub-Agents:** Innerhalb eines Meilensteins sind die Arbeitspakete (WP) mit **∥** parallel möglich. Jedes WP hat einen Besitzer-Ordner. Nur der Besitzer ändert Dateien darin. `packages/shared` gehört immer dem WP „Schema“, das zuerst fertig sein muss. Danach dürfen andere WPs dort nur nach Absprache ergänzen.

---

## M0: Fundament
**Ziel:** Ein lauffähiges, leeres Monorepo mit Werkzeugen und CI.

- pnpm-Workspaces: `apps/{core,web,agent,share}`, `packages/{shared,ui}`
- TypeScript strict, ESLint (flat config), Prettier, Vitest, Playwright
- Skripte: `dev`, `check`, `build`, `e2e` (siehe `AGENTS.md`)
- GitHub Actions: `check` + `build` bei jedem Push/PR, `pnpm audit --prod`
- `apps/core`: Fastify mit `/api/health`, Config-Validierung (zod) aus `.env`
- `apps/web`: Vite + React, lädt `design/tokens.css` und `design/components.css`, zeigt eine leere Seite mit `NavRail`
- `deploy/docker-compose.core.yml`: ein Image (Core liefert die Web-App aus), Volume für `data/`

**Abnahme:** `pnpm install && pnpm check && pnpm build` laufen sauber; `docker compose -f deploy/docker-compose.core.yml up` startet, und `/api/health` antwortet `{ok:true}`.

## M1: Designsystem, Shell, Login
- **WP Schema** (`packages/shared`): API-Schemas für Auth und Session.
- **WP UI ∥** (`packages/ui`): Alle Komponenten aus `design/reference/bundle.js` nach TSX portieren, mit den Props aus `design/reference/index.d.ts` und denselben `hz-`-Klassen. Dazu eine Storybook-freie Galerie unter `/dev/ui` (nur im Dev-Modus), die alle Previews aus `design/reference/previews` mit denselben Daten nachbaut. Visueller Vergleich: Playwright-Screenshot jeder Galerie-Karte in allen 3 Themes.
- **WP Auth ∥** (`apps/core/src/auth`, `apps/web/src/pages/login`): Setup-Assistent, Login, TOTP-Einrichtung mit QR, Wiederherstellungscodes, Sessions, Step-up, Rate-Limit, `audit_log`.
- **WP Shell** (`apps/web/src/routes`, Layout): NavRail mit Tastenkürzeln, untere Leiste am Handy, Statussatz-Bereich, ServerSwitch-Platzhalter, Befehlspalette (`Strg/⌘+K`, vorerst nur Navigation), Theme-Umschalter (dark/light, folgt System), PWA-Manifest und Icons aus `design/assets/`.

**Abnahme:** Erstes Setup → Login mit TOTP → leere Übersicht mit Navigation. Ohne Session gibt es auf jede `/api/*`-Route 401. Die UI-Galerie stimmt sichtbar mit den Previews überein. Tests für Login, falsches TOTP, Rate-Limit, Step-up.

## M2: Agent und Server
- **WP Schema:** `agent-protocol.ts` vollständig (alle Nachrichten aus `ARCHITECTURE.md`, auch die späteren, damit spätere Meilensteine nicht am Protokoll rütteln müssen).
- **WP Agent ∥** (`apps/agent`): Verbindung mit Backoff, `hello`/Enrollment, `metrics` (systeminformation), `inventory` (Updates via `apt list --upgradable` auf dem Host, reboot-required, SSH-Fehlversuche aus `journalctl`/auth.log, fail2ban falls vorhanden, Ports), Multi-Arch-Dockerfile, `deploy/docker-compose.agent.yml`, `deploy/install-agent.sh`.
- **WP Core-Agents ∥** (`apps/core/src/agents`, `metrics`, `servers`): Agent-Hub, Enrollment-Tokens, Speicherung und Verdichtung der Messwerte, Statusregeln (SPEC 5.1), Live-Topic `servers`.
- **WP Web-Server ∥** (`apps/web/src/pages/servers`, Übersicht-Abschnitt): `ServerList`, Serverdetail (UsageBars, Sparklines, System, Updates, Sicherheit), „Server hinzufügen“-Dialog mit Einzeiler, Aufräumen mit Vorschau, Neustart mit Bestätigung.

**Abnahme:** Zwei Agents (einer lokal per Docker, einer simuliert im Test) erscheinen live. Wird ein Agent gestoppt, steht der Server nach ≤ 90 s auf DOWN, und es gibt eine Meldung. Ein ARM64-Image wird in CI gebaut. Tests für Allowlist und Pfadprüfung.

## M3: Container
- Agent: Docker-Inventar plus Docker-Events, `container.*`, `compose.*`, Log-Streams
- Core/Web: Container-Seite gruppiert nach Server und Compose-Projekt, `ServiceRow`, Logs im `Terminal` (Folgen, Pause, Suche), Start/Stop/Neustart, „Image aktualisieren“
- Übersicht: Container-Kachel (Probleme zuerst)

**Abnahme:** Ein Container wird gestoppt → er steht live auf OFF/DOWN und erzeugt eine Meldung. Logs streamen. Nach einem Image-Update läuft der Container mit dem neuen Image.

## M4: Checks und Meldungen
- **WP Checks ∥** (`checks/`): HTTP, TCP, Ping über den Agent, SSL-Ablauf, RDAP, „ausführen von“ (Core oder Agent), 2-Fehlschläge-Regel, Verlauf.
- **WP Alerts ∥** (`alerts/`, `pages/alerts`): Meldungsmodell (offen/bestätigt/erledigt, Dedupe-Key), Seite „Meldungen“ mit Filtern, Web-Push (VAPID, Abo-Verwaltung, Testnachricht), Ruhezeit, warn-Bündelung, Wochenbericht.
- Web: Seite „Websites“ mit `WebCheckRow`, Check anlegen/bearbeiten.

**Abnahme:** Ein Check auf eine nicht erreichbare URL erzeugt nach 2 Intervallen eine CRIT-Meldung und eine Push-Nachricht am Handy (PWA über `tailscale serve`). Erholt sich der Check, kommt eine OK-Meldung, und die alte wird erledigt.

## M5: GitHub und Deploy
- Token-Einstellung, Polling mit ETag, Repos, CI-Status, Commits
- Deploy-Ziele, Deploy-Key-Erzeugung mit Anleitung, `deploy.run` im Agent (compose/script), Live-Log, Sperre pro Ziel, Rollback, Auto-Deploy bei grünem CI
- Seite „GitHub“ mit `RepoRow` und `CommitRow`-Verlauf, Kachel in der Übersicht

**Abnahme:** Ein Test-Repo mit `compose.yml` wird per Knopf auf den lokalen Agent deployt. Ein neuer Commit erscheint innerhalb von 60 s als „1 neu“. Ein Rollback stellt den vorherigen Commit wieder her. Bei rotem CI gibt es keinen Deploy-Knopf.

## M6: Gameserver
- **WP Vorlagen ∥** (`templates/games`): Die 6 Vorlagen aus SPEC 6.2 mit `compose.yml` + `template.json` und ein JSON-Schema für `template.json`.
- **WP Core-Games ∥** (`games/`): Vorlagen laden, Formular-Schema aus `template.json`, Compose rendern, Port-Vorschlag, RAM-Prüfung, Status/Spieler (minecraft-server-util, gamedig), RCON, Backups, Auto-Stopp.
- **WP Web-Games ∥** (`pages/games`): `GameTemplates`, Formular, Fortschritt beim Aufsetzen, `GameServer`-Kacheln, Detail mit Konsole, Backups, Einstellungen, Löschen, Hinweis zur Portweiterleitung.

**Abnahme:** Ein Minecraft-Paper-Server wird aus der Oberfläche auf dem lokalen Agent aufgesetzt, ist erreichbar, zeigt Spieler und TPS, die RCON-Konsole funktioniert, und ein Backup wird erstellt.

## M7: Benutzerlinks und Share-Gateway
- Share-Links (SPEC 6.4): erstellen, Rechte, Ablauf, PIN, widerrufen, Audit
- Share-Seite `/s/<token>` im Core (nur im Tailnet)
- `apps/share`: optionales öffentliches Gateway mit eigener Mini-UI (gleiche Tokens/CSS), enge Gateway-API im Core, Rate-Limits, Deploy-Anleitung mit Caddy für `oracle-a1`

**Abnahme:** Ein Link mit dem Recht „Starten/Stoppen“ kann den Server starten, aber keine Konsole öffnen (serverseitig geprüft, Test). Ein widerrufener Link gibt sofort 410. Das Gateway gibt keine internen Daten preis (Test auf die Antwortfelder).

## M8: Wohnung (Home Assistant)
- HA-Verbindung (WebSocket), Auswahl der Entitäten und Räume, `Toggle`/`Metric`, Türöffner als Button mit Bestätigung, Stromkosten-Schätzung (€/kWh einstellbar)
- Übersicht-Kachel „Wohnung“

**Abnahme:** Mit einer HA-Testinstanz (Docker, Demo-Integration) schalten Lichter live hin und her, und Sensoren aktualisieren sich.

## M9: Konsole, Wandmodus, Feinschliff
- Web-Konsole (xterm.js ↔ Agent-PTY) mit Step-up und Protokoll
- Wandmodus `/wall` mit Geräte-Token, Dimmen nachts
- Befehlspalette mit Aktionen
- Einstellungen vollständig (SPEC 13), Export der SQLite-Datenbank
- Leistung: Übersicht lädt < 1 s im Tailnet, Bundle < 400 kB gzip
- Barrierefreiheit: Tastatur überall, Fokusring, axe-Check in Playwright ohne ernste Fehler

**Abnahme:** Alle Smoke-Tests grün; ein Durchgang durch jede Seite in allen 3 Themes per Screenshot in `docs/screenshots/`.

---

## M10: Prioritäten und automatisches Drosseln
- Priorität pro Container/Gameserver (`wichtig`, `normal`, `niedrig`, „darf gestoppt werden“), Einstellungen pro Server (Schwellen, Automatik an/aus)
- Agent-Aktion `container.limit` (nur `docker update --cpus`, nie für `hz.role`-Container)
- Core-Regelwerk: drosseln, stoppen, aufheben, `wichtig` neu starten, Meldungen und Protokoll
- **Zeitpläne pro Stufe:** z. B. „niedrig“ Mo–Fr 18–23 Uhr ohne Drosselung bzw. mit höherem CPU-Anteil (Zeitzone `HZ_TIMEZONE`)
- **RAM-Reserve für „wichtig“:** pro Server wird RAM für die wichtigen Container freigehalten; ein Gameserver startet (von Hand, per Link oder automatisch) nur, wenn sein RAM-Limit in den freien RAM minus Reserve passt, sonst „Zu wenig RAM, X GB frei“
- **Kachel „Wer frisst gerade?“:** Top 3 Container nach CPU und RAM über alle Server, mit Drosseln/Stoppen (Stoppen fragt nach)
- Web: Priorität im Container- und Gameserver-Detail, Hinweis „gedrosselt“ in der Liste, Einstellungen

**Abnahme:** Ein simulierter Server über der Schwelle drosselt den `niedrig`-Container, nach weiteren 5 Min wird er gestoppt (wenn erlaubt), ein gestoppter `wichtig`-Container läuft binnen 1 Min wieder; im Zeitfenster wird nicht gedrosselt; ein Gameserver ohne Platz startet nicht. Sicherheitstests: kein Eingriff an Core/Agent, keine Aktion ohne Admin, Grenzen für `--cpus`, Benutzerlinks können die RAM-Reserve nicht umgehen.

---

## M11: Server anbinden, Lastverschiebung, Port-Abgleich
- **Server anbinden in einem Schritt:** „Server hinzufügen“ zeigt einen Code (8 Zeichen, 15 Min, einmalig) und einen Einzeiler `curl -fsSL https://<zentrale>/install.sh | sudo sh -s -- <code>`. Das Skript (vom Core ausgeliefert, nur im Tailnet erreichbar) prüft Docker und Tailscale, holt das Agent-Image (GHCR oder eigene Registry aus `HZ_AGENT_IMAGE`) und startet den Agent; die Seite zeigt live „verbunden“. Code-Tausch mit Rate-Limit, Code nie im Log.
- **Lastverschiebung:** Gameserver per Knopf auf einen anderen Server umziehen: Backup → Übertragung über die Zentrale (gestreamt, Größenlimit, Prüfsumme) → Restore → Start am Ziel → alter gestoppt; Ports am Ziel neu vorgeschlagen, Hinweis zur Portweiterleitung. Bricht etwas ab, bleibt der alte Server unverändert.
- **Port-Abgleich:** pro Server eine Soll-Liste offener Ports (aus dem ersten Inventar übernehmen, von Hand pflegbar); ein neuer lauschender Port auf `0.0.0.0`/öffentlich ergibt eine `warn`-Meldung „Neuer offener Port 8081 (nginx)“ mit „Erlauben“.

**Abnahme:** Ein neuer Sim-Agent kommt nur mit Code und Einzeiler online; ein Gameserver zieht zwischen zwei Sim-Servern um und läuft danach am Ziel; ein neuer Port meldet sich. Sicherheitstests: Code nur einmal, abgelaufen, Brute-Force-Grenze, `install.sh` enthält kein Secret, Umzug nur mit Step-up, kein Pfad außerhalb der Spielordner.

## M11b: Server mit einem Befehl komplett anbinden
- **Ein Befehl für einen frischen Server:** „Server hinzufügen“ zeigt `$(command -v sudo) sh -c '…'` (mit Leerzeichen davor, damit er nicht im Shell-Verlauf landet; ohne sudo läuft er als root direkt). Er installiert Tailscale mit dem offiziellen Skript, wenn es fehlt, meldet den Server im Tailnet an (nur wenn er noch nicht verbunden ist), holt `install.sh` über Tailscale (bei `*.ts.net` die Adresse aus `tailscale ip`, also auch ohne MagicDNS) und startet es mit dem Code.
- **Automatische Tailscale-Anmeldung:** Mit einem OAuth-Client (Einstellungen → Tailscale, Secret verschlüsselt, Step-up) erzeugt die Zentrale pro Code einen eigenen Auth-Key: einmal nutzbar, vorab freigegeben, nicht flüchtig, mit Tag, gültig so lange wie der Code. Er steht nur im angezeigten Befehl und wird nie gespeichert; Abbrechen widerruft ihn. Ohne Client oder wenn Tailscale ablehnt: `tailscale up` mit Login-Link und Hinweis.
- **`install.sh` räumt Hindernisse weg:** installiert Docker (get.docker.com) und Compose v2, wenn sie fehlen, startet den Docker-Dienst, lehnt den Docker-Snap ab (Entfernen nur nach „j“ am Terminal), prüft die CPU (x86_64/arm64), trägt den Namen der Zentrale in `/etc/hosts` ein, wenn MagicDNS am Server fehlt, und prüft `/api/health`, bevor der Code verbraucht wird. Alle Fehler auf Deutsch mit dem nächsten Schritt.

**Abnahme:** Auf einem Sim-Server ohne Tailscale und ohne Docker reicht der angezeigte Befehl bis „Agent läuft“. Sicherheitstests: Auth-Key einmalig, mit Tag, 15 Min, nie in DB/Log/Audit; OAuth-Secret verschlüsselt und nie in einer Antwort; Speichern und Entfernen nur mit Step-up; kein Wert im Befehl kann die Anführungszeichen verlassen; Snap ohne Terminal wird nicht entfernt.

## M12: Gameserver komplett
- **Schlafmodus:** Neue Gameserver schlafen nach 15 Min ohne Spieler (einstellbar, 0 = nie). Solange sie schlafen, lauscht der Agent auf ihren Ports (`game.wake.arm`): Minecraft zeigt in der Serverliste „Schläft“, der erste Login (bzw. bei anderen Spielen das erste Spielpaket) weckt den Server; der Spieler bekommt „Server startet, bitte in 1 Minute neu verbinden“. Aufwecken beachtet die RAM-Reserve (M10). Status „Schläft“ in Kachel, Detail und Benutzerlink.
- **Zeitpläne pro Gameserver:** Neustart und Backup an Wochentagen zu einer Uhrzeit (`HZ_TIMEZONE`), Neustart mit Warnung an die Spieler 5 und 1 Min vorher (RCON `say`); schlafende Server werden nicht geweckt.
- **Discord-Webhook:** „Server ist online“, offline, schläft, aufgeweckt; URL verschlüsselt, nur Discord-Hosts, nur Name, Spiel, externe Adresse und Spielerzahl.
- **Spielerstatistik:** Spielzeit pro Spieler, Sitzungen, Spitzenzeiten (Ø Spieler pro Stunde), Höchststand; 7 oder 30 Tage, Daten 90 Tage.
- **Mods und Plugins (Modrinth):** Für Paper (Plugins) und Fabric (Mods) suchen, installieren (nur `cdn.modrinth.com`, sha512 geprüft), entfernen; Hinweis „Neustart nötig“.
- **Benutzerlinks:** neue Rechte „Welt herunterladen“ (tar.zst, 1×/Stunde, so lange der Link gilt) und „Whitelist-Anfrage“ (Freund trägt Namen ein, Admin bestätigt nach Push).
- **Backup wiederherstellen per Knopf** (Step-up, Name bestätigen, vorher frisches Backup).
- **7 neue Vorlagen:** Satisfactory, Factorio, Enshrouded, Project Zomboid, ARK: Survival Evolved, Rust, V Rising (mit Architektur-Angabe, nur passende Server wählbar).
- **Netz am Server** (zuhause/Cloud/VPS) für den richtigen Hinweis zur Portweiterleitung; Gameserver-Container werden über das Label `homelab.game` erkannt.

**Abnahme:** Ein Minecraft-Server schläft nach der eingestellten Zeit ohne Spieler ein, ein Login-Versuch weckt ihn, danach läuft er; die Serverliste zeigt im Schlaf „Schläft“. Ein Zeitplan-Backup läuft zur eingestellten Minute. Ein Plugin wird aus Modrinth installiert und wieder entfernt. Ein Freund lädt über den Link die Welt herunter und stellt eine Whitelist-Anfrage, die der Admin bestätigt. Ein Backup wird wiederhergestellt. Sicherheitstests: Wake-Listener nur auf Ports des eigenen Spiels, keine Weiterleitung von Daten, Größen- und Verbindungsgrenzen, kein Wecken über Serverlisten-Pings; Mod-URLs nur von Modrinth mit Hash; Discord-URL nicht im Log und in keiner Antwort; Welt-Download nur mit Recht und Limit; Restore nur mit Step-up und ohne Pfade außerhalb des Spielordners.

---

## M13: NAS und Speicher
**Ziel:** Ein NAS (zuerst UGREEN NASync mit UGOS Pro, aber generisch für jeden Linux-Server mit md-RAID) hängt wie jeder andere Server an der Zentrale und zeigt seinen Speicher-Zustand.

- **WP Schema** (`packages/shared`): optionales Feld `inventory.storage` (Plattform, RAID-Arrays, Volumes, Platten mit SMART), API `GET /api/storage`, `GET /api/storage/:id`, Regeln für Meldungen (`storageProblems`), Modul `storage` (Standard an).
- **WP Agent ∥** (`apps/agent`, `deploy/`): Sammler `collect/storage.ts`: md-RAID aus `/proc/mdstat`, Volumes aus der Mount-Tabelle des Hosts mit Geräte-Kette (dm → md → Platte), Platten aus `/sys/block`, NVMe-Temperatur aus hwmon. SMART nur mit `HZ_AGENT_SMART=1` über `smartctl` aus dem Image, mit `--nocheck=standby` (weckt keine schlafende Platte), höchstens alle 10 Min pro Platte. Override `deploy/docker-compose.agent.smart.yml` (nur Lesezugriff auf die Platten, `CAP_SYS_RAWIO`). `install-agent.sh --smart` und der Einzeiler (`… -- <code> --smart`) schalten es ein, auf einem UGREEN-NAS automatisch.
- **WP Core ∥** (`apps/core/src/storage`): letzter Stand pro Server (Tabelle `server_storage`, Migration 14), Meldungen: RAID beschädigt oder inaktiv (crit), SMART meldet Ausfall (crit), defekte Sektoren, Medienfehler, SSD abgenutzt (warn), Plattentemperatur (HDD 50/60 °C, SATA-SSD 60/70 °C, NVMe 70/80 °C); erledigt sich mit OK-Meldung. Modul aus: keine Routen, keine Meldungen.
- **WP Web ∥** (`apps/web/src/pages/storage`): Abschnitt „Speicher“ im Serverdetail (RAID mit Rebuild-Fortschritt, Volumes als UsageBar, Platten mit Zustand, Temperatur, Betriebsstunden, „schläft“), Kachel „Speicher“ in der Übersicht, Schalter unter Einstellungen → Module.

**Abnahme:** Ein simuliertes UGREEN-NAS zeigt RAID, Volumes und Platten. Fällt eine Platte aus dem RAID, gibt es eine CRIT-Meldung, nach dem Neuaufbau eine OK-Meldung. Sicherheitstests: `smartctl` nur mit festen, lesenden Argumenten und gültigen Plattennamen, kein Wecken schlafender Platten, strenges Schema mit Obergrenzen, Routen nur mit Admin-Session und nur lesend, Override gibt nur Lesezugriff auf Blockgeräte.

### M13b: NAS als Backup-Ziel (ohne Agent auf dem NAS)

Für NAS, auf denen kein Agent läuft (z. B. UGREEN DH2300, kein offizielles Docker). Das NAS bleibt unverändert.

- [x] Eine Freigabe des NAS wird auf einem Server unter `/opt/homelab/backup-target` eingebunden (SMB/NFS/USB, Anleitung in `deploy/README.md`).
- [x] Agent-Aktionen `backup.target.status`, `backup.target.sync`, `backup.target.store` (`packages/shared/src/agent-backup-target.ts`). Geschrieben wird nur, wenn der Pfad ein eigener, beschreibbarer Mount ist; sonst Meldung und keine Kopie.
- [x] Jede Nacht (Uhrzeit einstellbar) und per „Jetzt kopieren“: Gameserver-Backups der gewählten Server aufs NAS, verifiziert (sha256 nach dem Zurücklesen), neueste N behalten.
- [x] Datenbank-Schnappschuss (`VACUUM INTO`) von der Zentrale an den Agent gestreamt (Transfer-Protokoll aus M11, Core als Sender), verifiziert, neueste N behalten.
- [x] Meldungen: Freigabe nicht eingebunden / schreibgeschützt, NAS voll, Kopie fehlgeschlagen; OK-Eintrag, wenn es wieder klappt.
- [x] Einstellungen → Backup → „NAS als Backup-Ziel“ (Server, Datenbank-Ziel, Uhrzeit, Anzahl), Änderung nur mit Step-up. Teil des Moduls `storage`.
- [x] Erreichbarkeit des NAS über normale HTTP-/TCP-Checks (Weboberfläche, SMB 445), dokumentiert.
- [x] Sicherheitstests: keine Symlinks auf dem Ziel oder bei den Quellen, nur Namensmuster, kein Schreiben ohne Mount, Step-up, Module aus, Schlüssel nicht in der Kopie.

## M14: Anbindungen (Proxmox, Pi-hole/AdGuard, FRITZ!Box, Uptime Kuma, Wake-on-LAN, Discord/Telegram/ntfy)
Wunsch des Admins vom 26.11.2026. Vier neue Module (alle standardmäßig aus, Einschalten mit Step-up), dazu Wake-on-LAN und weitere Meldungskanäle im Core. Schemas: `packages/shared/src/api/integrations.ts`.
- **WP Schema** (`packages/shared`): Einstellungen, Daten und Aktionen jeder Anbindung, Agent-Aktion `wol.send`, Module `proxmox`, `dnsfilter`, `fritzbox`, `uptimekuma`.
- **WP Core ∥** (`apps/core/src/integrations`, `apps/core/src/notify`, `apps/core/src/wol`): ein gemeinsamer HTTP-Client für Anbindungen (kein Folgen von Weiterleitungen, 8 s, 4 MB, eigene CA statt abgeschalteter Prüfung), Zugangsdaten verschlüsselt, URL-Wechsel verwirft das Token. Proxmox (VMs und LXC über API-Token; Starten, Herunterfahren, Stoppen, Neustart; alles außer Starten mit Step-up), Pi-hole v6 und AdGuard Home (Statistik, Blocken 5/15/30/60 Min pausieren), FRITZ!Box über TR-064 (Internet-Status, Geräte, Neustart mit Step-up), Uptime Kuma (Monitore über `/metrics` mit API-Key lesen, als eigene Checks übernehmen), Wake-on-LAN (MAC pro Server, gesendet von der Zentrale oder einem Agent im selben LAN), Meldungskanäle Discord-Webhook, Telegram-Bot und ntfy mit denselben Regeln wie Push (Ruhezeit, Bündeln) und maskierten Adressen. Meldung, wenn eine Anbindung 5 Min nicht erreichbar ist oder das Internet weg ist.
- **WP Agent ∥** (`apps/agent`): Aktion `wol.send` (nur das Magic Packet an Broadcast:7/9, Rate-Limit).
- **WP Web ∥** (`apps/web`): Seite „VMs“ (Proxmox), Seite „Netzwerk“ (FRITZ!Box und DNS-Filter), Uptime-Kuma-Bereich auf „Websites“, „Aufwecken“ im Server-Detail, Einstellungen „Anbindungen“ und „Meldungskanäle“, Kachel „Heimnetz“ auf der Übersicht.

**Abnahme:** Gegen Test-Server (Proxmox-, Pi-hole-, AdGuard-, FRITZ!Box- und Kuma-Attrappen im Test) erscheinen VMs, Statistik, Geräte und Monitore; eine VM startet, Stoppen verlangt Step-up; Blocken pausiert und läuft danach wieder; ein Kuma-Monitor wird zum Check; ein Magic Packet geht raus; eine Meldung kommt im Discord-, Telegram- und ntfy-Test-Endpunkt an. Sicherheitstests: keine Link-lokalen Ziele, keine Weiterleitung, kein Token nach URL-Wechsel an den neuen Host, keine Secrets in Antworten, Logs und Fehlern, Proxmox-Aktionen nur für bekannte Gäste, Discord nur an discord.com, Telegram nur an api.telegram.org, ausgeschaltetes Modul antwortet 404.

---

## M16: Server im Detail (Überwachung und Verwaltung)
_M14 (Anbindungen) und M15 (Game-Relay) entstehen parallel in eigenen Branches._

**Ziel:** Jeder einzelne Server lässt sich in seiner Detailseite überwachen und verwalten, ohne SSH. Baut auf Serverdetail (M2), Aufräumen/Neustart (M2) und Speicher (M13) auf. Schemas: `packages/shared/src/api/server-admin.ts` und der M16-Block in `agent-protocol.ts`.

- **Verlauf:** Zeitraum 1 h / 24 h / 7 Tage / 30 Tage für CPU, RAM, Netz ein/aus, Temperatur und höchste Disk-Belegung (`diskMax`), aus den vorhandenen Rohdaten und Verdichtungen; Min/Ø/Max je Reihe.
- **Speicher:** Partitionen/Mounts (aus `metrics.disks`) als `UsageBar`, Abschnitt „Speicher“ aus M13 bleibt; **größte Ordner** (`system.du`, nur lesend, `du -x -d1`, höchstens 30 Einträge, zum Hineinklicken, nie unter `/proc`, `/sys`, `/dev`, `/run`); **Docker-Belegung** (`system.dockerDf`: Images, Container, Volumes, Build-Cache, jeweils ungenutzt); **Aufräumen mit Auswahl** (`system.cleanup { items }`: apt-Cache, alte Kernel, Journal, ungenutzte Images, Build-Cache). Container und Volumes werden nie gelöscht (schlafende Gameserver sind gestoppte Container).
- **Dienste:** systemd-Units mit Zustand, fehlgeschlagene zuerst (`system.services`); fehlgeschlagene Units kommen mit dem Inventar (`failedServices`) und ergeben eine `warn`-Meldung und einen Status-Grund. Starten/Stoppen/Neustarten nur für Units in `HZ_AGENT_SERVICES` auf dem Agent und nie für `SERVICE_DENYLIST` (tailscaled, docker, ssh, systemd-* …).
- **Prozesse:** Top 25 nach CPU oder RAM (`system.processes`): PID, Name, Benutzer, CPU, RAM, Container. Nur Prozessnamen, nie Kommandozeilen.
- **Herunterfahren** (`system.shutdown`) neben Neustart: Step-up und Servername eintippen, Hinweis „bleibt aus bis zum Einschalten (oder Wake-on-LAN)“.

**Abnahme:** Im Serverdetail eines Sim-Agents wechselt der Verlauf zwischen 1 h und 30 Tagen, „größte Ordner“ lässt sich bis in einen Unterordner aufklappen, die Docker-Belegung erscheint, Aufräumen mit nur „Build-Cache“ räumt nur den Build-Cache, eine fehlgeschlagene Unit ergibt eine Meldung, ein erlaubter Dienst wird neu gestartet, die Prozessliste sortiert nach RAM, Herunterfahren verlangt Step-up und Namen. Sicherheitstests: Pfadprüfung für `system.du` (auch nach `realpath` im Agent), Units nur mit Allowlist und nie aus der Sperrliste, keine Kommandozeilen in der Prozessliste, Shutdown ohne Step-up oder mit falschem Namen abgelehnt, alle Routen nur mit Admin-Session, Rate-Limit auf `du`.

## M17: Auto-Update
**Ziel:** Die Zentrale und alle Agents halten sich selbst aktuell, optional auch die Betriebssystem-Pakete, in einem Wartungsfenster pro Server, mit Rollback und Meldung. Schemas: `packages/shared/src/api/updates.ts` und der M17-Block in `agent-protocol.ts`.

- **Richtlinie pro Server** (Einstellung, Standard: Agent und Zentrale an, OS-Pakete aus, Neustart aus, täglich 03:00 für 120 Min in `HZ_TIMEZONE`): Agent, Zentrale (nur der Server mit dem `hz.role=core`-Container), OS-Pakete, Neustart bei Bedarf (Einschalten mit Step-up), Wochentage, Start, Dauer.
- **Prüfen:** `update.check` holt den Image-Tag, den der Container schon nutzt (nie ein anderes Image), und vergleicht die Image-ID; Versionen aus den OCI-Labels (`org.opencontainers.image.version`/`revision`). Täglich und per Knopf.
- **Aktualisieren:** `update.apply` antwortet sofort, das Ergebnis kommt als Event `update_result` (auch nach einem Neuverbinden, im Agent gespeichert).
  - Zentrale: Der Agent auf demselben Server zieht das neue Image, ersetzt den Core-Container (gleiche Konfiguration, Volumes bleiben) und wartet bis zu 3 Min auf den Docker-Health-Check des Cores; sonst kommt der alte Container zurück (`rolled_back`).
  - Agent: Ein kurzlebiger Helfer-Container aus dem **alten** Image (Label `hz.role=updater`, nur Docker-Socket und Agent-Datenvolume) ersetzt den Agent und wartet bis zu 3 Min, bis der neue Agent mit dem Core verbunden ist (Health-Check im Agent-Image); sonst Rollback.
  - OS: `system.upgrade` (`apt-get update` + `apt-get -y upgrade`, feste Argumente, keine Entfernungen, Konfigurationsdateien bleiben); danach Neustart im Fenster, wenn eingeschaltet und nötig.
- **Ablauf im Fenster:** ein Server nach dem anderen, pro Server OS → Agent → Zentrale (der Core-Server zuletzt) → Neustart; jeder Schritt höchstens einmal pro Fenster; ohne Ergebnis nach 15 Min `timeout`.
- **Meldungen:** `info` bei Erfolg („Agent auf pi aktualisiert: sha-1a2b3c4 → sha-5d6e7f8“), `warn` bei Rollback und Zeitüberschreitung, `crit` wenn nach einem Fehler nichts mehr läuft. Verlauf der letzten 50 Läufe.
- **Web:** Kachel „Auto-Update“ im Serverdetail (Richtlinie, Versionen, „Jetzt prüfen“, „Jetzt aktualisieren“, letzter Lauf), Abschnitt „Updates“ unter Einstellungen mit allen Servern und dem Verlauf, Live-Topic `updates`.

**Abnahme:** Ein Sim-Agent bekommt ein neueres Agent-Image und läuft danach damit; ein absichtlich kaputtes Image (Health-Check rot) wird zurückgerollt, und es kommt eine `warn`-Meldung; ein Core-Update im Docker-Smoke ersetzt den Core-Container und die Zentrale ist danach wieder erreichbar; außerhalb des Fensters startet kein geplanter Lauf. Sicherheitstests: nur `agent`/`core` als Ziel, nie ein Image aus der Anfrage, Helfer-Container mit minimalen Rechten und geschützt wie Core/Agent, `system.upgrade` mit festen Argumenten, Neustart-Automatik nur mit Step-up, Ergebnis-Events nur für bekannte, laufende Runs, alle Routen nur mit Admin-Session.
## M15: Game-Relay (Eingänge) und feste Adressen
- **Eingang pro Server:** Jeder Server mit öffentlicher IPv4 kann als Eingang markiert werden (Step-up, Portbereich, den man in der Firewall des Anbieters öffnet), auch mehrere. Der Agent dort braucht `HZ_AGENT_ALLOW_RELAY=1`.
- **Relay pro Gameserver:** Ein Gameserver bekommt einen Eingang. Der Agent am Eingang nimmt die Spielports (gleiche Nummern) an und leitet TCP und UDP über Tailscale zum Server, auf dem das Spiel gerade läuft (`relay.set`). Kein Router-Portforwarding zu Hause nötig. Der Schlafmodus funktioniert durch das Relay (das Wecken kommt am Spielserver an).
- **Umzug behält die Adresse:** Zieht ein Gameserver um (M11) oder ändern sich Ports, stellt die Zentrale die Relay-Ziele sofort um. Freunde behalten Adresse und Port.
- **Feste DNS-Namen (optional):** pro Gameserver ein Name; die Zentrale setzt den A-Record auf die IP des Eingangs (seit M20 über das Domains-Modul: Anbieter Cloudflare oder DuckDNS unter Internet → Domains, der Eintrag gehört dem Relay). Wechselt der Eingang, zieht der DNS-Eintrag mit.
- **Web:** Einstellungen → Eingänge (Liste, Portbereich, Firewall-Hinweis), im Gameserver-Detail „Erreichbar über“ mit Eingang, Name, Zustand; Benutzerlinks zeigen die Relay-Adresse.

**Abnahme:** Zwei Sim-Server und ein Sim-Eingang: ein Gameserver ist über den Eingang erreichbar (TCP und UDP, echter Datenfluss im Test), zieht auf den zweiten Server um und ist danach über dieselbe Adresse erreichbar; ein DNS-Name wird bei einem Fake-Anbieter gesetzt und beim Eingangswechsel umgestellt. Sicherheitstests: Relay nur mit `HZ_AGENT_ALLOW_RELAY=1`, Ziele nur im Tailnet, keine Ports unter 1024 oder außerhalb des Bereichs, keine Überschneidungen, Grenzen für Verbindungen und Leerlauf, DNS-Token nie in Antwort oder Log, DNS-Anfragen nur an die festen Anbieter-Hosts, Step-up für Eingänge, Relays und DNS.

## M18: Zusatzmodule Log-Suche, Schwachstellen-Scan, Fail2ban, Discord-Bot, Sprachsteuerung
**Ziel:** Fünf optionale Module (alle Standard aus, unter Einstellungen → Module). Discord-Bot und Sprachsteuerung steuern von außerhalb der Zentrale und brauchen zum Einschalten Step-up. Keine neue Migration (Einstellungen im `settings`-Speicher), damit parallele Meilensteine nicht kollidieren.

- **WP Schema** (`packages/shared`): Agent-Aktionen in `agent-ops.ts` (`logs.search`, `image.scan`, `fail2ban.status`, `fail2ban.unban`), API in `api/ops.ts`, Module in `api/modules.ts`, Share-Protokoll `via: discord`.
- **WP Agent ∥** (`apps/agent`): Log-Suche als reine Textsuche (nie Regex) über `docker logs --since/--tail`; Scan mit dem per Digest gepinnten Trivy-Image als Nachbar-Container mit `--image-src remote` (kein Docker-Socket, read-only, `cap-drop ALL`, Speicher- und PID-Limit), lokal gebaute Images gelten als „nicht prüfbar“; Fail2ban über `fail2ban-client` auf dem Host, Entsperren nur für vorhandene Jails und gültige IPs.
- **WP Core ∥** (`apps/core/src/ops`, `discord`, `voice`): Log-Suche über alle Server (Rate-Limit, Suchtext nie im Log), nächtlicher Scan zur eingestellten Uhrzeit mit `warn`-Meldung pro Container, Fail2ban-Übersicht mit 30 s Cache und Entsperren mit Protokoll. Discord-Bot über das Discord-Gateway (nur ausgehend, kein öffentlicher Endpunkt), Slash-Befehle `/status`, `/start`, `/stop`, `/restart` nur für Freunde, deren Discord-ID der Admin an einen aktiven Benutzerlink gebunden hat, mit genau dessen Rechten und RAM-Reserve. Sprachsteuerung über die bestehende Home-Assistant-Verbindung: ein `input_boolean` pro Gameserver startet/stoppt, ein `input_text` zeigt den Status (für Echo Show und Alexa), Abklingzeit 1 Min.
- **WP Web ∥** (`apps/web`): Seite „Log-Suche“, Seite „Sicherheit“ (Schwachstellen, Fail2ban), Einstellungen „Discord-Bot“ und „Sprachsteuerung“, Schalter unter Module.

**Abnahme:** Eine Suche findet eine Zeile in Containern zweier Sim-Server; ein Scan-Ergebnis mit kritischer Lücke erzeugt eine Meldung, die nach dem Fix verschwindet; eine gesperrte IP wird entsperrt; ein gebundener Freund startet per Slash-Befehl seinen Gameserver, ein fremder nicht; ein HA-Schalter startet den Gameserver und spiegelt den Status zurück. Sicherheitstests: Module aus = 404, keine Route ohne Session, kein Regex aus Nutzereingabe, kein Docker-Socket und kein Host-Pfad für Trivy, Bot-Token nie in Antwort oder Log, Discord nur von der eingestellten Guild, abgelaufene/widerrufene Links wirken nicht, Gateway-URL nur `*.discord.gg`, Sprachsteuerung nur `input_boolean`/`input_text`.

---

## M20: Automatik und Netzwerk (Aufgaben, Selbstheilung, Speedtest, Domains)
**Ziel:** Wiederkehrende Arbeit und kleine Ausfälle erledigt die Zentrale selbst; Internet-Geschwindigkeit, eigene Domains und Zertifikate sind an einem Ort. Vier optionale Module, alle Standard aus (`tasks` und `domains` mit Step-up beim Einschalten). M14 bis M19 gehören parallelen Threads (Anbindungen, Game-Relay, Server-Detail, Auto-Update, Ops-Zusatzmodule).

- **WP Schema** (`packages/shared`): `agent-automation.ts` (Agent-Aktionen `task.exec`, `speedtest.run`, `cert.write`, `cert.remove`, `app.remove`, per `...automationRpcParams` in der Allowlist, Fähigkeit `capabilities.tasks`), `api/tasks.ts`, `api/selfheal.ts`, `api/speedtest.ts`, `api/domains.ts`, Module in `api/modules.ts`, Migration 19.
- **WP Core ∥** (`apps/core/src/tasks|selfheal|speedtest|domains`, verdrahtet über `features.ts`):
  - **Geplante Aufgaben pro Server:** Container neu starten/starten/stoppen, Stack aktualisieren (pull + up), Docker aufräumen, wöchentlich zu Uhrzeiten oder alle N Minuten (ab 5). `Befehl ausführen` nur, wenn der Agent mit `HZ_AGENT_ALLOW_TASKS=1` läuft, Anlegen/Ändern/Starten mit Step-up, Befehl verschlüsselt gespeichert, nie im Log. Letzte 50 Läufe mit Ausgabe, Meldung bei Fehler.
  - **Selbstheilung:** `unhealthy` länger als die Schonfrist, Absturz (wenn gewählt) oder verknüpfter Website-Check DOWN → Neustart. Höchstens 3 Neustarts in 30 Min (einstellbar), dann „aufgegeben“ mit CRIT-Meldung, bis der Container 10 Min gesund ist oder der Admin zurücksetzt. Nie `hz.role`, nie vom Admin oder von M10 gestoppte Container, abgestürzte `wichtig`-Container bleiben bei M10.
  - **Speedtest-Verlauf:** ein gewählter Server misst alle N Stunden gegen `speed.cloudflare.com` (Download, Upload, Ping, Jitter), 90 Tage Verlauf, Schwellen mit Meldung nach 3 langsamen Messungen in Folge.
  - *Nachtrag:* Standard-Engine ist die Ookla Speedtest CLI (SPEC 18.3), Cloudflare bleibt Ersatz. Agent-Aktion `speedtest.install` (nur nach Zustimmung zu Lizenz + DSGVO mit Step-up, Download nur von `install.speedtest.net`, SHA-256 je Architektur festgelegt), `speedtest.run` mit `engine` (`ookla` | `cloudflare`) und optionaler Ookla-Server-ID. `speedtest.uninstall` beim Zurückziehen. Engine, Ersatz und Ookla-Server in eigenen Spalten (Migration 20), Zustimmung und Installation im Settings-Eintrag `speedtest`. Die CLI läuft als `nobody` (SECURITY.md).
  - **Domains und Zertifikate:** DNS-Anbieter Cloudflare und DuckDNS (Token verschlüsselt), Einträge A/AAAA/CNAME mit Ziel „öffentliche IP von Server X“ (DynDNS) oder fest, ACME-Zertifikate (Let's Encrypt, DNS-01, auch Wildcards), Verlängerung 30 Tage vorher, Verteilung auf gewählte Server nach `/opt/homelab/certs/<name>/`. Schnittstelle `DomainService.ensureRecord/removeRecord` für das Game-Relay (M15).
- **WP Agent ∥** (`apps/agent`, `deploy/`): `task.exec` (Host-Shell wie die Konsole, ohne TTY, Zeitlimit, Prozessgruppe beenden, Ausgabe gekürzt), `speedtest.run` (Cloudflare mit Byte- und Zeitgrenzen; später Ookla-CLI als Standard, siehe Nachtrag), `cert.write`/`cert.remove`, `HZ_AGENT_ALLOW_TASKS` im Compose und im Installer (`--tasks`).
- **WP Web ∥** (`apps/web`): Seite „Automatik“ (Aufgaben, Selbstheilung), Seite „Internet“ (Speedtest-Verlauf, Domains, Zertifikate), Schalter unter Einstellungen → Module.

**Abnahme:** Eine Aufgabe startet einen Sim-Container zur eingestellten Minute neu; ein `unhealthy`-Container wird neu gestartet und nach 3 Versuchen aufgegeben (CRIT-Meldung); ein Speedtest landet im Verlauf; ein DuckDNS-Eintrag folgt der öffentlichen IP eines Sim-Servers; ein Zertifikat wird gegen einen ACME-Testserver ausgestellt und auf einen Server verteilt. Sicherheitstests: `task.exec` ohne `HZ_AGENT_ALLOW_TASKS` abgelehnt, Befehl-Aufgaben nur mit Step-up, Befehl in keiner Antwort/Log; keine Selbstheilung an `hz.role`; Speedtest nur gegen Cloudflare bzw. die Ookla-CLI nur von `install.speedtest.net` mit fester Prüfsumme, nur nach Zustimmung mit Step-up, ohne Root; DNS/ACME nur zu erlaubten Hosts ohne Weiterleitungen; Tokens und private Schlüssel in keiner Antwort, keinem Log; fremde DNS-Einträge werden nicht überschrieben.

---

## M21: App-Store und Stack-Vorlagen
**Ziel:** Jellyfin, Nextcloud, Vaultwarden und Co. mit einem Klick auf einem gewählten Server installieren; eigene Docker-Compose-Vorlagen als Basis. Modul `apps`, Standard aus.

- **WP Schema** (`packages/shared/src/api/apps.ts`): Vorlagen-Metadaten (Parameter: Text, Passwort, Port, Zahl, Auswahl, Ja/Nein), Installationen, Vorschau, Regeln `COMPOSE_FORBIDDEN`.
- **WP Vorlagen ∥** (`templates/apps/<id>/template.json + compose.yml`): mindestens Jellyfin, Nextcloud, Vaultwarden, Forgejo, Paperless-ngx, Syncthing, Audiobookshelf, Navidrome, FreshRSS, Uptime Kuma, Mealie; Images auf Versionen gepinnt, Ports immer `${BIND}:…`, Daten unter `./data/`.
- **WP Core ∥** (`apps/core/src/appstore`): Vorlagen laden und prüfen (eingebaut und eigene), Sicherheitsprüfung jeder Compose-Datei (kein privileged, kein Docker-Socket, keine Host-Pfade außerhalb des App-Ordners …), Installation über `compose.write` + `compose.up` nach `/opt/homelab/apps/<appId>/`, Passwörter erzeugt und verschlüsselt, Prüfung Architektur, RAM (M10-Reserve) und freie Ports, Start/Stopp/Neustart/Aktualisieren, Entfernen mit Step-up und Namensbestätigung (`app.remove`).
- **WP Web ∥** (`apps/web`): Seite „Apps“ (Katalog nach Kategorien, Installieren-Dialog mit Server, Bind-Adresse, Parametern und Vorschau, installierte Apps mit Status und „Öffnen“), Editor für eigene Vorlagen.

**Abnahme:** Vaultwarden wird auf einem Sim-Server installiert, läuft, wird aktualisiert und entfernt; eine eigene Vorlage mit `privileged: true` wird abgelehnt; ein belegter Port verhindert die Installation. Sicherheitstests: jede verbotene Compose-Option, Pfad-Ausbruch (`../`, absolute Pfade, Symlinks), Parameterwerte mit `$`/Zeilenumbruch, Passwörter nur mit Step-up lesbar, Entfernen nur mit Step-up, nie Container mit `hz.role`.

---

## M22: Cloud-Server (zuerst Azure)
Wunsch des Admins vom 26.11.2026: Azure-Konto einmal verknüpfen, dann bestellt die Zentrale beim Anlegen eines Gameservers selbst einen passenden Server und zahlt nur, wenn wirklich gespielt wird. Modul `cloud` (Standard aus, Einschalten mit Step-up), generisch über `CLOUD_PROVIDERS`, damit später weitere Anbieter dazukommen. Schemas: `packages/shared/src/api/cloud.ts`.

- **WP Schema** (`packages/shared`): Azure-Zugang (Tenant, App, Secret, Abo, Ressourcengruppe, Region, Tailscale-Auth-Key, Budget), feste Größen-, Disk- und Regionsliste mit Preis-Schätzung, Größen-Empfehlung pro Spiel-RAM, Maschinen mit Zuständen, Bestellung mit bestätigtem Preis und optionalem Gameserver.
- **WP Core ∥** (`apps/core/src/cloud`): Azure-Client nur gegen feste Hosts (Token per Client Credentials, ARM-REST für VNet, NSG, öffentliche IP, NIC, VM; Retail Prices API für echte Preise), cloud-init installiert Docker, Tailscale und den Agent mit Einzeiler-Code (M11), danach wird der Gameserver darauf angelegt und die NSG öffnet genau seine Ports. Schlafmodus: liegen alle Spiele einer Maschine die eingestellte Zeit still, wird die VM deallocated; ein Start eines Spiels (Admin, Benutzerlink, Discord, Sprache) startet zuerst die VM. Laufzeit pro Monat, Kosten-Schätzung, Budget mit Warnung bei 80 % und Sperre automatischer Starts ab 100 %. Löschen mit Step-up und Namensbestätigung räumt alle Azure-Ressourcen der Maschine weg.
- **WP Web ∥** (`apps/web`): Seite „Cloud“ (Zugang, Budget, Maschinen mit Zustand, Kosten, Starten/Schlafen/Löschen), im Gameserver-Formular das Ziel „Neuer Azure-Server“ mit empfohlener Größe, Kosten pro Stunde/Monat und Bestätigung, Schalter unter Module.

**Abnahme:** Gegen eine Azure-Attrappe (Test und e2e) wird eine Maschine mit Minecraft bestellt (empfohlen B2ms, nicht die größte), der simulierte Agent meldet sich, der Gameserver entsteht darauf; nach der Leerlaufzeit wird die VM deallocated, ein Start über den Benutzerlink startet zuerst die VM; das Budget warnt und sperrt automatische Starts; Löschen verlangt Step-up und Namen. Sicherheitstests: Modul aus = 404, nur feste Azure-Hosts (Override nur mit `HZ_DEMO=1` auf 127.0.0.1), keine Pfadteile aus Eingaben ohne Prüfung, Secrets nie in Antwort, Log oder Fehler, Secret verworfen bei Wechsel von Tenant/App/Abo, keine Bestellung ohne passenden bestätigten Preis, NSG nur Spielports (kein SSH, kein RCON), VM ohne Passwort.

## M23: Docker komplett
Wunsch des Admins vom 27.11.2026: „alle Docker-Sachen steuern und ein SSH-Terminal drinnen“. Das Host-Terminal gibt es seit M9; M23 schließt die Docker-Lücken (SPEC 6.1b). Schemas: `packages/shared/src/agent-docker.ts`, `packages/shared/src/api/docker.ts`.

- **WP Schema** (`packages/shared`): Agent-Aktionen `container.remove`, `container.inspect`, `docker.images|volumes|networks`, `image.pull|remove`, `volume.remove`, `network.remove`, `stack.op`; `pty.open` mit optionalem `container`; REST-Routen und Konsolen-Ziel.
- **WP Agent ∥** (`apps/agent`): Handler mit Schutz für `hz.role`, nie `force`, Env-Werte nie im Ergebnis, Stacks außerhalb `/opt/homelab/` über den Host-Compose, Container-Shell per `docker exec` mit fester Argumentliste.
- **WP Core ∥** (`apps/core/src/docker`, `terminal`): Routen mit Step-up und Namensbestätigung, Absichten (keine Fehlalarme bei Stopp), Audit, Konsole mit Container-Ziel, „Agent zu alt“ für alte Agents.
- **WP Web ∥** (`apps/web`): Details, Entfernen, Shell-Knopf, Stack-Aktionen, Bereich Images/Volumes/Netzwerke, Ziel-Auswahl in der Konsole.

**Abnahme:** Gegen den simulierten Agent: Details zeigen Mounts und nur Env-Namen; Images, Volumes und Netzwerke werden gelistet; Stack-Neustart und Container-Entfernen laufen durch. Sicherheitstests: ohne Session 401, Entfernen ohne Step-up 403, falscher Name 400, geschützte Container/Images/Volumes/Netzwerke abgelehnt, Gameserver 409, kein `force`, keine Pfade oder Befehle vom Draht, Shell-Argumente fest, Env-Werte nie in Antwort oder Log.

---

## M24: KI-Vorschläge, schneller Docker-Wechsel, interaktive Gameserver
Wunsch des Admins vom 27.11.2026. Modul `ai` (Standard aus, Einschalten mit Step-up), anbieterneutral (Anthropic, OpenAI, Ollama im Tailnet). Feste Regeln liefern Vorschläge auch ohne Key, das Sprachmodell sortiert und erklärt nur. Vorschläge sind nie Aktionen: „Anwenden“ ruft nur Aktionen aus `SUGGESTION_ACTIONS` über bestehende Routen mit deren Step-up auf. Dazu Stack-Versionen mit Wechsel und automatischem Rollback, Bauplan-Assistent für neue Server, Gameserver-Einstellungen als Formular mit Live-Änderung per RCON und automatische Vorschläge für RAM, Schlafzeit, Version, Mods und Host (inkl. Azure). Voraussetzung: M23 und M11b gemergt. Arbeitspakete, Abnahme und Sicherheitstests: `docs/M24-KI-PLAN.md`.

---

## M25: GitHub-Ausbau
Wunsch des Admins vom 27.11.2026. Modul `github` bleibt optional. Lesen ist Standard, Schreiben wird pro Repo mit Step-up freigeschaltet, der Client ruft nur Aufrufe aus `GITHUB_CALLS` auf (nie Repos/Secrets/Rechte ändern, Branches nur unter `hz/`). Rechte-Bericht des Tokens, PR-Übersicht mit Mergen, Actions mit Logs/Re-run/Workflow starten, Preview-Deploys pro PR, Releases mit Rollback, Deploy-Status nach GitHub, Update-PRs für Images, Meldung als Issue, Sicherheitsfunde, adaptives Polling statt Webhooks. Arbeitspakete, Token-Empfehlung, Abnahme und Sicherheitstests: `docs/M25-GITHUB-PLAN.md`.

---

## M26: Freunde-Zugang mit einem Klick
Wunsch des Admins vom 27.11.2026. Assistent „Freunde-Zugang einrichten“ richtet das Share-Gateway selbst ein: Weg A (empfohlen) als eigener Tailscale-Knoten mit Funnel nur für das Gateway (keine Ports, keine Domain), Weg B auf einem Server mit öffentlicher IP über den Agent (`share.install`, feste Compose mit Caddy, DNS über M20, Host-Firewall, optional Oracle-Security-List per OCI-Schlüssel). Dazu „Freunde“: ein persönlicher Link pro Freund für mehrere Gameserver, Einladen per Kopieren/QR/Teilen/Discord, Whitelist aus dem Minecraft-Namen. Core und Agent bleiben nie öffentlich. Details: `docs/M26-FREUNDE-ZUGANG-PLAN.md`.

---

## M27: Gameserver Plus
Wunsch des Admins vom 27.11.2026. Forge/NeoForge und Ein-Klick-Profile pro Spiel, Modpacks aus Modrinth (`.mrpack`) und CurseForge (eigener API-Key), mehrere Welten pro Server mit Wechsel und ZIP für Freunde, Live-Konsole für Freunde nur mit Befehls-Allowlist, Auto-Skalierung auf eine größere Azure-VM ohne Spieler online und mit gleicher Relay-Adresse. Details: `docs/M27-M28-PLAN.md`.

**Abnahme:** Der Katalog unter „Neuer Gameserver“ zeigt jedes Spiel als neutrale, generierte Kachel (keine Verlagsbilder) mit Spielerzahl, RAM und „läuft auf“; das Profil „Modded (NeoForge)“ füllt das Formular, „Bestellen“ legt einen startenden Server mit Backup-Plan an. RAM schlagen feste Regeln vor, die KI nur auf Knopfdruck. Ein `.mrpack` oder CurseForge-ZIP wird geprüft (Zip-Slip, Größen, Dateitypen, keine ausführbaren Dateien), Mods kommen nur von `cdn.modrinth.com` und `edge|mediafilez.forgecdn.net` mit Prüfsumme, ein fehlgeschlagener Start rollt das Backup zurück. Welten: anlegen, wechseln (Stopp, Backup, Wechsel, Start), Freunde laden die aktive Welt. Ein Freund mit dem Recht `console` darf `time set day`, `op` wird abgelehnt, 6 Befehle pro Minute, alles im Protokoll. Auto-Skalierung zieht in der Simulation mit 6 Spielern nach leerem Server auf die größere Azure-Maschine und nach 30 Minuten zurück, Relay-Adresse gleich, nie über Budget oder ohne bestätigte Preise. Sicherheitstests: Archivprüfung, Host-Allowlist, Befehls-Allowlist, Step-up, Modul aus = 404. Keine Migration (Einstellungen als JSON in `settings`).

---

## M28: Projekte hosten
Wunsch des Admins vom 27.11.2026. Repo-Link einfügen → die Zentrale erkennt Compose, Dockerfile, Node, Python oder statisch, baut auf dem Zielserver und startet; Subdomain mit HTTPS (Standard nur im Tailnet, öffentlich nur mit Step-up), Push to deploy mit Health-Gate und Rollback, Variablen und verschlüsselte Secrets pro Projekt, Logs und Neustart pro Projekt. Details: `docs/M27-M28-PLAN.md`.

---

## M29: App-Store 2.0 mit Suche
Wunsch des Admins vom 27.11.2026. Rund 80 eingebaute Apps in Kategorien, Suche (deutsch/englisch, tippfehlertolerant) und Filter (Architektur, RAM, installiert), Bundles, optionale Ausnahmen pro Vorlage mit Step-up (nie Docker-Socket oder privileged), optionaler Import von CasaOS-/Umbrel-Katalogen durch dieselbe Prüfung, Backup und Rollback pro App. Details: `docs/M29-APPSTORE-PLAN.md`.

**Abnahme:**
- Mindestens 75 eingebaute Vorlagen mit gepinnten, existierenden Images, ohne Docker-Socket und ohne `privileged` (Agent-Test über alle Vorlagen).
- „passwort“ findet Vaultwarden, „fotos“ findet Immich und PhotoPrism, „jellyfn“ findet Jellyfin; Filter Architektur (auch „meine Server“), RAM, installiert, ohne Ausnahmen; Sortierung beliebt, neu, Name, RAM.
- Pakete aus `store.json` installieren alle Apps mit Standardwerten auf einem Server; ist eine App nicht möglich, wird keine installiert.
- Ausnahmen gibt es nur in eingebauten Vorlagen und nur aus der festen Liste; Installieren und Aktualisieren brauchen Step-up und die ausdrückliche Bestätigung. Socket, `privileged` und Host-Netz ohne Ausnahme werden abgelehnt (Sicherheitstests), Pfade außerhalb `./data/` ebenso.
- Fremde Kataloge sind aus; CasaOS lässt sich mit Step-up einschalten, Umbrel nicht (keine Lizenz). Download nur von der festen URL, ohne Weiterleitung, mit Größenlimits; importierte Apps laufen durch dieselbe Prüfung, bekommen nie Ausnahmen, gesperrte Apps zeigen den Grund.
- Pro App: frühere Versionen mit Zurücksetzen (Step-up, Name), Backups von `data/` sofort oder täglich, Wiederherstellen (Step-up, Name), alte Daten bleiben einmal liegen.
- Kein neuer Menüpunkt; keine Migration (Zustand in `settings`). `pnpm check` grün.

---

## M30: 3D-Drucker Bambu Lab
Wunsch des Admins vom 27.11.2026. Modul `printer` (Standard aus): Anbindung im LAN über den Agent (MQTT/FTPS, Zertifikat festgenagelt) oder über Home Assistant, Kachel mit Status, Fortschritt, Restzeit, Temperaturen, AMS und Kamera (auch Wandmodus), Push bei Fertig/Fehler, Pause/Fortsetzen/Licht, Abbrechen und Drucken mit Step-up, Datei-Upload, Verlauf. Details: `docs/M30-BAMBU-PLAN.md`.

**Abnahme (gebaut):** Gegen eine MQTT-/FTPS-/Kamera-Attrappe (`apps/agent/test/printer-fake.ts`) und den simulierten Agent im Core: Status und Fortschritt erscheinen, Fertig erzeugt eine Meldung mit Push, Pause/Fortsetzen wirken, Abbrechen verlangt Step-up und Namen, eine `.3mf` wird hochgeladen und gestartet, der Wandmodus zeigt Restzeit und Kamerabild. Sicherheitstests: Modul aus = 404, ohne Session 401, Zugangscode nie in Antwort/Log/Audit, nur private IPv4 und feste Ports, falsches Zertifikat = kein Login, kein freier G-Code, Upload nur `.3mf`/`.gcode` ohne Pfad und mit Größengrenze, Löschen nur eigener Dateien. Dazu gebaut: RTSPS-Kamera (X1/P2S/H2) über ffmpeg im Agent mit festgenageltem Zertifikat (Attrappe mit RTSPS-Port und Test-ffmpeg), deutsche HMS-Texte, Freunde-Druckaufträge (Recht `print`, Freigabe mit Step-up, Kontingent pro Woche, nur eigene Aufträge sichtbar) und der E2E-Smoke `e2e/m30-printer.spec.ts`. Offen: Weg über Home Assistant, Freunde-Druck über das öffentliche Share-Gateway (bisher nur im Tailnet), Vorschau und Filament aus der 3mf, Filamentverbrauch und Stromkosten pro Person, Kamerabild für Freunde während ihres Drucks.

---

## M31: Tür und Gegensprechanlage
Wunsch des Admins vom 27.11.2026 (BTicino Classe 100X mit WLAN plus zweite Station ohne WLAN). Modul `door` über Home Assistant (Rückfall: Shelly am Türkontakt): Klingeln als Push mit Bild, Wandkachel und Echo-Ansage, Öffnen nur mit Bestätigung und Step-up, Wandgerät nur mit ausdrücklicher Freigabe, „Tür öffnen?“-Push bei Ankunft (nie automatisch), Verlauf mit Bildern. Details: `docs/M31-TUER-PLAN.md`.

---

## M37: Live-Karte des Homelabs
Wunsch des Admins: eine Live-Karte aller Geräte und Verbindungen, ein Klick auf einen Knoten zeigt die Details. Kein Modul, keine Migration, keine Agent-Aktion. Schema: `packages/shared/src/api/map.ts`. Details: `docs/M37-LIVE-KARTE-PLAN.md`.

- **WP Schema** (`packages/shared`): strikte Knoten und Kanten, nur Name, kurzer Text, Status und App-Link.
- **WP Core ∥** (`apps/core/src/map`): `GET /api/map` aus Servern, Containern/Stacks, Gameservern, Relay-Eingängen, NAS/Backup-Ziel, Integrationen, Home Assistant und Checks.
- **WP Web ∥** (`apps/web`): eigenes SVG-Layout (deterministisch) mit Zoomen/Verschieben, Tastatur, Detail-Panel, Listenansicht und Wandansicht, live über die bestehenden Topics.

**Abnahme:** Gegen simulierte Agents zeigt `/map` Server, Stacks mit Containern und das NAS mit Form und Text; Klick öffnet die Details mit der Tailscale-Verbindung; ein getrennter Agent wird ohne Neuladen „getrennt“; Liste und Wandansicht ohne ernste Axe-Funde. Sicherheitstests: ohne Session 401, keine Schreibmethode, keine IP, URL, Token oder Secret in der Antwort, ausgeschaltete Module ohne Knoten.
## M41: NAS-Integration tiefer
Wunsch des Admins vom 29.11.2026 (UGREEN DH2300 im LAN des Heimservers, SMB und SSH). Teil des Moduls `storage`, keine Migration. Details: `docs/M41-NAS-PLAN.md`.
- **WP Schema** (`packages/shared`): Agent-Aktionen `nas.mount`, `nas.unmount`, `nas.status` (`agent-nas.ts`), API `api/nas.ts`, optionales Ziel `nas` bei `backup.target.*`.
- **WP Agent ∥** (`apps/agent`): CIFS-Mount über den Host nur nach `/opt/homelab/nas/<name>`, Zugangsdatei 0600, Zustand, Aushängen, Vergessen.
- **WP Core ∥** (`apps/core/src/storage`): Freigaben (Passwort verschlüsselt), automatisches Neu-Einbinden mit Meldung, SSH-Status mit eigenem ed25519-Schlüssel, gepinntem Host-Schlüssel und fester Befehlsliste.
- **WP Web ∥** (`apps/web`): Kachel „NAS“ unter Einstellungen → Backup mit Anleitung, Freigaben und SSH-Status; Auswahl des Ziels in „NAS als Backup-Ziel“.

**Abnahme:** Gegen Attrappen (kein echtes SMB/SSH) wird eine Freigabe eingebunden, als Backup-Ziel gewählt, nach Verlust neu eingebunden (Meldung und OK) und ausgehängt; der SSH-Status zeigt Belegung, RAID, SMART und Freigaben. Sicherheitstests: keine öffentlichen oder Loopback-Hosts, keine Sonderzeichen in Freigabe, Benutzer, Domäne und Passwort (keine Injektion in Mount-Optionen oder die Zugangsdatei), Mountpunkt nur unter `/opt/homelab/nas/`, Zugangsdaten nie in Antwort, Log oder Argumenten, Zugangsdatei 0600 ohne Symlinks, nur Befehle aus der SSH-Allowlist (Plattenname geprüft), abweichender Host-Schlüssel wird abgelehnt, Routen nur mit Session, Ändern nur mit Step-up, Modul aus antwortet 404.

---

## M32: Automatische Portfreigabe
Wunsch des Admins vom 27.11.2026. Die Zentrale legt über die FRITZ!Box-Anbindung (M14, TR-064) Portfreigaben für Gameserver selbst an: auf beim Start, zu beim Stopp, Löschen, Umzug und beim Core-Start-Abgleich, Ziel ist die LAN-IP des Hosts, Lease mit Erneuerung. Nur Gameserver-Ports, harte Sperrliste für Zentrale, Core, Agent und Tailscale, erste Freigabe pro Gameserver mit Step-up, Freunde und KI lösen nie etwas aus. Kachel „Offene Ports“ (Netzwerk) mit allen Freigaben der Zentrale (Schließen) und fremden (nur lesen), Hinweis „Selbstständige Portfreigaben“ mit Prüfung. Keine Migration.

**Abnahme:** Mit einer TR-064-Attrappe geht eine Freigabe beim Start auf und beim Stopp, Löschen und Umzug zu, eine liegengebliebene verschwindet nach Neustart, eine fremde bleibt, die Lease wird erneuert. Sicherheitstests: Sperrliste, nur Gameserver-Ports, Step-up bei der ersten Freigabe, Admin-Session, Benutzerlinks öffnen nichts, Zugangsdaten nie in Antwort oder Log. Details: `docs/M32-PORTFREIGABE-PLAN.md`.
## M43: Finanzen (Firefly III, Enable Banking, Ghostfolio, Sparziele)
Wunsch des Admins vom 29.11.2026, Plan und Recherche in `docs/M43-FINANZEN-PLAN.md`. Modul `finance` (Standard aus, Einschalten mit Step-up), Schemas in `packages/shared/src/api/finance.ts`. Keine Migration: Ziele und Zugänge in `settings`, Bilder unter `<HZ_DATA_DIR>/finance/`.

- **WP Schema** (`packages/shared`): Zugänge Firefly/Ghostfolio, Übersicht (Monat, 12 Monate, Kategorien, Konten, Depot, Hinweise), Ziele mit Quelle, Motiv, Frist, Prognose, Bild-Typen per Magic Bytes.
- **WP Vorlagen ∥** (`templates/apps`): `firefly-iii` (Firefly III, Data Importer mit Enable Banking, MariaDB, täglicher Auto-Import) und `ghostfolio` (Ghostfolio, PostgreSQL, Redis).
- **WP Core ∥** (`apps/core/src/finance`): Clients über `integrations/http.ts`, Abfrage alle 15 Min mit Cache, Ziele, Einzahlungen, Bild-Upload, Hinweise nach Regeln, Alarme `finance:sync`, `finance:stale:<konto>`, `finance:goal:<id>`, Demo nur mit `HZ_DEMO=1`.
- **WP Web ∥** (`apps/web`, `packages/ui`): Seite „Finanzen" mit Kennzahlen, Sparzielen als Bild, das sich von unten füllt, 12-Monats-Balken, Kategorien, Konten, Depot, Einrichtung mit Anleitung.

**Abnahme:** Gegen eine Firefly- und Ghostfolio-Attrappe zeigt die Seite Einnahmen, Ausgaben, Sparquote, 12 Monate und Kategorien richtig gerechnet (Cent-genau); ein Ziel „Motorrad" mit Firefly-Sparschwein füllt sich mit dem Stand; ein manuelles Ziel nimmt Einzahlungen; ein eigenes Foto wird hochgeladen und gefüllt dargestellt; ein Konto ohne neue Buchung seit 10 Tagen meldet sich. Sicherheitstests: Modul aus = 404, Zugänge nur mit Step-up, Token nie in Antwort/Log/Fehler, Token verworfen bei Origin-Wechsel, keine Weiterleitungen, link-lokale URLs abgelehnt, Bild nur PNG/JPEG/WebP per Magic Bytes (kein SVG/HTML), Größenlimit, Bild mit `nosniff` und CSP `sandbox`, Ziel-IDs ohne Pfadteile, Vorlagen bestehen die Compose-Prüfung.

---

## M26: Freunde-Zugang mit einem Klick
Wunsch des Admins, Plan in `docs/M26-FREUNDE-ZUGANG-PLAN.md`. Schemas: `packages/shared/src/api/friends.ts`, `packages/shared/src/api/share-setup.ts`, `packages/shared/src/agent-share.ts`. Keine Migration: Freunde und Einrichtung in `settings`, jedes Spiel eines Freundes ist ein normaler Benutzerlink.

- **WP Schema** (`packages/shared`): Freund (Name, Ablauf, PIN, Spiele mit Rechten, Minecraft-Name), Freundes-Übersicht, Einrichtungs-Ansicht mit festen Fehlertexten, Agent-Aktionen `share.install|remove|status`.
- **WP Agent ∥** (`apps/agent`, `deploy/`): feste Compose-Datei (Tailscale-Knoten `hz-share` + Gateway), Funnel nur für `/s/`, nur mit `HZ_AGENT_ALLOW_SHARE`, `install-agent.sh --share`.
- **WP Core ∥** (`apps/core/src/share`): Freunde-Routen mit Step-up, Spiel-Schlüssel `X-Share-Game`, Einrichtung (Auth-Key mit Tag, ACL automatisch oder zum Kopieren, Installation, Prüfung, Aktivierung), Sperre aller Core-Routen für den Gateway-Knoten.
- **WP Share ∥** (`apps/share`): Routen `friend` und `friend/minecraft`, Übersicht mit mehreren Spielen, Minecraft-Name.
- **WP Web ∥** (`apps/web`): Seite „Freunde“ (Einladen mit Kopieren, QR, Teilen), Kachel „Freunde-Zugang“ in den Einstellungen.

**Abnahme:** Ein Freund mit zwei Spielen startet eines davon über seinen Link, ein drittes Spiel gibt 403, Widerruf gibt sofort 410. Die Einrichtung läuft gegen eine Tailscale- und Agent-Attrappe bis „aktiv“ durch; ohne ACL-Recht wartet sie auf den Admin. Sicherheitstests: Gateway nur `/s/*`, Gateway-Knoten erreicht keine Core-Route außer `/api/share-gateway/*`, Spiel-Schlüssel nur aus den eigenen Freigaben, Rate-Limits, Minecraft-Name nur `[A-Za-z0-9_]{3,16}`, Einrichtung nur mit Step-up, Funnel am Host bricht ab, Secrets nie gespeichert oder in Fehlern.

**Abnahme M26b (Freunde dürfen Server erstellen):** Ein Freund mit Kontingent „1 Server, 4 GB, nur Minecraft, nur Heimserver“ fragt einen Paper-Server an, der Admin nimmt an (Step-up), der Server entsteht auf dem Heimserver mit Priorität „niedrig“ und der Freund bekommt genau die eigenen Rechte; ein zweiter Server und ein Valheim-Server werden abgelehnt; Widerruf stoppt den Server sofort. Sicherheitstests: Spiel außerhalb der Liste 400, RAM und Anzahl über dem Kontingent 409, `create` ohne PIN 400, unbekannter Server oder unbekanntes Spiel im Kontingent 400, kein Servername, keine Server-ID und keine Adresse in Antworten an den Freund, fremde Anfragen unsichtbar, Gateway-Schemas streng. Offen: CPU-Kerne, Laufzeit, Speicher, Azure-Budget, Freundes-Portbereich über das Relay (siehe Plan).

**M26c (Freundes-Server von außen erreichbar):** Im Kontingent legt der Admin fest, wie Spieler verbinden: über einen Eingang (M15, Ports aus dessen Bereich, Relay beim Annehmen) oder über eine eigene Adresse, optional mit Portfreigabe am Router (M32). Der Freund sieht die Adresse im Status, seine eigenen Server sind markiert (`own`), das Portal zeigt sein Kontingent. Schema: `packages/shared/src/api/friend-create.ts` (`connect`), `friends.ts` (`own`), `friend-portal.ts` (`quota`).

**Abnahme M26c:** Ein Freund mit Kontingent über den Eingang `edge` (Bereich 25570–25600) bekommt nach dem Annehmen einen Server mit Ports im Bereich, das Relay steht und sein Status zeigt `<Eingangs-IP>:<Port>`; ein voller Bereich ergibt „Kein Platz frei, frag den Admin“; mit Adresse `mc.example.org` steht genau diese Adresse im Status; mit Portfreigabe wird der Gameserver beim Annehmen freigegeben (Audit mit Auslöser `admin`). Sicherheitstests: Tailnet-, Heimnetz- und Dokumentationsadressen 400, unbekannter oder ausgeschalteter Eingang 400, Eingang oder Portfreigabe zusammen mit „sofort“ 400, Portfreigabe ohne Modul FRITZ!Box, ohne Adresse oder auf einem Server ohne Heimnetz/LAN-IP 400, `own` nur auf eigenen Servern, Antworten durchs Gateway streng.

## M33: Cloud-Ausbau
Wunsch des Admins vom 27.11.2026, Plan in `docs/M33-CLOUD-PLAN.md`. Budget über alle Clouds, mehr Einstellungen und weitere Anbieter als Module neben Azure (M22). Keine Migration: alles in `settings`.

- **WP Schema** (`packages/shared`): Anbieter, Regionen, Größen, Zugangsdaten, Preise, Budget mit harter Grenze, Ausschaltzeit, Löschschutz; Module `cloudhetzner`, `clouddigitalocean`, `cloudvultr`, `cloudoracle`.
- **WP Core ∥** (`apps/core/src/cloud`): Treiber-Schnittstelle, Azure ohne Verhaltensänderung, Treiber für Hetzner, DigitalOcean, Vultr und Oracle (HTTP-Signatur), Budget-Durchsetzung und Ausschaltzeit im Takt.
- **WP Web ∥** (`apps/web`): Cloud-Seite mit Budget-Kachel (Prognose, harte Grenze, pro Anbieter), Zugang pro Anbieter, Bestellung bei anderen Anbietern, Löschschutz und Ausschaltzeit pro Server. Kein neuer Menüpunkt.

**Abnahme:** Gegen Attrappen aller Anbieter (kein Netz) läuft pro Anbieter Bestellen mit Minecraft, Agent über Tailscale, Firewall nur mit dem Spielport, Schlafen, Wecken und Löschen ohne Reste; bei 100 % werden laufende Server schlafen gelegt und Bestellungen abgelehnt, Überschreiben geht nur mit Step-up; die Prognose rechnet die Nutzung bis Monatsende hoch; ein geschützter Server lässt sich nicht löschen; die Ausschaltzeit legt den Server schlafen; die M22-Tests bleiben grün. Sicherheitstests: Modul aus = 404, nur Hosts aus der Liste, keine Weiterleitungen, Zugangsdaten nie in Antwort, Audit, Log oder Klartext in der DB, Step-up für Zugang, Budget-Ausnahme und Löschschutz, Port 22 nie offen, Metadaten-Dienst für Container zu, OCI-Signatur und Schlüssel geprüft. AWS und GCP sind offen (siehe Plan).

---

## Definition of Done (für jeden PR)
- Code, Tests und Doku sind aktuell (`docs/` mitpflegen, wenn sich etwas ändert)
- Keine `any`, keine auskommentierten Blöcke, keine TODOs ohne Issue
- UI nur aus `packages/ui` plus Tokens; neue Komponenten zuerst als Vorschlag in `docs/QUESTIONS.md`
- Sicherheitsregeln aus `SECURITY.md` eingehalten

---

## M35: Briefing auf der Startseite
Wunsch des Admins vom 27.11.2026. Ganz oben in der Übersicht steht, was seit dem letzten Besuch passiert ist (Meldungen, Neustarts, Selbstheilung, Updates, Backups, Aufgaben, Deploys, Spieler, Websites, Speedtest-Ausreißer), wie es jetzt steht und was offen ist. Kein Push, Text aus Regeln ohne KI. Details: `docs/M35-BRIEFING-PLAN.md`.

**Abnahme:** Der letzte Besuch wird pro Admin im Core gemerkt; „Gelesen“ klappt das Briefing ein, bis etwas Neues passiert; der Wandmodus zeigt eine kompakte Zeile; ausgeschaltete Module fehlen. Status immer mit Form und Text. Sicherheitstests: ohne Session 401, Wand-Cookie bekommt kein `/api/briefing`, fremde Felder im Body 400, `at` in der Zukunft wird gekappt, keine Werte aus `audit_log.details_json` in Antwort oder Wandzustand.

## M34: Alles per Klick installieren
Wunsch des Admins („alles soll darüber laufen“), Plan in `docs/M34-ALLES-PER-KLICK-PLAN.md`. Schema: `packages/shared/src/api/oneclick.ts`. Keine Migration: Zustand in `settings`.

- **WP Schema** (`packages/shared`): Rezepte (Home Assistant, Pi-hole, AdGuard Home, Uptime Kuma, ntfy), Installationsanfrage, Phasen, feste Hinweise.
- **WP Core** (`apps/core/src/oneclick`): Installation über `AppService.install`, tägliches App-Backup an, Takt bis „läuft und antwortet“, automatische Verbindung (HA-Onboarding + Langzeit-Token, Pi-hole-Passwort, AdGuard-Einrichtung), geführter Schritt für Kuma und ntfy. Routen `/api/apps/oneclick*`.
- **WP Web** (`apps/web`): Kachel „Mit einem Klick“ im App-Store mit Assistent (Server, Erreichbarkeit, HA-Konto), Fortschritt, FRITZ!Box-DNS-Hinweis mit Menüpfad, HACS/BTicino als optionale Anleitung, Backups mit Link zum Wiederherstellen. Kein neuer Menüpunkt.

**Abnahme:** Gegen einen simulierten Agent und Attrappen installiert „Home Assistant mit einem Klick“ die App, legt das HA-Konto an, holt ein Langzeit-Token und verbindet das Modul Home Assistant; Pi-hole und AdGuard Home werden installiert und als DNS-Filter verbunden, der FRITZ!Box-Hinweis nennt den Menüpfad und ändert nichts am Router; Uptime Kuma wird installiert und mit eingefügtem API-Schlüssel verbunden; jede so installierte App hat das tägliche Backup an und lässt sich wiederherstellen. Sicherheitstests: Step-up für Installation, Verbinden und Passwörter lesen; Passwörter und Tokens nie in Antwort, Log oder Audit, erzeugte Passwörter verschlüsselt; nur eingebaute Vorlagen werden verbunden; Verbindungsziel ist nur die Adresse der installierten App auf einer Tailscale-IP (`127.0.0.1` nur mit `HZ_DEMO=1`; M14-Regeln: keine Weiterleitung, nichts Link-lokales); jede Wartephase endet nach einer Frist; ein halb fertiges HA-Onboarding wird über den Login-Flow fortgesetzt; kein Host-Netz (keine Ausnahme nötig, HA läuft im Bridge-Netz).

---

## M39: Komfort (Teil 1)
Wünsche des Admins vom 27.11.2026, ohne die Einladungslinks (kommen nach M26). Keine Migration, keine neue Agent-Aktion, kein neuer Menüpunkt; Einstieg über Übersicht, Serverseite und Befehlspalette. KI überall optional. Schema: `packages/shared/src/api/comfort.ts`. Details: `docs/M39-KOMFORT-PLAN.md`.

- **WP Schema** (`packages/shared`): Probleme, neue Geräte, Aufräumen (Vorschau und Auswahl).
- **WP Core** (`apps/core/src/comfort`): `GET /api/problems`, `GET /api/devices/new`, `POST /api/devices/new/:id/dismiss`, `POST /api/tidy/:serverId/preview`, `POST /api/tidy/:serverId` (Step-up).
- **WP Web** (`apps/web`): „Was ist kaputt?“, Kachel „Neues Gerät“, Seite „Aufräumen“, Update-Assistent über die vorhandenen Routen aus M17, M24 und M25.

**Abnahme:** „Was ist kaputt?“ zeigt gegen simulierte Agents einen ausgefallenen Server, einen ungesunden Container und eine Website mit ablaufendem Zertifikat in fester Reihenfolge mit Erklärung, nächstem Schritt und Link; Einträge mit Meldung öffnen „Warum?“, die KI nur mit Modul `ai` und Vorschau. Ein neues FRITZ!Box-Gerät erscheint als Hinweis, „Anbinden“ öffnet den Dialog aus M11, „Ignorieren“ blendet es dauerhaft aus. Aufräumen zeigt ungenutzte Images, freie Volumes, gestoppte Container und System-Reste mit Größe und entfernt nur die Auswahl. Der Update-Assistent zeigt vor jedem Schritt, was passiert. Sicherheitstests: ohne Session 401, Aufräumen ohne Step-up 403, ein benutzt gewordenes Volume oder Image wird nicht gelöscht, geschützte und Gameserver-Container werden abgelehnt, ausgeschaltete Module liefern keine Einträge oder Geräte, die Geräte-Routen legen keinen Anmeldecode an, `/api/problems` ruft nie die KI, keine Tokens, URLs oder Agent-Texte in den Antworten.

## M36: Lokale KI (optional)
Wunsch des Admins vom 27.11.2026. Baut auf M24 (Modul `ai`). Ein kleines Sprachmodell läuft über Ollama auf einem eigenen Server (z. B. ThinkCentre, nur CPU). Alles bleibt optional: nichts wird ohne Klick installiert. Vorher prüft die Zentrale die Leistung (Kerne, AVX2, freier RAM mit M10-Reserve, freie Platte), empfiehlt eine Modellgröße (1,5B oder 3B, q4) und lehnt zu schwache Server ab. Ollama kommt als App über den M21-Installationsweg (gepinntes Image, Port nur auf der Tailnet-IP, CPU-Limit, Priorität `niedrig`), das Modell kommt nur aus einer festen Liste. Reihenfolge einstellbar: nur lokal, lokal dann Cloud, nur Cloud. Details: `docs/M36-LOKALE-KI-PLAN.md`.

**Abnahme:** Leistungscheck auf einem Sim-Server mit 4 Kernen, AVX2 und 6 GB frei empfiehlt 3B; mit 1 Kern oder ohne AVX2 wird abgelehnt. Installation legt die App `ki-ollama` mit Bind auf die Tailnet-IP an, lädt ein Modell aus der Liste und misst Tokens pro Sekunde. „Lokal dann Cloud“ fragt zuerst Ollama, fällt bei Zeitüberschreitung auf die Cloud zurück; „nur lokal“ schickt nie etwas an die Cloud. „Was geht raus?“ zeigt den gleichen geschwärzten Text mit „bleibt im Heimnetz“. Entfernen braucht Step-up und Namensbestätigung und löscht Container und Modell-Daten. Sicherheitstests: Modul aus = 404, ohne Session 401, Installieren/Entfernen/Reihenfolge nur mit Step-up, Bind nie `0.0.0.0` (auch nicht über den App-Store), nur Tailnet-IP und Port 11434, nur erlaubte Pfade, keine Weiterleitungen, Antwortgröße begrenzt, Modell außerhalb der Liste 400, Schwärzer läuft auch lokal, nur eine lokale Anfrage gleichzeitig.

## M38: Freunde-Portal
Wunsch des Admins vom 27.11.2026 („cool“). Baut auf M26 (Freunde, Gateway), M30 (Druckaufträge) und M24/M27 (Wünsche, Konsole). Eine Seite pro Freund über seinen persönlichen Link: Gameserver mit Status, Rechten und „Starten“, Druckaufträge mit Kontingent, mit ihm geteilte Projekte und seine Einladungen. Keine neuen Rechte, keine Migration. Schema: `packages/shared/src/api/friend-portal.ts`. Details: `docs/M38-M39B-PLAN.md`.

**Abnahme:** Ein Freund mit zwei Freigaben sieht im Portal genau seine Gameserver mit „Du darfst: …“, startet einen gestoppten direkt von der Kachel und öffnet die Spielseite mit Konsole und Wünschen; eine Freigabe mit `print` zeigt Kontingent und eigene Aufträge; ohne Druckrecht fehlt der Abschnitt. Über das Gateway kommt dieselbe Antwort. E2E-Smoke `e2e/m38-portal.spec.ts`. Sicherheitstests: Share-Link-, fremde, kaputte oder widerrufene Tokens bekommen 404/410, `X-Share-Game` oder Query am Portal 400, keine Server-/Spiel-IDs, Adressen oder andere Freunde in der Antwort, Rate-Limit greift, das Gateway lehnt Zusatzfelder und Tailnet-Adressen ab (502).

## M39: Einladungslink für alles (Teil 2)
Wunsch des Admins vom 27.11.2026, nach M26 und M38. Der Admin erstellt auf „Freunde“ (Kachel „Einladungen“) einen Einladungslink für einen Gameserver, einen Druckzugang (M30), ein Projekt (M28, nur lesen) oder die Haustür. Jeder Link hat Ablauf und Rechte, ist sofort widerrufbar und steht im Audit. Einlösen fügt das Recht einem bestehenden Freund hinzu („Einladungslink einlösen“ im Portal) oder legt einen neuen Freund an (Seite `/s/e/<token>`). Der Gast-Türlink ist die ausdrückliche Ausnahme des Eigentümers zu „Freunde können nie öffnen“: Erstellen mit Step-up und nur mit Modul `door` und eingestelltem Öffner, kein Login für den Gast, einmal nutzbar (nach dem ersten Druck 5 Minuten erneut drückbar, dann tot), Ablauf höchstens 24 Stunden, Push bei jedem Öffnen, Verlauf mit Bild (M31-Schnappschuss), über den Funnel nur die Türseite `/s/d/<token>` mit zwei API-Aufrufen. Keine Migration (Settings `share.invites`). Schema: `packages/shared/src/api/invites.ts`. Details: `docs/M38-M39B-PLAN.md`.

**Abnahme:** Eine Spiel-Einladung wird auf `/s/e/<token>` mit Namen angenommen, der neue Freund landet in seinem Portal mit genau den Rechten der Einladung; dieselbe Einladung danach und eine widerrufene sind tot (410). Ein bestehender Freund löst eine Einladung im Portal ein und bekommt das Recht als eigene Freigabe dazu; widerruft der Admin die Einladung, bleibt das frühere Recht. Ein Gast-Türlink öffnet beim ersten Druck über denselben Weg wie M31 (10-s-Abstand, HA-Limit, Audit `door.open` mit `source: guest` und Bild), sendet einen Push und ist nach 5 Minuten oder Ablauf tot. E2E-Smoke in `e2e/m38-portal.spec.ts` und `e2e/m38-door-guest.spec.ts`. Sicherheitstests (`door-guest.security.test.ts`, `invites.security.test.ts`, Gateway `invites.security.test.ts`): gleichzeitige erste Drücke öffnen genau einmal, das Fenster wandert nicht, Ablauf nie über 24 h und das Fenster nie über den Ablauf, Widerruf sofort, auch während des Schnappschusses (dann kein Öffnen), 3 Drücke pro Link und Minute gemeinsam für Tailnet und Gateway, 10 Türaufrufe pro IP und Minute, falsche Tokens sperren die IP, Token nur als Hash mit eigener Domäne gespeichert und zeitkonstant gesucht, kein anderer Weg mit dem Tür-Token (Admin-API 401, Einladungsrouten 404) und kein anderes Token an der Tür, Gateway lässt von der Tür nur `door` und `door/open` durch und lehnt Antworten mit mehr Feldern ab (502), die Türseite fragt nie nach Bildern, Verlauf oder Adressen.

---

## M40: Datei-Sammel-Link (File-Request)
Wunsch des Admins vom 27.11.2026, Plan in `docs/M40-DATEI-SAMMEL-LINK-PLAN.md`. Schemas: `packages/shared/src/api/file-requests.ts`. Keine Migration: Links und Eingänge in `settings`, Dateien unter `HZ_FILE_REQUEST_DIR` (Standard `<HZ_DATA_DIR>/file-requests`).

- **WP Schema** (`packages/shared`): Typ-Katalog (3mf, stl, obj, step, gcode, pdf, png, jpg, zip, txt), Link mit Ablauf, Größe, Typen, Zielordner und Höchstzahl, Eingang mit Scan-Zustand, Gast-Antworten mit festen Fehlercodes, Namens-Bereinigung; Modul `filerequest`.
- **WP Core ∥** (`apps/core/src/filerequest`): Links mit Step-up, Token nur als Hash, Upload als Stream mit Größengrenze, Magic Bytes, Quarantäne mit `O_EXCL|O_NOFOLLOW`, ClamAV über `HZ_CLAMAV_ADDR` (`INSTREAM`), Freigabe mit Step-up, Ablage im Zielordner ohne Überschreiben, Push pro Upload, Audit, Haken für die Druck-Warteschlange.
- **WP Share ∥** (`apps/share`): Seite `/s/u/<token>`, Routen `/s/api/file-request` und `/s/api/file-request/upload` mit Header-Prüfung, Rate-Limits pro IP und Link, Stream zum Core ohne Puffern.
- **WP Web ∥** (`apps/web`): Seite „Sammel-Links“ (`/files`, nur mit Modul): Link erstellen (einmal angezeigt), Liste, Widerruf, Eingänge mit Scan-Zustand, Freigabe, Löschen, erneut scannen.

**Abnahme:** Ein Link für `.3mf/.stl` nimmt über das Gateway eine STL an, eine `.exe` und eine als `.stl` getarnte Datei werden abgelehnt; ohne Scanner wartet die Datei in Quarantäne, bis der Admin sie mit Step-up freigibt, und liegt dann im Zielordner; mit Scanner wird eine saubere Datei sofort abgelegt, ein Fund bleibt gesperrt und meldet sich; Widerruf gibt sofort 410, nach Ablauf oder Höchstzahl ist Schluss. Sicherheitstests: Modul aus = 404, Erstellen und Freigeben nur mit Step-up, Token nie gespeichert, geloggt oder in Antworten, Größe beim Streamen begrenzt, kein Pfad vom Gast (`../`, Symlink im Ziel), feste Fehlercodes, Rate-Limits pro IP und Link, Gateway-Knoten erreicht nur `/api/share-gateway/*`.

**Druckwarteschlange (mit M38/M39 Teil 2 angebunden):** Ist beim Link „Druckwarteschlange“ an und das Modul `printer` eingeschaltet, wird eine freigegebene `.3mf` oder `.gcode` ein wartender Druckauftrag in derselben Warteschlange wie die Aufträge von Freunden (M30): der Admin gibt ihn mit Step-up frei, er startet nie von selbst. Eine `.stl` muss erst im Slicer zu `.3mf` werden und kommt nicht in die Warteschlange. Ohne Modul `printer` ist der Hook aus. Test: `apps/core/test/file-requests-print.security.test.ts`.

---

## M42: Für alle deploybar und anpassbar
Wunsch des Eigentümers vom 27.11.2026: Jeder mit dem GitHub-Repo (auch Freunde) setzt die Zentrale auf, und jede Installation sieht anders aus. Produktname „Nookbase“ (eine Konstante `PRODUCT_NAME` in `packages/shared/src/product.ts`; Repo, Pakete, `HZ_`-Variablen, `hz-`-Klassen und Images bleiben). Oberfläche und README auf Englisch, Deutsch wählbar. KI bleibt optional, keine persönlichen Daten, nie öffentlich. Keine Migration (Settings `appearance`, `appearance.logo`, `appearance.m42`). Schema: `packages/shared/src/api/appearance.ts`. Details: `docs/M42-PLAN.md`.

- **WP Schema** (`packages/shared`): `PRODUCT_NAME`, Sprache (`en`, `de`), Akzent-Presets, Theme, Startseiten-Presets, Instanzname, Logo-Prüfung (nur PNG/WebP, Magic Bytes, Größe), öffentlicher Teil im Auth-State.
- **WP Core** (`apps/core/src/appearance`): `GET/PUT /api/settings/appearance`, Logo `PUT/GET/DELETE /api/settings/appearance/logo`, `HZ_DEFAULT_LANGUAGE`, `HZ_SETUP_WIZARD`, bestehende Installationen (Admin vor M42) bleiben Deutsch und überspringen den Assistenten.
- **WP i18n** (`apps/web`, `packages/ui`): eigene typisierte Wörterbücher (`apps/web/src/i18n`, eine `i18n.ts` pro Seitenordner), Zahlen und Zeiten nach Sprache (Deutsch bleibt `7,8 GB`, `23:04`), Gerätesprache überschreibt die Sprache der Installation.
- **WP Teil 1**: Shell, Navigation, Login/TOTP, Einrichtung, Assistent, Übersicht, Einstellungs-Gerüst mit Modulen, gemeinsame Komponenten und Statustexte auf Englisch. **Teil 2 ∥**: übrige Seitenordner, je Ordner ein Paket.
- **WP Assistent** (`/welcome`): Name, Logo, Akzent und Theme, Sprache, Module, Startseite; überspringbar, wieder aufrufbar unter Einstellungen → Darstellung.
- **WP README**: neu auf Englisch mit Logo, Banner (`design/brand/`), Screenshots, Schnellstart, Modulen, Sicherheits- und Netzmodell.

**Abnahme:** Eine neue Installation startet auf Englisch; nach dem ersten Admin öffnet sich der Assistent, setzt Name, Logo, Akzent, Theme, Sprache, Module und Startseite und kommt nach „Fertig“ oder „Überspringen“ nicht wieder. Umschalten auf Deutsch wirkt sofort, Zahlen stehen dann als `7,8 GB`. Eine Installation mit Admin aus der Zeit vor M42 bleibt nach dem Update Deutsch und ohne Assistent. Eine Gerätesprache überschreibt die Sprache der Installation. Akzent nur über CSS-Variablen aus `design/tokens.css`, Kontrast pro Preset und Theme getestet. E2E-Smoke `e2e/m42-setup.spec.ts`; ältere Specs laufen weiter auf Deutsch (`E2E_LEGACY_UI_ENV`). Sicherheitstests (`appearance.security.test.ts`): ohne Session 401, Name nur aus erlaubten Zeichen (kein `<`, `>`, keine doppelten Anführungszeichen, keine Steuerzeichen), Fehler ohne Echo der Eingabe, nur bekannte Akzente/Themes/Sprachen, Logo nur PNG/WebP nach Magic Bytes, SVG und HTML 415, falscher Typ 400, zu groß 413, Auslieferung mit `nosniff` und CSP `sandbox`, der öffentliche Auth-State zeigt nur Sprache, Akzent und Theme.

---

## M44: Konten und Rechte für Freunde
Wunsch des Admins vom 01.12.2026: Ein Freund über einen Einladungslink sah nur den eingeladenen Server und konnte keinen erstellen (Ursache: Einladungen legten Freunde ohne Erstell-Recht an, und das Recht ging nur von Hand mit PIN). Statt temporärer Links ein dauerhaftes Konto und ein Zugriffssystem. Plan: `docs/M44-ACCOUNTS-PLAN.md`. Schemas: `packages/shared/src/api/accounts.ts`. Keine Migration (Login, Rolle, Sperre am Freund in `share.friends`, Rollen in `share.roles`, Sitzungen in `share.sessions`).

- **WP Schema** (`packages/shared`): Benutzername, Passwort, Rollen mit Spielrechten, Druck und Erstell-Kontingent, Sitzung, Admin-Anfragen, neue Fehlercodes.
- **WP Core** (`apps/core/src/share/accounts.ts`, `accounts-routes.ts`): Login mit Sperre, Sitzungen, Konto aus dem Link, Passwort-Link, Rollen mit Deckel, Erstell-Recht und Druckzugang aus der Rolle, Sperren/Abmelden/Löschen.
- **WP Share** (`apps/share`): `/s/login`, Konto anlegen im Portal, Einladung mit Benutzername und Passwort, Passwort-Link, Abmelden; Gateway-Route ohne Token für den Login.
- **WP Web ∥** (`apps/web`): Seite „Konten & Rechte“ (`/games/accounts`): Nutzer mit Rolle, Druck, Sperren, Abmelden, Passwort-Link, Löschen; Rollen-Editor.

**Abnahme:** Eine Einladung legt ein Konto mit Benutzername und Passwort an; der Freund meldet sich auf jedem Gerät unter `/s/login` an und hat mit der Rolle „Freund“ sofort „Server erstellen“ (der Admin bestätigt). Ein Freund mit Link legt im Portal sein Konto an, danach gilt der Link nicht mehr. Der Admin sieht alle Konten, ändert Rolle und Rechte (sofort wirksam), sperrt, meldet ab, schickt einen Passwort-Link und löscht. Sicherheitstests siehe `docs/SECURITY.md` (M44).

## M45: Eigene Server von Freunden
Wunsch des Admins vom 01.12.2026: Freunde mit Konto verbinden ihre eigenen Server. Entscheidung des Admins: über sein Tailnet, mit eigenem Tag. Plan: `docs/M45-FRIEND-SERVERS-PLAN.md`. Schemas: `packages/shared/src/api/friend-servers.ts`. Keine Migration (Besitz in `share.friendServers`).

- **WP Schema** (`packages/shared`): Rollenrecht `ownServers`, Freundes- und Admin-Routen, neue Fehlercodes.
- **WP Core** (`apps/core/src/share/friend-servers.ts`): Tailnet-Regel, Befehl mit Einmal-Schlüssel (Tag `tag:nookbase-friend`), Besitz, Entfernen, Abschottung von den Automatiken des Admins.
- **WP Share** (`apps/share`): Kachel „Meine Server“ im Portal, Gateway-Routen.
- **WP Web ∥** (`apps/web`): Rollen-Editor „Eigene Server“, Abschnitt „Server von Freunden“ auf „Konten & Rechte“.

**Abnahme:** Der Admin setzt einmal die Tailnet-Regel. Ein Freund mit Rolle „Freund“ fügt im Portal einen Server hinzu, führt den Befehl aus, sieht ihn online mit Werten, seine Gameserver starten zuerst darauf, und er kann ihn entfernen. Andere Freunde sehen ihn nicht; der Admin sieht ihn mit Besitzer. Der Server erreicht im Tailnet nur die Zentrale (443). Sicherheitstests siehe `docs/SECURITY.md` (M45).

