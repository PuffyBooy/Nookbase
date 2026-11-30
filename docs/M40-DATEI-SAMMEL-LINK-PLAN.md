# M40: Datei-Sammel-Link (File-Request) (Plan)

Stand: 30.11.2026. Wunsch des Admins vom 27.11.2026: „Ein Link, über den mir jemand Dateien schicken kann (z. B. `.3mf`/`.stl` für den 3D-Drucker), ohne dass er sonst irgendwas sieht.“

Baut auf M26 (Share-Gateway `hz-share` mit Tailscale Funnel, `apps/share`) auf. Keine neue Migration: Links und Upload-Liste liegen in der Einstellungen-Tabelle (JSON), die Dateien unter einem Ordner auf der Platte.

## Was der Gast sieht
- `https://hz-share.<tailnet>.ts.net/s/u/<token>`: Titel des Links, erlaubte Dateitypen, Höchstgröße, Ablauf, wie viele Dateien noch gehen, ein Dateifeld und „Hochladen“ mit Fortschritt. Danach nur „Danke, die Datei ist angekommen.“
- Keine Liste, kein Download, keine Dateinamen anderer, keine Ordner, keine Server. Im Tailnet geht derselbe Link unter `/s/u/<token>` auf der Zentrale.

## Sicherheit
- **Öffentlich nur über das Gateway** (eigener Funnel-Knoten, M26). Die Zentrale bleibt nie öffentlich; das Gateway erreicht nur `/api/share-gateway/*`, darunter neu `/api/share-gateway/file-request` (GET Infos) und `…/upload` (POST).
- **Token:** 32 Zufallsbytes (43 Zeichen base64url), gespeichert nur als SHA-256 mit eigener Domäne (`filerequest:`), nur beim Erstellen einmal angezeigt. Widerruf wirkt sofort (410).
- **Grenzen pro Link:** Ablauf (1 Std, 1 Tag, 7 Tage, 30 Tage), Höchstgröße pro Datei (1–1024 MB), höchstens N Uploads (1–100), erlaubte Typen aus einem festen Katalog (3MF, STL, OBJ, STEP, G-Code, PDF, PNG, JPEG, ZIP, Text).
- **Rate-Limits** im Gateway und in der Zentrale: pro IP (IPv6 pro /64) und pro Link, Infos 30/min, Uploads 20/Std pro IP und 30/Std pro Link, höchstens 4 Uploads gleichzeitig (2 pro Link).
- **Streaming:** Die Größe wird beim Durchreichen gezählt, nie die ganze Datei im Speicher. Mehr Bytes als angekündigt oder als erlaubt: Abbruch, Teildatei gelöscht.
- **Typprüfung:** Endung aus dem Katalog **und** Magic Bytes (ZIP-Kopf für 3MF/ZIP, `%PDF-`, PNG, JPEG, `ISO-10303-21;` für STEP, STL binär über die Dreieckszahl oder ASCII `solid`, Textdateien ohne NUL/Steuerzeichen).
- **Dateinamen:** Nie ein Pfad vom Client. Nur der letzte Namensteil, NFC, Steuer- und Bidi-Zeichen entfernt, nur Buchstaben, Ziffern, Leerzeichen und `._()+-`, höchstens 80 Zeichen, reservierte Windows-Namen entschärft. Gespeichert wird unter einer Zufalls-ID.
- **Dateisystem:** Jede Datei wird mit `O_CREAT|O_EXCL|O_NOFOLLOW` (0600) in `<HZ_DATA_DIR>/file-request-quarantine/<link-id>/` geschrieben, also nie im geteilten Zielordner. Ordner werden mit `O_DIRECTORY|O_NOFOLLOW` geprüft, nach dem Schreiben echter Pfad und Inode verglichen. Freigabe legt die Datei ohne Überschreiben (`link` auf demselben Dateisystem, sonst `O_EXCL`-Kopie) in `<ziel>/<ordner>/` ab; bei Namensgleichheit „name (2).stl“.
- **Platz und Grenzen:** Vor und während eines Uploads bleiben auf Ziel und `HZ_DATA_DIR` mindestens 5 % und 2 GB frei. Die Quarantäne fasst höchstens 200 Dateien und 10 GB; nicht freigegebene Dateien werden nach 14 Tagen gelöscht. Pro IP höchstens 2 Uploads gleichzeitig, Gesamtzeit nach Größe (mindestens 1 Mbit/s).
- **Quarantäne bis geprüft:** Mit ClamAV (`HZ_CLAMAV_ADDR`, optionaler Container `deploy/docker-compose.clamav.yml`, Protokoll INSTREAM) wird jede Datei geprüft; sauber: automatisch freigegeben; Fund: bleibt in Quarantäne, WARN-Meldung, Freigabe gesperrt. Ohne Scanner bleibt jede Datei in Quarantäne, bis der Admin sie freigibt (Step-up).
- **Admin:** Link erstellen mit Step-up, Widerrufen sofort ohne Step-up (sichere Richtung). Jede Aktion im Audit-Log (`file_request.*`), Uploads mit Link, Name, Größe, SHA-256 und IP.
- **Modul** `filerequest` („Datei-Sammel-Links“), Standard aus, Einschalten mit Step-up. Weil das Gateway zum Modul Gameserver gehört (M26), braucht der öffentliche Weg beide Module.

## Ziel-Ordner
`HZ_FILE_REQUEST_DIR` (Standard `<HZ_DATA_DIR>/file-requests`). Für das NAS bindet man eine M41-Freigabe ein, z. B. `/opt/homelab/nas/<name>/eingang:/uploads` in der Core-Compose und `HZ_FILE_REQUEST_DIR=/uploads`; ohne NAS z. B. `/opt/homelab/uploads`. Pro Link wählt der Admin einen Unterordner.

## 3D-Druck-Warteschlange
M30 ist noch nicht gemergt. Der Link hat die Option „direkt in die Druck-Warteschlange“; nach der Freigabe ruft die Zentrale einen Haken (`FileRequestService.setPrintHook`) für 3MF/STL/G-Code auf. Ohne M30 ist die Option sichtbar, aber ausgegraut.

## Push
Jeder Upload: Meldung „Neue Datei über ‚<Titel>‘: <Name> (7,8 MB)“ (INFO, sofort aufs Handy). Virenfund: WARN.

## Arbeitspakete
- **Schema** (`packages/shared/src/api/file-requests.ts`): Katalog, Admin- und Gast-Schemas, Namens-Sanitizer.
- **Core** (`apps/core/src/filerequest/`): Speicher, Magic Bytes, ClamAV-Client, Dienst, Admin-Routen, Gast-Routen (Tailnet + Gateway), Modul-Gate.
- **Gateway** (`apps/share/src/upload.ts`): Seite `/s/u/<token>`, Info-Route, Upload-Streaming mit Größenwächter, eigene Limits.
- **Gast-Seite** (`apps/share/ui/upload.html`): eigener Einstieg, nur Design-Tokens und `hz-`-Klassen.
- **Web** (`apps/web/src/pages/files/`): Seite „Sammel-Links“ (nur mit Modul in der Navigation).
- **E2E** `e2e/m40-file-request.spec.ts`.
