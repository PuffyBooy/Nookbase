# Sicherheit

Die Zentrale hat Root-ähnliche Macht über alle Server. Diese Regeln sind **nicht verhandelbar**. Ein Meilenstein ist nicht fertig, wenn eine davon verletzt ist.

## Erreichbarkeit
- Der Core bindet nur an `127.0.0.1`. Zugriff nur über `tailscale serve` (siehe `NETWORK.md`).
- Kein `tailscale funnel`, keine Portweiterleitung, kein Cloudflare-Tunnel für Core oder Agent.

## Login
- Ein Admin-Konto, angelegt beim ersten Start über einen Setup-Assistenten. Den Setup-Link gibt es nur einmal, er steht im Log des Core-Containers.
- Passwort mit argon2id gehasht (mindestens 12 Zeichen), dazu **TOTP Pflicht**, mit Wiederherstellungscodes (10 Stück, gehasht).
- Session-Cookie: `httpOnly`, `Secure`, `SameSite=Strict`, 30 Tage gleitend, in der DB widerrufbar.
- **Step-up:** Für die Konsole, Server-Neustart und -Herunterfahren, Löschen eines Gameservers und das Ändern von Tokens muss TOTP erneut eingegeben werden. Das gilt dann 15 Min.
- Rate-Limit beim Login: 5 Versuche pro 15 Min pro IP, danach wachsende Wartezeit.
- CSRF: `SameSite=Strict` plus `Origin`-Prüfung bei allen Anfragen, die etwas ändern.

## Secrets
- Gespeichert mit AES-256-GCM (`crypto.ts`), Schlüssel aus `HZ_SECRET_KEY`, pro Wert ein eigener zufälliger Nonce.
- Tokens, die nur verglichen werden (Agent, Share, Gerät, Enrollment), werden gehasht gespeichert (SHA-256 reicht, da zufällig mit ≥ 128 Bit), nicht verschlüsselt.
- Secrets tauchen nie in Logs, API-Antworten, Fehlermeldungen oder im Frontend auf. Die API liefert nur „gesetzt / nicht gesetzt“.

## Agent
- Nur Aktionen aus der Allowlist (`ARCHITECTURE.md`). Alles andere wird abgelehnt und protokolliert.
- Programme werden mit `execFile` und Argument-Arrays aufgerufen, nie mit `shell: true` oder String-Verkettung.
- Dateipfade werden normalisiert und müssen unter `/opt/homelab/` liegen (Schutz gegen `..` und Symlinks: `realpath` prüfen).
- PTY nur bei `HZ_AGENT_ALLOW_TERMINAL=1` **und** einer Step-up-Session im Core.
- Geplante Shell-Befehle (`task.exec`, M20) nur bei `HZ_AGENT_ALLOW_TASKS=1` am Agent; Anlegen, Ändern, manuelles Starten und Anzeigen des Befehls brauchen Step-up. Der Befehl liegt verschlüsselt in der DB und erscheint in keinem Log, keiner Meldung und keiner Antwort ohne Step-up. Das ist Root auf dem Host: wie die Konsole nur dort einschalten, wo es gebraucht wird.
- App-Store (M21): Compose-Dateien laufen durch eine Allowlist-Prüfung (kein privileged, keine Capabilities, keine Geräte, kein Host-Netz/-PID, kein Docker-Socket, Bind-Mounts nur unter `./data/` des App-Ordners); Ports lauschen standardmäßig nur auf der Tailscale-IP.
- Das Agent-Token ist pro Server eindeutig und widerrufbar. Bei Widerruf trennt der Core die Verbindung sofort.
- Einrichtungscode-Tausch (Onboarding): 5 Versuche pro 15 Min pro IP, dazu eine globale Grenze von 30 Fehlversuchen pro 15 Min. Ist sie erreicht, lehnt der Core 15 Min lang jeden Tausch ab, auch mit gültigem Code. Ein Gerät im Tailnet kann das Onboarding damit absichtlich 15 Min blockieren; das nehmen wir bewusst in Kauf (ein Admin, eigenes Tailnet, die Zentrale ist nie öffentlich), weil es Raten über viele IPs hinweg verhindert.

