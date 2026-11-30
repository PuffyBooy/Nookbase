# M39: Komfort (Teil 1)

Wünsche des Admins vom 27.11.2026. Teil 1 umfasst alles außer den Einladungslinks (die kommen nach M26). Grundsatz: nur vorhandene Daten, Routen und Agent-Aktionen; **keine Migration, keine neue Agent-Aktion, kein neuer Menüpunkt**. Die KI ist überall optional, alles funktioniert ohne sie.

Schema: `packages/shared/src/api/comfort.ts`. Core: `apps/core/src/comfort/`. Web: `apps/web/src/pages/comfort/`.

## 1. „Was ist kaputt?“

- Knopf in der Übersicht (ganzer Hub) und auf der Serverseite (nur dieser Server), außerdem in der Befehlspalette. Seite `/problems` (optional `?server=<id>`).
- `GET /api/problems?serverId=` sammelt aus vorhandenen Quellen:
  - offene und bestätigte Meldungen WARN/CRIT (`alerts`; deckt fehlgeschlagene Aufgaben, Backup-Ziel, Updates, Gameserver usw. ab),
  - Server offline, Platte und RAM aus dem Serverstatus (`reasons`),
  - Container ungesund, im Neustart-Kreis oder mit Exit-Code ≠ 0,
  - Websites down, SSL in weniger als 14 Tagen, Domain in weniger als 30 Tagen,
  - fehlgeschlagene Gameserver-Backups der letzten 7 Tage ohne späteren Erfolg (`audit_log` nur `action`/`ts`/`target`, nie `details_json`; Modul `games`).
- Doppelte Einträge werden über den Meldungsschlüssel zusammengelegt (`server:<id>:offline`, `container:<server>:<name>`, `check:<id>:down` …). Ist eine Meldung offen, hängt ihre ID am Eintrag.
- Rangfolge fest: CRIT vor WARN, dann Art (Server offline > Website down > Container > Backup > Platte > RAM > Zertifikat > Rest), dann ältester zuerst. Höchstens 100 Einträge.
- Jeder Eintrag hat eine Erklärung aus festen Regeln („Warum“), einen nächsten Schritt und einen Link auf die vorhandene Seite (Server, Logs, Website, Aufräumen, Gameserver, Meldungen). Exit-Codes nutzen dieselben Texte wie „Warum?“ aus M24.
- KI: nur für Einträge mit Meldung, über den vorhandenen Dialog „Warum?“ (Stufe 1 ohne Schlüssel, Stufe 2 nur mit Modul `ai`, Pflicht-Vorschau „Was geht raus?“). Die Route `/api/problems` ruft nie die KI. Kein Push.

## 2. „Neues Gerät erkannt → anbinden?“

- `GET /api/devices/new`, `POST /api/devices/new/:id/dismiss`. Kachel in der Übersicht (nur ganzer Hub) mit „Anbinden“ und „Ignorieren“.
- Quellen, nur wenn das Modul an ist: FRITZ!Box-Geräteliste (M14, die vorhandene Abfrage der Integration) und Home-Assistant-Entitäten, die die Zentrale steuern könnte (M8).
- **Tailscale-Geräte:** Die Zentrale kennt keine Geräteliste des Tailnets (der OAuth-Client darf nur Auth-Keys anlegen, der Agent meldet nur die eigene IP). Die Quelle steht deshalb in `skipped`. Kein aktives Scannen.
- Erster Lauf je Quelle merkt sich alle aktuellen Geräte als bekannt (keine Flut an Hinweisen). Danach ist neu, was weder bekannt noch ignoriert ist. Gespeichert in `settings` unter `comfort.devices` nur als Hash-ID (keine MAC im Speicher). Geräte, die schon ein Server sind (Name gleich oder MAC aus Wake-on-LAN), zählen nicht.
- „Anbinden“ (nur FRITZ!Box-Geräte) öffnet den vorhandenen Dialog aus M11/M11b (Code + Einzeiler). Es wird nie automatisch angebunden; die Route legt keinen Code an. Home-Assistant-Geräte verweisen auf die HA-Einstellungen.

## 3. Aufräumen

- Seite `/cleanup` mit Serverauswahl, Knopf auf der Serverseite und in der Palette. „Was ist kaputt?“ verlinkt bei voller Platte dorthin.
- `POST /api/tidy/:serverId/preview` liest über vorhandene Agent-Aktionen: `docker.images`, `docker.volumes`, `system.cleanupPreview`; dazu gestoppte Container aus dem Core.
  - Images ohne Container (auch keine gestoppten), nicht geschützt,
  - Volumes ohne Container, nicht geschützt,
  - gestoppte Container (Exit 0, erstellt), nicht geschützt, kein Gameserver,
  - System: APT-Cache, alte Kernel, Journal (alte Logs), Build-Cache.
  - Backups und Stack-Versionen werden schon automatisch begrenzt (7 Backups je Gameserver, 20 Versionen je Stack); die Seite zeigt das nur an.
- `POST /api/tidy/:serverId` mit **Step-up** und ausdrücklicher Auswahl. Vor dem Löschen holt der Core die Listen frisch vom Agent: ein Volume oder Image, das inzwischen benutzt wird, wird nicht angefasst (`in_use`). Ausgeführt nur mit `image.remove`, `volume.remove`, `container.remove` (ohne Volumes) und `system.cleanup`. Audit pro Eintrag.

## 4. Update-Assistent

- Seite `/update-assistant`, Knopf auf der Serverseite und in der Palette. Rein im Web über vorhandene Routen:
  - **Stack (M24):** Stack wählen → neue Tags ansehen und Vorschau (`/images/preview`) → Stand sichern (`POST /revisions`) → ausrollen (`POST /images`, Job mit Health-Gate bis 3 Min und automatischem Rollback) → Ergebnis; Rollback auf eine Version über `/revisions/:id/switch`.
  - **Agent/System (M17):** prüfen (`update-check`) → einspielen (`update`, Health-Check mit Rollback) → Ergebnis aus `/api/updates`.
  - **Release (M25, Modul `github`):** Repo und Ziel wählen → CI-Läufe ansehen (bauen/testen) → Release ausrollen (`release-deploy`, Step-up, Health-Gate mit Rückfall auf LIVE) → Ergebnis; Rollback = älteres Release ausrollen.
- Jeder Schritt zeigt „Was passiert:“ vor dem Knopf. Kein Schritt startet von selbst.

## Sicherheit

- Alle Routen nur mit Admin-Session (globaler Guard). Aufräumen mit Step-up.
- Keine Löschung eines benutzten Volumes oder Images (frische Prüfung direkt vor dem Aufruf, Agent lehnt zusätzlich ab).
- Kein automatisches Anbinden, kein KI-Aufruf ohne Modul und Vorschau.
- Antworten streng nach Schema: keine Tokens, keine URLs, keine Agent-Texte.

## Arbeitspakete

- **WP Schema** (`packages/shared`): `api/comfort.ts`.
- **WP Core** (`apps/core/src/comfort`): `problems.ts` (rein, ohne I/O), `devices.ts`, `tidy.ts`, `routes.ts`, Verdrahtung in `app.ts`.
- **WP Web** (`apps/web`): Seiten `ProblemsPage`, `CleanupPage`, `UpdateAssistantPage`, Kachel `NewDevicesTile`, Knöpfe in Übersicht und Serverseite, drei Palette-Einträge.
- **Tests:** Vitest (Regeln, Routen, `*.security.test.ts`), E2E `e2e/m39-komfort.spec.ts`.
