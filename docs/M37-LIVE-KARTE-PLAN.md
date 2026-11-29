# M37: Live-Karte des Homelabs

Wunsch des Admins: eine Live-Karte aller Geräte und Verbindungen; ein Klick auf einen Knoten zeigt die Details. Kein neues Modul (immer an), keine Migration, keine neue Agent-Aktion.

## Was die Karte zeigt

Nur Daten, die die Zentrale schon hat:

| Knoten | Quelle | Gruppe |
| --- | --- | --- |
| Zentrale | Core | oben Mitte |
| Server (Heim, Cloud/VPS, NAS) | `servers.list()`, `network`, `storage` (UGREEN oder RAID → NAS) | eigene Spalte |
| Stacks (Compose-Projekte) und Container | `containers.list()` | unter ihrem Server, Container eingerückt unter dem Stack |
| Gameserver | `games.list()` (Modul `games`) | unter ihrem Server; ihr Container wird nicht doppelt gezeigt |
| Relay-Eingang | `relay.ingresses()` (nur eingeschaltete) | unter dem Eingangs-Server |
| NAS-Backup-Ziel | `backupTarget.view()` (Modul `storage`) | oberes Band |
| Integrationen (FRITZ!Box, Proxmox, DNS-Filter/Pi-hole, Uptime Kuma) | `integrations.all()`, nur eingeschaltete Module | oberes Band |
| Home Assistant | `ha.state().status` (Modul `homeassistant`) | oberes Band |
| Websites und Ports | `checks.list()` | oberes Band |

Verbindungen: Agent → Zentrale (Tailscale, gestrichelt und „getrennt“ ohne Verbindung), Relay-Eingang → Gameserver, Server → Backup-Ziel und Zentrale → Backup-Ziel (Datenbank), Zentrale → Integration/HA/Check. Container → Netzwerk/Volume ist **nicht** drin: das Inventar kennt Netzwerke und Mounts nicht, nur `container.inspect` (M23) auf Abruf. Die Details eines Containers verlinken auf die Container-Seite, dort stehen Mounts und Netzwerke.

## Arbeitspakete

- **WP Schema** (`packages/shared/src/api/map.ts`): `mapNodeSchema`, `mapEdgeSchema`, `mapResponseSchema`, alle `strictObject`. Knoten haben nur `id`, `kind`, `label`, `sub`, `status`, `statusText`, `parent`, `href`.
- **WP Core** (`apps/core/src/map/`): reine Funktion `buildMap()` (deterministisch, sortiert nach Namen), Route `GET /api/map` (Admin-Session, nur lesen). Adressen werden auch aus Status-Texten entfernt.
- **WP Web** (`apps/web/src/lib/map.ts`, `pages/map/`): eigenes SVG-Layout ohne Graph-Bibliothek (drei Bänder: Dienste, Zentrale, Server-Spalten), Zoomen und Verschieben mit Maus, Touch und Tastatur, „Einpassen“, Detail-Panel, Listenansicht, Wandansicht `/map?wand=1`. Live über die bestehenden Topics `servers`, `containers`, `games`, `checks`: jede Änderung holt die Karte neu (höchstens alle 2 s), sonst alle 30 s. Navigation „Karte“ (Taste `m`).

## Abnahme

- `/map` zeigt Zentrale, Server, Stacks mit Containern, Gameserver, Relay-Eingang, NAS, Backup-Ziel, Integrationen, Home Assistant und Websites, jeweils mit Form **und** Text (UP/WARN/DOWN/OFF/BOOT).
- Klick oder Eingabe auf einen Knoten öffnet die Details (Zustand, Verbindungen, was darauf läuft, Link zur Seite).
- Trennt ein Agent, wird seine Verbindung ohne Neuladen „getrennt“ und gestrichelt.
- Gleiche Daten ergeben das gleiche Layout; keine Überlappungen.
- Tastatur: Tab von Knoten zu Knoten, Pfeile verschieben, Plus/Minus zoomen, 0 passt ein. Listenansicht für Screenreader. Axe ohne ernste Funde (dunkel, Liste, Wand).
- Sicherheitstests: ohne Session 401, keine Schreibmethode, Antwort strikt nach Schema, keine Tailscale-/öffentliche IP, keine URL, kein Token oder Secret (auch nicht aus Integrationen), ausgeschaltete Module ohne Knoten.
- E2E: `e2e/m37-map.spec.ts`.