- Server-Anbindung mit einem Befehl (M11b): Der OAuth-Client für Tailscale (nur Scope „Auth Keys: write“ mit einem Tag) liegt verschlüsselt in der DB (AES-256-GCM, eigenes AAD), Setzen und Entfernen mit Step-up, die API liefert nur „gesetzt“. Pro Einrichtungscode erzeugt die Zentrale einen Auth-Key: einmal nutzbar, vorab freigegeben, nicht flüchtig, mit Tag, 15 Min gültig. Er steht nur im einmal angezeigten Befehl, nie in DB, Log oder Audit; Abbrechen widerruft ihn. Bewusst in Kauf genommen: der Key steht kurz in der Prozessliste des neuen Servers und, falls die Shell Befehle mit Leerzeichen davor doch speichert, im Verlauf; nach der Anmeldung ist er verbraucht, sonst nach 15 Min abgelaufen. Fehlertexte von Tailscale werden nie durchgereicht, nur feste deutsche Texte. Den API-Host ändert nur `HZ_TAILSCALE_API_URL` mit `HZ_DEMO=1` und `127.0.0.1`. „Prüfen“ (`POST /api/tailscale/test`) erzeugt einen echten Key und ist darum auf 5 pro Minute begrenzt. Der Befehl ruft `sudo` nur auf, wenn es das gibt; ohne sudo bricht er als Nicht-root mit einer deutschen Meldung ab, bevor etwas installiert wird.

## Gameserver (M12)
- Wake-Listener nur auf Host-Ports, die die `compose.yml` des Spiels veröffentlicht, nie Weiterleitung, Grenzen für Frames (1 KiB), Bytes, Zeit (5 s) und Verbindungen (16); Serverlisten-Pings wecken nicht.
- Mods/Plugins nur von `cdn.modrinth.com` mit sha512 aus der Modrinth-API, feste Größe, O_EXCL, keine Symlinks.
- Discord-Webhook-URL verschlüsselt, nur `discord.com`/`discordapp.com`, nie in Antwort, Log oder Fehlermeldung, Step-up beim Setzen; Nachrichten ohne Tailnet-Adressen, ohne Erwähnungen.
- Welt-Download für Freunde nur mit Recht `world_download`, nur die Weltordner aus `worldPaths` der Vorlage (nie Konfigurationen mit Passwörtern oder Logs), 1 pro Link und Stunde.
- Backup wiederherstellen nur mit Step-up und Namensbestätigung; jeder Archiv-Eintrag wird geprüft.
- Tür (M31, Modul `door`): Öffnen nur mit Bestätigung und Step-up, höchstens einmal pro 10 s. Ein Wandgerät öffnet nur mit ausdrücklicher Freigabe (Step-up), bis 60 s nach dem Klingeln und mit frischem TOTP-Code in der Anfrage (`POST /api/wall/door/open`, die einzige POST-Route mit Wand-Cookie, Versuchs- und Fehlcode-Sperre pro Gerät und über alle Geräte). „Neuer Link“ für ein Wandgerät entzieht die Freigabe. Den Schnappschuss sehen an der Wand nur freigeschaltete Geräte. Nie automatisch, nie über Sprache, Automatik, KI oder Freunde-Links. Kamerabilder nur von der eingestellten `camera.*`-Entität über HA, ohne Weiterleitung, nur JPEG/PNG/WebP per Magic Bytes, nur lokal gespeichert, nur mit Session (`nosniff`, CSP `sandbox`), nie im Share-Gateway.

