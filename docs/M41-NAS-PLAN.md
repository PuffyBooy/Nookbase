# M41: NAS-Integration tiefer (Plan)

Stand: 29.11.2026. Baut auf M13 (NAS und Speicher, Modul `storage`) und M13b (NAS als Backup-Ziel ohne Agent) auf. Zielgerät des Admins: UGREEN DH2300 im selben LAN wie der Heimserver (ThinkCentre), erreichbar per SMB und SSH. Alles bleibt generisch für jedes NAS mit SMB und SSH. Keine neue Migration (Einstellungen-Tabelle, JSON).

## 1. SMB-Freigabe vom Agent einbinden
- Agent-Aktionen `nas.mount`, `nas.unmount`, `nas.status` (`packages/shared/src/agent-nas.ts`), nur auf dem gewählten Server (meist der Heimserver).
- Streng geprüft: Host nur private IPv4 (10/8, 172.16/12, 192.168/16) oder ein `<name>.local`, Freigabename `[A-Za-z0-9_.-]`, Benutzer/Domäne aus festem Zeichensatz, Passwort ohne Zeilenumbruch und Steuerzeichen. Der Mountpunkt wird nie übergeben, sondern aus dem Namen gebildet: `/opt/homelab/nas/<name>`.
- Zugangsdaten: in der Zentrale AES-256-GCM verschlüsselt (Einstellungen), auf dem Server in `/opt/homelab/nas/.credentials/<name>` (Ordner 0700, Datei 0600, root, ohne Symlinks). Nie in Compose, Umgebung, Kommandozeile, Log oder Antwort; `mount` bekommt nur `credentials=<pfad>`.
- `mount -t cifs` über den Host (nsenter) mit festen Optionen (`nosuid,nodev,noexec`, `vers`, `uid/gid`, Datei-/Ordnerrechte, optional `ro`), Argumente als Array, kein Shell.
- Besitzer der Dateien am Server: `uid`/`gid` Standard 1000 (änderbar). Container bekommen nur `/opt/homelab/nas/<name>` als Bind-Mount, nie den Ordner darüber.
- Zustand: fehlt / nicht eingebunden / eingebunden / schreibgeschützt / hängt (statfs/readdir > 5 s), Quelle passt, frei/gesamt. Aushängen mit Step-up, „Vergessen“ löscht die Zugangsdatei.
- Automatisch neu einbinden: Die Zentrale prüft alle 5 Min, meldet eine verlorene Freigabe (`warn`), bindet eine verlorene Freigabe neu ein (ohne Passwort erneut zu senden, nur wenn die Datei fehlt) und meldet `warn`, OK danach.
- Als Ziel wählbar: „NAS als Backup-Ziel“ (M13b) bekommt die Auswahl `/opt/homelab/backup-target` oder eine eingebundene Freigabe; nur der Server dieser Freigabe schreibt dorthin, die anderen weiter nach `/opt/homelab/backup-target`. Umziehen einer Freigabe auf einen anderen Server geht nur, wenn der alte Server online ist (dort wird ausgehängt und die Zugangsdatei gelöscht). Für Container, Gameserver-Daten und Uploads ist der Pfad `/opt/homelab/nas/<name>` als Bind-Mount nutzbar (die Kachel zeigt ihn zum Kopieren); eine eigene Speicherort-Auswahl gibt es dort noch nicht.

## 2. SSH nur für den Status
- Die Zentrale erzeugt einen eigenen ed25519-Schlüssel (privat AES-256-GCM in der DB, nie wieder angezeigt), zeigt den öffentlichen Schlüssel mit `from="IP-DER-ZENTRALE",restrict`-Präfix zum Kopieren in `~zentrale/.ssh/authorized_keys` (Platzhalter durch die LAN-IP der Zentrale ersetzen). Nur `ssh-ed25519`-Host-Schlüssel werden angenommen.
- Host-Schlüssel per TOFU: „Host-Schlüssel abrufen“ zeigt den SHA-256-Fingerabdruck, „Vertrauen“ (Step-up) pinnt ihn. Abweichung: Verbindung abgebrochen, nichts gesendet, Meldung.
- Feste, lesende Befehle aus einer Allowlist: `uname -snrm` (System), `df -P -k`, `cat /proc/mdstat`, `lsblk -J -b -d -o …`, `smartctl -j -H -A -i --nocheck=standby /dev/<platte>` (Plattenname per Muster geprüft, mit `sudo -n` als Rückfall, falls freigegeben), `testparm -s` (Freigaben). Kein freier Befehl. Pro Befehl 10 s und 256 KiB, pro Lauf 60 s, eine Abfrage gleichzeitig.
- Anzeige: Volumes mit Belegung, RAID, Platten mit SMART-Zusammenfassung (oder „keine Rechte“), Freigaben.
- Die Zentrale baut die SSH-Verbindung selbst auf; sie muss das NAS erreichen (Core auf dem Heimserver im selben LAN).

## 3. Anleitung in der Oberfläche
Schritt für Schritt (generisch, UGREEN-Pfade als Beispiel): eigener NAS-Benutzer `zentrale` ohne Admin-Rechte, eigener freigegebener Ordner nur für diesen Benutzer, SMB einschalten, SSH einschalten, Schlüssel eintragen, Host-Schlüssel bestätigen, optional SMART per sudo nur für `smartctl`.

## Routen (Admin-Session, Modul `storage`)
`GET /api/storage/nas`; `PUT /api/storage/nas/mounts/:name` (Step-up), `POST …/:name/mount`, `POST …/:name/unmount` (Step-up), `DELETE …/:name` (Step-up); `PUT /api/storage/nas/ssh` (Step-up), `POST /api/storage/nas/ssh/key` (Step-up), `POST /api/storage/nas/ssh/scan`, `POST /api/storage/nas/ssh/trust` (Step-up), `POST /api/storage/nas/ssh/refresh`, `DELETE /api/storage/nas/ssh` (Step-up).
