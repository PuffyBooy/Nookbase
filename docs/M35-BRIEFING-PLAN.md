# M35: Briefing auf der Startseite

Wunsch des Admins vom 27.11.2026: Beim Öffnen der Übersicht steht ganz oben, was seit dem letzten Besuch (oder über Nacht) passiert ist, wie es jetzt steht und was auf dich wartet. Kein Push, nur auf der Seite. Der Text kommt aus festen Regeln, ohne Sprachmodell.

## Fenster „seit dem letzten Besuch“

- Gespeichert pro Admin-Benutzer im Core (Tabelle `settings`, Schlüssel `briefing.user.<id>`), keine Migration.
- `lastSeenAt`: wird bei jedem `GET /api/briefing` nachgezogen (höchstens einmal pro Minute geschrieben).
- Liegt `lastSeenAt` mehr als 2 Std zurück, beginnt ein neuer Besuch: `visitStart = lastSeenAt` (Ende des letzten Besuchs).
- Fenster ab `max(readAt, visitStart)`; ohne beides die letzten 24 Std; nie mehr als 7 Tage.
- „Gelesen“ (`POST /api/briefing/read { at }`) setzt `readAt` auf den Stand des gezeigten Briefings (nie in die Zukunft). Danach ist das Briefing eingeklappt, bis wieder etwas passiert.

## Quellen (nur vorhandene Daten)

| Bereich | Quelle |
| --- | --- |
| Meldungen neu/behoben | `alerts` (opened_at, resolved_at) |
| Neustarts | `audit_log` nur `action`/`ts`/`target`/`actor` von `container.restart` minus `container.restart_failed` (Admin), automatische aus `wichtig_restarts` (mit `ok`); Fehlschläge eigene Zahl; nie `details_json` |
| Selbstheilung | `selfheal_events` (Modul `selfheal`) |
| Updates eingespielt | `update_runs` (updated, rolled_back, failed, timeout) |
| Backups | `game_backups` (ok), `audit_log` `game.backup_failed` (Modul `games`) |
| Aufgaben | `task_runs` über Index (task_id, started_at), Start höchstens 1 Tag vor dem Fenster (Modul `tasks`) |
| Deploys | `deploys` (Modul `github`) |
| Gameserver | `game_player_sessions`: offene über (game_id, ended_at), beendete über (game_id, started_at), Start höchstens 1 Tag vor dem Fenster |
| Websites | `check_results` mit Fehlern pro Check |
| Speedtest | `speedtest_results`: Fehlschläge und Ausreißer (Download unter 50 % des 30-Tage-Medians, mind. 5 Messungen) |

Offen: nicht bestätigte Meldungen, OS-Updates und neue Agent-/Core-Versionen (UpdateService), Neustart nötig, Whitelist-Anfragen, Websites gerade down.

**Übersprungen, weil es keine Daten gibt:** neue Geräte im Heimnetz (FRITZ!Box liefert nur den aktuellen Stand, keinen Verlauf), offene KI-Vorschläge (M24 ist auf der Basis noch nicht gebaut). Beide stehen in `skipped` der Antwort.

## Arbeitspakete

- **WP Schema** (`packages/shared/src/api/briefing.ts`): `briefingResponseSchema`, `briefingReadRequestSchema`, `wallBriefingSchema`; `wallStateSchema.briefing` optional.
- **WP Core** (`apps/core/src/briefing`): `BriefingService` (Fakten sammeln, Regeltext), Routen `GET /api/briefing`, `POST /api/briefing/read`, kompakte Variante für `/api/wall/state` (fest „seit 22:00“, keine Namen).
- **WP Web** (`apps/web`): Kachel `BriefingTile` ganz oben in der Übersicht (Tile, StatusDot, hz-row), „Gelesen“ klappt ein, „Anzeigen“ klappt auf; Wandmodus zeigt eine Zeile unter dem Statussatz.
- KI-Erweiterungspunkt: `BriefingSummarizer` (Fakten → Text oder null), Standard ohne Aufruf; Feld `aiSummary` bleibt null.

## Abnahme

Siehe `docs/ROADMAP.md`, Abschnitt M35.