## Serververwaltung und Auto-Update (M16, M17)
- `system.du` misst nur Größen, mit festen Argumenten (`du -x -a -B1 -d1 -- <pfad>`); der Pfad wird im Schema und nach `realpath` im Agent geprüft, nie unter `/proc`, `/sys`, `/dev`, `/run`. Höchstens eine Anfrage pro 5 s und Server.
- Dienste starten/stoppen nur für Units in `HZ_AGENT_SERVICES` auf dem Server und nie für `SERVICE_DENYLIST` (tailscaled, docker, containerd, ssh/sshd, dbus, systemd-*, Netzwerk, getty). Jede Aktion steht im `audit_log`.
- Die Prozessliste enthält nur Prozessnamen, nie Kommandozeilen oder Umgebungsvariablen.
- Herunterfahren und Neustart: Step-up und eingetippter Servername, im Core und im Agent geprüft.
- Updates ersetzen nur die Container mit `hz.role=core` bzw. den Agent selbst, und nur mit dem Image-Tag, den der Container schon nutzt. Kein Image, kein Tag und keine Registry kommt aus einer Anfrage.
- Der Helfer-Container für das Agent-Update läuft aus dem alten, bekannten Image, mit `hz.role=updater` (wie Core/Agent nie aus der UI steuerbar), ohne Netz, mit `cap_drop: ALL`, `no-new-privileges`, schreibgeschütztem Dateisystem, nur Docker-Socket und Agent-Datenvolume, und entfernt sich selbst.
- `system.upgrade` ruft nur `apt-get update` und `apt-get -y upgrade` mit festen Argumenten auf (kein `dist-upgrade`, keine Entfernungen).
- Ergebnis-Events (`update_result`) zählen nur für einen bekannten, laufenden Lauf desselben Servers und Ziels.
- Neustart-Automatik nach Updates einschalten braucht Step-up.
## Docker komplett (M23)
- Zentrale, Agent und Updater (`hz.role`) und der Agent selbst werden nie entfernt, gestoppt oder per Shell betreten; ihre Images (auch ältere desselben Repos), Volumes und Netzwerke werden nie entfernt. Geprüft im Agent, für Container und Stacks auch im Core.
- Nichts wird erzwungen: kein `force`, kein `prune` (das bleibt bei „Aufräumen“, M16). Benutzt → `busy`.
- Container und Volume entfernen: Step-up und eingetippter Name; Stack `down`: eingetippter Projektname, Volumes bleiben immer.
- Env-Werte verlassen den Agent nie (nur Namen), auch nicht in Logs oder Audit.
- Die Zentrale schickt für Stacks nur den Projektnamen. Ordner und Dateien liest der Agent aus den Container-Labels und prüft sie (absolut, normalisiert, kein führendes `-`, keine Steuerzeichen, nicht `/`, `/proc`, `/sys`, `/dev`, `/run`, jeder Pfadteil ohne Symlink, reguläre Datei). Außerhalb von `/opt/homelab/` läuft `docker compose` auf dem Host per nsenter mit fester Argumentliste und nur, wenn `HZ_AGENT_HOST_EXEC` nicht `none` ist.
- Warum die Labels fremder Stacks vertrauenswürdig genug sind: Wer Container mit beliebigen Compose-Labels anlegen kann, hat Zugriff auf den Docker-Socket und damit ohnehin Root auf dem Host. Die Prüfungen oben verhindern nur, dass ein Label die Zentrale zu etwas anderem als `docker compose` mit genau diesen Dateien bringt; die Ausgabe von `docker compose` wird nie an die Zentrale zurückgegeben.
- Shell im Container nur mit `HZ_AGENT_ALLOW_TERMINAL=1`, Step-up und denselben Limits wie das Host-Terminal; `docker exec` mit fester Argumentliste und der vollen Container-ID aus `inspect`; der Container muss zum gewählten Server gehören.
- Jede Änderung steht im `audit_log` (Namen und IDs, nie Werte).

## Game-Relay (M15)
- Relay nur mit `HZ_AGENT_ALLOW_RELAY=1` am Eingang und Step-up für Eingänge und Relays. DNS-Namen setzt das Relay seit M20 über das Domains-Modul (Anbieter und Token dort, Step-up beim Einschalten); Relay-Einträge kann man in den Domains nicht bearbeiten oder löschen.
- Ziele nur Tailscale-Adressen, Ports ab 1024 im Bereich des Eingangs, keine Überschneidungen; Grenzen für Verbindungen/Sessions (256 je Route) und Leerlauf (TCP 10 Min, UDP 2 Min). Keine Inhalte und keine Client-IPs im Log.
- DNS-Token (Cloudflare/DuckDNS) verschlüsselt, nie in Antwort, Log, Audit oder Fehlertext; Anfragen nur an `api.cloudflare.com` bzw. `www.duckdns.org`, ohne Redirects.
- Das Spiel sieht als Absender den Eingang; IP-Sperren im Spiel greifen nicht pro Spieler.

## Benutzerlinks
- Token mit ≥ 128 Bit Zufall, gespeichert nur als Hash.
- Ein Link erlaubt genau einen Gameserver und genau die gesetzten Rechte. Das wird serverseitig bei **jeder** Aktion geprüft.
- Die Share-Seite gibt keine internen Daten preis (keine Tailscale-IPs, keine anderen Server, keine Container-IDs).
- Jede Aktion landet im `share_audit` und im `audit_log`.

## Anbindungen und Meldungskanäle (M14)
- Ausgehende Anfragen an Proxmox, Pi-hole/AdGuard, FRITZ!Box und Uptime Kuma laufen nur über `apps/core/src/integrations/http.ts`: http/https, keine Zugangsdaten, Query oder Anker in der URL, nie link-lokal (169.254.0.0/16, fe80::/10, auch IPv4-mapped), geprüft bei der Eingabe, vor jeder Anfrage und nach der DNS-Auflösung (verbunden wird nur mit der geprüften Adresse). Weiterleitungen werden nie gefolgt. 8 s Zeitlimit, 4 MB Obergrenze. Selbst signierte Zertifikate nur mit eingefügter CA oder mit einem bestätigten Zertifikat (Trust on first use: die Zentrale liest das Zertifikat ohne etwas zu senden, der Admin vergleicht den SHA-256-Fingerabdruck und bestätigt mit Step-up; danach muss genau dieses Blatt-Zertifikat kommen, der Pin ersetzt nur die Namensprüfung, nie die Kettenprüfung; neue CA oder neue Adresse verwerfen den Pin). Die Prüfung wird nie abgeschaltet.
- Zugangsdaten sind verschlüsselt (AAD pro Anbindung bzw. Kanal-Feld). Ändern von URL, Benutzer, Secret oder CA verlangt Step-up. Wird die URL zum ersten Mal gesetzt oder ändert sich ihr Origin, muss das Secret in derselben Anfrage kommen, sonst wird das gespeicherte verworfen.
- Step-up und Bestätigung für Proxmox Herunterfahren/Stoppen/Neustart und den FRITZ!Box-Neustart. Proxmox-Aktionen nur für Gäste aus der letzten Abfrage. DNS-Blocken nur befristet pausierbar.
- Antworten fremder Systeme werden begrenzt und ohne DTD/Entities geparst; Fehlertexte sind feste Strings, nie der fremde Inhalt.
- Meldungskanäle: Discord nur an die offiziellen Discord-Webhook-Adressen, Telegram nur an `api.telegram.org`, ntfy nach denselben URL-Regeln. Adressen in den Texten werden maskiert, weil die Nachrichten das Tailnet verlassen; keine Erwähnungen (Discord) und kein Markup (Telegram).
- Wake-on-LAN sendet nur das Magic Packet an 255.255.255.255 oder eine private IPv4-Adresse, Port 7 oder 9, höchstens 6 pro Minute (Core pro Server und Agent gesamt).

