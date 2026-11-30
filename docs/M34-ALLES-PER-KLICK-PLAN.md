# M34: Alles per Klick installieren (Plan)

Wunsch des Admins: „Alles soll darüber laufen.“ Jede Anbindung aus M8 und M14, für die es eine selbst gehostete App gibt, lässt sich aus der Zentrale mit einem Klick installieren und wird danach automatisch verbunden, mit täglichem Backup.

Keine Migration: Zustand pro Installation in `settings` (`oneclick.<app-id>`), erzeugte Passwörter mit AES-256-GCM verschlüsselt. Keine KI.

## Was es gibt

| Rezept | Vorlage | Verbindung | Wie |
|---|---|---|---|
| Home Assistant | `home-assistant` | Modul `homeassistant` (M8) | automatisch: Konto anlegen über die Onboarding-API, dann Langzeit-Token per WebSocket |
| Pi-hole | `pihole` | Modul `dnsfilter` (M14), Variante Pi-hole | automatisch: erzeugtes oder eigenes Admin-Passwort aus der Vorlage |
| AdGuard Home | `adguard-home` | Modul `dnsfilter` (M14), Variante AdGuard | automatisch: Einrichtung über `/control/install/configure` mit Benutzer `admin` und erzeugtem Passwort |
| Uptime Kuma | `uptime-kuma` | Modul `uptimekuma` (M14) | geführt: Kuma hat keine offizielle API zum Anlegen von Konto und API-Schlüssel (nur die interne socket.io-Schnittstelle). Admin legt Konto und Schlüssel in Kuma an und fügt den Schlüssel ein, Adresse setzt die Zentrale |
| ntfy | `ntfy` | Meldungskanal ntfy | geführt: Benutzer anlegen geht nur per Befehl im Container; Anleitung plus fertige Adresse |

Proxmox und FRITZ!Box sind Geräte, keine Apps; WoL, Discord und Telegram brauchen keine App.

## Ablauf
1. Kachel „Mit einem Klick“ im App-Store: Rezept wählen, Server, Erreichbarkeit (Tailnet oder Heimnetz), bei Home Assistant Name, Benutzername und Passwort (eigenes oder erzeugt). Step-up immer.
2. Die Zentrale installiert über `AppService.install` (gleiche Prüfung, `compose.write` + `compose.up`) und schaltet das tägliche App-Backup (M29) an.
3. Ein Takt wartet, bis die App läuft und antwortet, und verbindet sie dann. Jede Wartephase hat eine Frist (Installieren 30 Min, Starten 15 Min, Verbinden 2 Min), danach ein fester Fehler und kein weiterer Versuch. Ziel ist **nur** die Adresse der installierten App (`http://<Tailscale-IP des Servers>:<Web-Port>`, Tailscale-IPv4 aus 100.64.0.0/10, Port 1024–65535; `127.0.0.1` nur mit `HZ_DEMO=1`) über den M14-HTTP-Client (keine Weiterleitungen, nichts Link-lokales, Zeit- und Größenlimit). Erzeugte und eingegebene Passwörter haben mindestens 16 Zeichen.
4. Danach: Modul an, Anbindung gesetzt, Status in der Kachel. Fehler zeigen einen festen Text und „Erneut verbinden“.

## Home Assistant
- Netzwerk: die Vorlage nutzt schon Bridge-Netz mit Port 8123. **Keine Ausnahme für Host-Netz**, die App-Store-Regel bleibt unverändert (siehe `docs/QUESTIONS.md`).
- Onboarding: `POST /api/onboarding/users` → `POST /auth/token` → WebSocket `auth/long_lived_access_token` → Token verschlüsselt in der M8-Anbindung. Danach best effort `core_config`, `analytics` und `integration`, damit HA nicht mehr nach dem Assistenten fragt.
- Ist HA schon eingerichtet, wird nichts überschrieben: Hinweis, das Token in Einstellungen → Home Assistant von Hand einzutragen. Direkt nach einer frischen Installation kann das auch jemand anderer im Tailnet gewesen sein: Meldung (warn) und Hinweis „Wenn du das nicht selbst warst: App mit Daten entfernen und neu installieren“.
- Das HA-Konto gilt ab der Antwort 200 als angelegt (gespeichert). Scheitert danach ein Schritt, holt „Erneut verbinden“ einen neuen Code über `/auth/login_flow` mit den gespeicherten Zugangsdaten. Verbunden ist HA erst, wenn das Modul „verbunden“ meldet.
- HACS und „BTicino Intercom“: nur als geführte, optionale Schritte. Die offizielle HACS-Installation ist ein Skript im Container (`wget -O - https://get.hacs.xyz | bash -`), das wäre ein beliebiger Befehl; die Zentrale zeigt daher nur die Anleitung.

## Pi-hole und AdGuard Home
- Passwort: eigenes oder erzeugt, verschlüsselt gespeichert, nur mit Step-up lesbar.
- Hinweis FRITZ!Box (nie automatisch): Heimnetz → Netzwerk → Netzwerkeinstellungen → Weitere Einstellungen → IPv4-Einstellungen → „Lokaler DNS-Server“ = LAN-IP des Servers. Dafür muss die App im Heimnetz erreichbar sein (Erreichbarkeit „Heimnetz“).
- Ist schon ein anderer DNS-Filter verbunden, wird er nur mit „ersetzen“ überschrieben.

## Arbeitspakete
- **WP Schema** (`packages/shared/src/api/oneclick.ts`): Rezepte, Installationsanfrage, Phasen, Antwort, feste Hinweise.
- **WP Core** (`apps/core/src/oneclick/`): Service mit Takt, Verbinder für HA, Pi-hole, AdGuard, Kuma; Routen unter `/api/apps/oneclick` (Modul `apps`).
- **WP Web** (`apps/web/src/pages/apps/OneClickTile.tsx`): Kachel „Mit einem Klick“ mit Assistent, Fortschritt, Hinweisen, Backups.
- **WP Tests**: Vitest gegen Attrappen (HA, Pi-hole, AdGuard), Sicherheitstests, E2E `e2e/m34-oneclick.spec.ts`.

## Abnahme
Siehe `docs/ROADMAP.md`, Abschnitt M34.
