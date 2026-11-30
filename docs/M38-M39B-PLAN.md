# M38 Freunde-Portal und M39 Teil 2 „Einladungslink für alles“ (Plan)

Stand: 30.11.2026. Baut auf M26 (Freunde, Share-Gateway, Funnel), M30 (Druckaufträge), M28 (Projekte) und M31 (Tür). Keine Migration (alles in `settings`), keine neue Agent-Aktion, kein neuer Menüpunkt.

## M38 Freunde-Portal
Wunsch des Admins: „cool“. Ein Freund öffnet seinen persönlichen Link (M26) und sieht auf **einer Seite** alles, was er hat:
- **Gameserver:** Status (Form und Text), Adresse, „Du darfst: …“, „Starten“ direkt auf der Kachel (nur mit Recht `power` und wenn aus), „Öffnen“ führt wie bisher zur Spielseite mit Konsole, Wünschen, Whitelist, Welt und Druck.
- **Druckaufträge und Kontingent (M30):** eigene Aufträge aller Freigaben mit Recht `print` und des eigenen Druckzugangs (M39 Teil 2), „Diese Woche x von y Aufträgen“.
- **Mit dir geteilt:** gehostete Projekte (M39 Teil 2), nur Name, Status und öffentliche https-Adresse.
- **Deine Einladungen:** eingelöste Einladungen mit Ablauf, dazu „Einladungslink einlösen“.

Schnittstelle: `GET /s/api/friend/portal` bzw. `/api/share-gateway/friend/portal`, Freundes-Token, nie `X-Share-Game`, strenge Antwort (`packages/shared/src/api/friend-portal.ts`). Keine neuen Rechte. Das Portal enthält nie Server, IDs, Adressen im Tailnet, Admin-Daten oder andere Freunde; das Gateway lehnt Antworten mit fremden Feldern oder Tailnet-Adressen ab (502).

## M39 Teil 2: Einladungslink für alles
Der Admin erstellt auf der Seite „Freunde“ (Kachel „Einladungslinks“) einen Link für
- einen **Gameserver** (Rechte wie bei M26),
- **3D-Druck** (eigener Druckzugang des Freundes, Kontingent wie M30, Hochladen nur im Tailnet),
- ein **Projekt** (M28, nur lesen: Name, Status, öffentliche Adresse),
- die **Haustür** (Gast-Türlink, siehe unten).

Jeder Link hat einen Ablauf zum Einlösen (1 h, 1 Tag, 7 Tage, 30 Tage) und eine Dauer für das Recht (1–30 Tage oder ohne Ende). Erstellen braucht Step-up, Widerrufen wirkt sofort und nimmt das gewährte Recht gleich mit weg. Alles steht im `audit_log` (`invite.*`).

**Einlösen** (`/s/e/<token>`): Der Link gilt **einmal**. Eine neue Person gibt ihren Namen ein und wird ein neuer Freund (M26), die Seite zeigt den persönlichen Link einmal und öffnet das Portal. Wer schon Freund ist, fügt den Einladungslink in seinem Portal ein; das Recht kommt zum bestehenden Freund dazu. Annahme (sicherste Variante): ein neuer Freund läuft so lange wie das Recht.

### Gast-Türlink (ausdrückliche Ausnahme des Admins von „Freunde öffnen nie“)
- Nur mit Modul `door` und eingestelltem Türöffner; Erstellen mit Step-up (TOTP), Gültigkeit höchstens 24 h.
- Der Gast braucht kein Login. `/s/d/<token>` zeigt nur „Tür öffnen“ und die Restzeit; nichts über die Wohnung (kein Name, keine Adresse, kein Bild, kein Verlauf).
- **Einmal nutzbar:** Der erste Druck öffnet und startet ein Fenster von 5 Minuten, in dem der Gast noch einmal drücken darf; danach ist der Link tot. Das Fenster startet beim ersten Druck auch dann, wenn Home Assistant das Öffnen ablehnt (sicherste Variante, so entschieden: ein fehlgeschlagener Druck verlängert den Link nicht). Direkt vor dem Drücken wird noch einmal geprüft, ob der Link noch gilt.
- Öffnen über denselben Weg wie M31 (`DoorService.open`, höchstens einmal pro 10 s, HA-Türöffner-Grenze), Quelle `guest` im Verlauf, mit Schnappschuss der Kamera; Push an den Admin bei **jedem** Öffnen.
- Strenges Rate-Limit: 3 Drücke pro Link und Minute (wie das Limit des Öffners), eigenes Budget pro IP im Gateway, unbekannte Tokens zählen als Fehlversuch pro IP.
- Token 256 Bit, nur als SHA-256 mit eigenem Präfix gespeichert, Vergleich zeitkonstant. Mit diesem Token ist keine andere Route erreichbar (eigene Hash-Domäne), mit keinem anderen Token die Tür.
- Durch den Funnel geht nur die Türseite (`/s/d/<token>`, `GET door`, `POST door/open`); Bilder, Verlauf und Einstellungen der Tür bleiben im Tailnet.

## Arbeitspakete
- **WP Schema** (`packages/shared`): `api/friend-portal.ts` (M38), `api/invites.ts` (M39 Teil 2).
- **WP Core** (`apps/core/src/share`): `portal.ts`, `invites.ts`, `invite-routes.ts`, `invite-api.ts`; Tür: `DoorService.guestOpen`.
- **WP Gateway** (`apps/share`): neue Routen `friend/portal`, `friend/invite`, `invite`, `invite/accept`, `door`, `door/open`; Seiten `/s/e/<token>` und `/s/d/<token>` (eigene `door.html`).
- **WP Share-Seite** (`apps/share/ui`): Portal, Einladungsseite, Türseite.
- **WP Web** (`apps/web`): Kachel „Einladungslinks“ auf der Seite „Freunde“.

## Offene Fragen an den Admin
- Soll ein neuer Freund aus einer Einladung länger leben als das Recht (z. B. „ohne Ende“, Rechte laufen einzeln ab)? Umgesetzt: so lange wie das Recht.
- Druck-Uploads über den Funnel sind weiter aus (wie M30); im Portal steht dann ein Hinweis.