## Zusatzmodule (M18)
- **Log-Suche:** Der Suchtext ist reiner Text (nie ein regulärer Ausdruck, kein ReDoS), wird nie geloggt (im Protokoll nur die Länge) und ist auf 10 Suchen pro Minute und Session begrenzt.
- **Schwachstellen-Scan:** Trivy läuft nur als per Digest gepinntes Image (`HZ_AGENT_TRIVY_IMAGE` ohne Digest wird ignoriert), mit `--image-src remote`, ohne Docker-Socket und ohne Host-Pfad (nur das Volume `hz-trivy-cache`), read-only, `cap-drop ALL`, `no-new-privileges`, Speicher-, CPU- und PID-Limit. Die Zentrale nennt nie ein Image, nur einen Container; das Image samt Digest bestimmt der Agent.
- **Fail2ban:** Entsperren nur für einen Jail, den `fail2ban-client status` kennt, und genau eine gültige IPv4/IPv6-Adresse, als Argument-Array ohne Shell; jede Entsperrung steht im `audit_log`.
- **Discord-Bot:** Bot-Token AES-256-GCM verschlüsselt, nur schreibbar, nie in Antwort, Log oder Fehlermeldung, nur an `https://discord.com/api/v10` gesendet; Gateway nur `wss://*.discord.gg` ohne Zugangsdaten oder Port. Kein öffentlicher Endpunkt (keine Interactions-URL). Befehle nur aus der eingestellten Guild, nur von Discord-Usern, die der Admin mit Step-up an einen aktiven Benutzerlink gebunden hat; Rechte, Ablauf, Widerruf, RAM-Reserve und `share_audit` (`via: discord`) wie beim Link. Die Bindung ersetzt den PIN des Links. Antworten nur für den Fragenden sichtbar, ohne Erwähnungen, Rate-Limit pro User und Abklingzeit pro Spiel.
- **Sprachsteuerung:** Wer in Home Assistant den zugeordneten `input_boolean` schalten kann (HA-Benutzer, Automationen, Alexa und damit jeder, der mit der Echo spricht), kann das Spiel starten und mit „Stoppen erlauben“ auch stoppen, ohne Benutzerlink. Deshalb: Step-up für einen neuen Schalter, einen neuen Statustext und für „Stoppen erlauben“; nur Domänen `input_boolean`/`input_text`; Abklingzeit 60 s; RAM-Reserve gilt (unbekannter RAM = kein Start); jeder Auslöser im `audit_log` (`voice:ha`).

## Speedtest mit Ookla-CLI (M20)
Die Ookla Speedtest CLI ist ein fremdes, geschlossenes Programm. Sie wird deshalb wie ein Fremdkörper behandelt:
- **Kein Bestandteil eines Images.** Erst wenn der Admin Lizenz und DSGVO-Bedingungen von Ookla ausdrücklich akzeptiert (beide Häkchen, Step-up), sendet der Core `speedtest.install` mit `acceptLicense: true, acceptGdpr: true`; der Agent prüft beides noch einmal. Zeitpunkt der Zustimmung im Settings-Eintrag `speedtest`, Zustimmung und Installation im `audit_log`.
- **Download nur von `https://install.speedtest.net/app/cli/ookla-speedtest-<Version>-linux-<arch>.tgz`** für die eigene CPU (x86_64, aarch64, armhf). Keine URL, kein Host, keine Prüfsumme kommt über die Leitung; Weiterleitungen werden abgelehnt (Meldung „Download umgeleitet, bitte melden“), höchstens 8 MB.
- **SHA-256 je Architektur und Version fest im Code** (`apps/agent/src/actions/ookla.ts`). Stimmt sie nicht, wird nichts entpackt und nichts geschrieben.
- **Eigener Entpacker** im Agent (kein `tar`, keine Shell): nur die reguläre Datei `speedtest`, keine Links, keine Pfade mit Ordnern, Größengrenze. Abgelegt mit `O_EXCL|O_NOFOLLOW` und Umbenennen unter `<HZ_AGENT_DATA>/speedtest-cli/<Version>/speedtest`.
- **Läuft nie als root:** als `nobody` (65534:65534), Programm und Ordner gehören root (0755, für nobody nur lesen und ausführen), eigenes HOME/cwd `speedtest-cli/home` (0700, gehört nobody). `<HZ_AGENT_DATA>` bekommt dafür nur `o+x` (durchqueren, nicht auflisten). `no-new-privileges` des Containers gilt auch für das Kind, Umgebung minimal (PATH, LANG, HOME). Vor jedem Lauf: reguläre Datei, ein Link, Eigentümer der Agent, nicht für Gruppe/andere schreibbar, kein setuid/setgid.
- **Feste Argumente:** `--accept-license --accept-gdpr --format=json`, optional `--server-id=<Zahl>`; `exec.ts` lässt genau diesen Pfad und diese Argumente zu. Zeitlimit 120 s, Ausgabe höchstens 64 KB, Auswertung mit zod, die Ausgabe landet nie in einer Fehlermeldung.
- **Zurückziehen:** löscht die Zustimmung, Ookla misst nicht mehr, und der Server löscht `speedtest-cli/` (`speedtest.uninstall`, folgt keinen Symlinks). Während einer Installation abgelehnt (409).

## Cloud-Server (M22)
- Azure-Zugang (Client-Secret der App-Registrierung) und Tailscale-Auth-Key AES-256-GCM verschlüsselt (AAD pro Feld), nur schreibbar, nie in Antwort, Log oder Fehlermeldung. Ändern verlangt Step-up; wechseln Tenant, App oder Abo ohne neues Secret, wird das gespeicherte verworfen.
- Die App-Registrierung hat nur die Rolle *Contributor* auf einer eigenen Ressourcengruppe, nicht auf dem Abo.
- Anfragen nur an `login.microsoftonline.com`, `management.azure.com` und `prices.azure.com`, ohne Weiterleitungen, mit Zeitlimit und Größengrenze. Jeder Pfadteil kommt aus einer geprüften Liste oder einem Schema. Andere Hosts nur mit `HZ_DEMO=1` und nur `http://127.0.0.1:<port>` (Tests).
- Nichts wird ohne Bestätigung des geschätzten Preises bestellt; Budget-Warnung ab 80 %, ab 100 % keine automatischen Starts mehr. Löschen nur mit Step-up und Namensbestätigung.
- Die VM bekommt kein Passwort und einen SSH-Schlüssel, dessen privater Teil sofort verworfen wird. Die Netzwerk-Sicherheitsgruppe lässt nur die öffentlichen Spielports der Gameserver darauf herein (kein SSH, kein RCON); Verwaltung nur über Tailscale. cloud-init enthält nur geprüfte, gequotete Werte. Der Auth-Key liegt nur kurz in einer 0600-Datei auf tmpfs; nach `tailscale up` (und auch bei einem Fehler) löscht das Skript sie samt den Kopien der Benutzerdaten (`/var/lib/cloud/instance/user-data.txt*`, `cloud-config.txt`, `/var/lib/waagent/ovf-env.xml`, `CustomData`). Übrig bleibt nur cloud-inits `obj.pkl` (nur root lesbar, nötig für Neustarts) und die customData im VM-Modell bei Azure (nicht abrufbar). Deshalb einen eigenen, getaggten Key nur für Cloud-Server nutzen, mit Ablauf.
- Laufende VMs werden nie vergessen: Abrechnung zählt, solange Azure die VM als eingeschaltet meldet (auch bei Fehlern), ein fehlgeschlagenes Deallocate wird wiederholt, eine VM ohne Agent wird nach 8 Min schlafen gelegt, das Modul lässt sich erst ausschalten, wenn alle Cloud-Server schlafen, und ein Cloud-Server lässt sich nur über die Cloud-Seite löschen. Statusänderungen sind Compare-and-set, ein bestätigtes Löschen oder Schlafenlegen wird nie überschrieben.

## GitHub-Ausbau (M25)
- Der Client kennt nur `api.github.com` und die feste Liste `GITHUB_CALLS` (Methode + Pfadmuster, `packages/shared/src/api/github-ext.ts`). Alles andere lehnt er lokal ab, bevor eine Anfrage rausgeht. Nie: Repo löschen, Branch-Schutz, Secrets, Variablen, Webhooks, Mitglieder oder Rechte ändern, Force-Push, fremde Branches löschen. Schreibende Bodies werden zusätzlich geprüft: Branches nur unter `hz/`, kein `force`, „Schließen“ setzt nur `state: closed`.
- Lesen ist Standard. Schreiben gilt pro Repo und wird nur mit Step-up eingeschaltet; ohne Freischaltung verweigert schon der Client jeden schreibenden Aufruf. Mergen, Release erstellen, Release deployen, Preview deployen, Preview-Server wählen, „Push aus dem CI“ einschalten und ein neues Secret dafür verlangen Step-up; Ausschalten geht immer ohne Code. Jeder schreibende Aufruf steht im Audit-Log, nie mit Token.
- Weiterleitungen werden nie automatisch verfolgt. Einzige Ausnahme: der Job-Log-Download. GitHub antwortet dort mit 302 auf eine signierte Adresse; die Zentrale folgt genau einmal, nur über `https` und nur zu `*.actions.githubusercontent.com` oder `*.blob.core.windows.net`, und schickt dabei **kein** Token mit. Logs werden geschwärzt (Tokens, Schlüssel, `password=`-Werte) und auf die letzten 300 Zeilen gekürzt.
- Update-PRs fragen Image-Tags nur bei `auth.docker.io`/`registry-1.docker.io` und `ghcr.io` ab, anonym mit einem Pull-Token der Registry, ohne Weiterleitungen, mit Zeitlimit und Größengrenze. Das GitHub-Token geht nie an eine Registry.
- Texte an GitHub (Commit-Status, Deployment, Issues, PR-Kommentare) sind feste deutsche Sätze mit kurzem Hash und geschwärzter Kurzfassung (ohne IP-Adressen und Hostnamen): nie Logs, nie Token. Bei „Servernamen verbergen“ (Standard an) steht in Issues, Commit-Status (`homelab/ziel-1`) und Deployment-Environment „Ziel 1“ statt des Servernamens. Der optionale PR-Kommentar zu einer Preview sagt nur „Preview läuft auf Ziel N, Link in der Zentrale“, nie Servername, Adresse oder Link.
- „Push aus dem CI“ (Standard aus): `/api/github/notify` braucht keine Session, ist aber nur über das Tailnet oder Loopback erreichbar (Anfragen mit `Tailscale-Funnel-Request` werden abgelehnt), verlangt eine HMAC-SHA256-Signatur über `<Zeit>.<Repo>` mit einem zufälligen Secret (verschlüsselt gespeichert, nur einmal angezeigt), höchstens 300 s Zeitabweichung und keine Wiederholung derselben Signatur. Falsche Signatur = 401, aus = 404. Die Nachricht ist nur ein Hinweis „jetzt abfragen“ (höchstens alle 10 s pro Repo); nichts aus der Anfrage wird übernommen, die Antwort verrät nicht, ob das Repo verfolgt wird.
- Preview-Deploys nur für Branches im Repo selbst, nie für Forks. Compose-Projekt immer `pr-<nr>-<name>`, Ordner genau `<homelab>/previews/<projekt>`, Port aus 20000–20999, gebunden an die Tailnet-Adresse des Servers. Vor dem Start prüft der Agent die aufgelöste Konfiguration (`docker compose config`): jeder veröffentlichte Port muss genau `<Tailnet-IP>:<zugeteilter Port>` sein, `80:80`, `0.0.0.0:…`, zufällige Ports, Bereiche und Host-Netzwerk werden abgelehnt. Der `pr-*`-Projektname darf keinem anderen Stack gehören. Die M10-RAM-Reserve gilt auch für Previews. `deploy.remove` im Agent nimmt nur `pr-*`-Projekte in genau diesem Ordner und nie ein geschütztes Projekt. Previews verschwinden beim Schließen oder Mergen des PRs, spätestens nach 7 Tagen.
- Release-Deploys laufen durch das Health-Gate (3 Min, wie M17): erst wenn die Container gesund sind, gilt der Deploy als erfolgreich, sonst geht es automatisch auf den vorigen LIVE-Stand zurück.
## NAS-Integration (M41)
- SMB-Freigaben bindet nur der Agent über die Aktionen `nas.mount|unmount|status` ein. Host nur private IPv4 oder `<name>.local`, Freigabe, Benutzer und Domäne aus festen Zeichensätzen, Passwort ohne Steuerzeichen. Der Mountpunkt wird nie übergeben, sondern ist immer `/opt/homelab/nas/<name>`; nie auf einen anderen Mount, nie lazy aushängen, nur cifs/smb3 aushängen. `exec.ts` lässt `mount` und `umount` nur in genau dieser Argument-Form zu (`isNasMountCall`, `isNasUmountCall`).
- Das SMB-Passwort liegt in der Zentrale AES-256-GCM-verschlüsselt (AAD pro Freigabe) und am Server nur in `/opt/homelab/nas/.credentials/<name>` (Ordner 0700, Datei 0600, root, O_EXCL/O_NOFOLLOW, Umbenennen). `mount` bekommt nur `credentials=<datei>` und feste Optionen (`nosuid,nodev,noexec`). Es steht in keiner Antwort, keinem Log, keinem Audit-Eintrag, keiner Kommandozeile und keiner Compose-Datei. Ein Wechsel von Server, Host, Freigabe oder Benutzer verlangt das Passwort neu.
- SSH zum NAS nur für den Status: eigener ed25519-Schlüssel (privat verschlüsselt, nie angezeigt, `restrict` in authorized_keys), Host-Schlüssel per TOFU gepinnt (Bestätigen mit Step-up, nur der gerade gesehene). Bei Abweichung bricht der Handshake vor der Anmeldung ab, `crit`-Meldung. Nur `ssh-ed25519`-Host-Schlüssel, authorized_keys-Zeile mit `from=` und `restrict`. Nur feste lesende Befehle (`isAllowedCommand`: `uname -snrm`, `df -P -k`, `cat /proc/mdstat`, `lsblk -J …`, `smartctl -j -H -A -i -n standby /dev/<platte>` optional mit `sudo -n`, `testparm -s`), Plattennamen per Muster, 10 s/256 KiB pro Befehl, harte 60 s pro Lauf (danach wird die Sitzung geschlossen), keine pty. Die sudo-Regel der Anleitung erlaubt nur genau diesen smartctl-Aufruf. Die Zentrale baut die Verbindung selbst auf (NAS im LAN des Cores).
- Ändern, Aushängen, Entfernen, Schlüssel erzeugen und Host-Schlüssel bestätigen verlangen Step-up.

## Automatische Portfreigabe (M32)
- Nur über die FRITZ!Box-Anbindung aus M14 (TR-064 mit Digest, gleiches Zertifikat, gleiche Zugangsdaten). Kein UPnP ohne Anmeldung, kein zweiter Zugang.
- Freigegeben werden nur die öffentlichen Ports von Gameservern (nie RCON, nie `local`), nur auf die eingetragene private LAN-IP des Hosts, nur für Server mit Netzwerk „Zuhause“. Keine Anfrage nennt einen Port. Harte Sperrliste (`PORTFORWARD_DENY`: alles unter 1024, `HZ_PORT`, 8080, 8090, Tailscale 41641 und 3478, TR-064, Vite), geprüft direkt vor jedem `AddPortMapping`.
- Die erste Freigabe eines Gameservers, das Einschalten der Funktion, eine LAN-IP und die Prüfung brauchen Step-up. Ändern sich Ports oder Server, ist die Freigabe ungültig, bis der Admin sie neu bestätigt. Benutzerlinks, Discord, Sprache und KI können nichts freigeben; ein Freund kann höchstens einen schon bestätigten Gameserver starten.
- Gelöscht werden nur Freigaben, die die Zentrale selbst angelegt hat (vor dem Anlegen gespeichert); fremde werden weder überschrieben noch gelöscht. Abgleich beim Core-Start, Lease 1 h mit Erneuerung.
## Finanzen (M43)
- Modul `finance` (Standard aus, Einschalten mit Step-up). Die Zentrale liest Firefly III und Ghostfolio nur lesend; Bank-Logins und PSD2-Freigaben liegen nie in der Zentrale, sondern im Firefly Data Importer (Enable Banking).
- Ausgehende Anfragen über `integrations/http.ts` (Regeln wie M14). Tokens AES-256-GCM in `settings` (AAD `settings.finance.<dienst>.token`), die API sagt nur `tokenSet`. Jede Änderung von URL, Token oder CA braucht Step-up; ein Origin-Wechsel ohne neues Token verwirft das alte.
- Ziel-Fotos: nur PNG, JPEG, WebP (deklarierter Typ und Magic Bytes müssen passen, kein SVG/HTML), höchstens 1 MB, Datei 0600 unter `<HZ_DATA_DIR>/finance/<goalId>` (ID `g_` + 12 Zeichen, kein Pfadteil aus Eingaben), Auslieferung mit `nosniff`, CSP `sandbox; default-src 'none'` und `no-store`. EXIF-Daten (auch GPS) bleiben im Bild; nur der Admin sieht es.
- Ein Konto meldet „Bank-Abgleich prüfen“ nur, wenn es eine IBAN hat (also aus dem Bank-Import kommt) und seit 10 Tagen keine Buchung bekam.
- App-Store: „Werte ändern“ (`PUT /api/apps/:id/params`) braucht Step-up, gilt nur für die installierte Version und ändert keine erzeugten Passwörter. Eingefügte Geheimnisse werden pro Parameter geprüft; ein PEM-Schlüssel (`multiline`) muss PKCS#8 sein und landet nur als Base64-Inhalt in `.env`. Werte, die in Befehlen oder URLs einer Vorlage stehen, haben `charset: base64url`. Dienste ohne eigene Anmeldung (Firefly Data Importer) lauschen nur auf `127.0.0.1` und werden per `tailscale serve` freigegeben. Geheimnisse stehen nie in Cron-Befehlen (sie stünden sonst im Container-Log).

## Cloud-Ausbau (M33)
- Hetzner, DigitalOcean, Vultr und Oracle sind eigene Module (Standard aus, Einschalten mit Step-up); `/api/cloud/<anbieter>` braucht `cloud` und das Anbieter-Modul, sonst 404.
- Token, API-Key und privater OCI-Schlüssel liegen AES-256-GCM in `settings` (AAD pro Anbieter und Feld), die API sagt nur `secretSet` und beim OCI-Schlüssel den Fingerabdruck. Ändern, Identitätswechsel und Entfernen brauchen Step-up; ein neuer Schlüssel muss die vorhandenen Server sehen. Anbieter-Fehler werden auf feste deutsche Texte abgebildet, nie mit dem Antworttext.
- Ausgehend nur zu `CLOUD_PROVIDER_HOSTS` (exakter Host, HTTPS, keine Weiterleitungen, Zeit- und Größenlimit); IDs aus Antworten nur als geprüftes Pfadsegment. Oracle signiert jede Anfrage (rsa-sha256 über Datum, Ziel, Host und bei POST/PUT Länge, Typ und SHA-256 des Bodys); Schlüssel nur RSA ohne Passwort.
- Firewall des Anbieters: nur die öffentlichen Gameserver-Ports, nie 22, ohne öffentliche IP alles zu. Oracle: Default-Security-List geleert, nur die NSG des Servers. Kein Passwort-Login (Vultr-Standardpasswort wird nie gespeichert), SSH-Schlüssel pro Server ohne gespeicherten privaten Teil.
- cloud-init sperrt den Metadaten-Dienst `169.254.169.254` für alle Container (DOCKER-USER), damit kein Gameserver User-Data mit dem Tailscale-Key lesen kann. Nur DNS (UDP/TCP 53) dorthin bleibt offen, weil Oracle dort den VCN-Resolver hat. Container mit Host-Netz (`network_mode: host`) gehen nicht durch DOCKER-USER: das betrifft nur den Agent selbst (vertrauenswürdig, er hat ohnehin sein Token); Gameserver laufen im Bridge-Netz, App-Vorlagen dürfen kein Host-Netz (M21).
- Beim Anbieter wird nur übernommen oder gelöscht, was das Tag/Label der Maschine trägt (`hz-machine` = `hz-m-<id>-0`, bei Oracle als Freeform-Tag), nie etwas nur nach Namen. Fremde Server, Firewalls oder Schlüssel mit gleichem Namen bleiben unberührt, auch wenn die Zentrale ihre IDs verloren hat.
- Budget über alle Clouds: harte Grenze bei 100 % (keine Bestellung, laufende Server schlafen, nie löschen). Bestellen oder Starten über dem Budget, ein höheres Limit oder Ausschalten der Grenze bei aufgebrauchtem Budget braucht Step-up. Löschschutz entfernen braucht Step-up; geschützte Server lassen sich nicht löschen.

## Container-Härtung auf eingeschränkten Hosts
- Core und Share-Gateway laufen als `node`, read-only, mit `cap_drop: ALL`, `no-new-privileges` und nur auf `127.0.0.1`. Auf Hosts, deren dockerd selbst unter AppArmor eingesperrt ist (Docker-Snap, LXC), lässt der Kernel `no-new-privileges` nicht zu. `deploy/install.sh` erkennt das vor dem Start (nur am Fehler „operation not permitted“) und lässt dann ausschließlich `no-new-privileges` weg, und nur nach ausdrücklichem „j“ oder mit `--allow-no-nnp`, nie mit `--yes` allein. Alles andere bleibt. Den Docker-Snap entfernt das Skript nie ohne ausdrückliches „j“.

## Allgemein
- Jede Eingabe wird mit zod geprüft (Body, Query, Params, WebSocket-Nachrichten, Agent-Nachrichten).
- Sicherheits-Header über `@fastify/helmet` mit strenger CSP (keine Inline-Skripte, `connect-src 'self'`).
- Abhängigkeiten: `pnpm audit` in CI, Renovate oder Dependabot aktivieren.
- Im `audit_log` landet jede verändernde Aktion (wer, was, wann, Ziel).
- Tests pflichtweise für Auth, Step-up, Share-Rechteprüfung, Pfadprüfung im Agent und die Agent-Allowlist.
