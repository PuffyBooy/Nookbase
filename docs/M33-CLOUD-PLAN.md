# M33: Cloud-Ausbau (Plan)

Stand: 30.11.2026. Wünsche des Admins vom 27.11.2026.

## Ziel
Die Cloud-Seite aus M22 (Azure) wird zur Cloud-Seite für mehrere Anbieter: ein gemeinsames Budget über alle Clouds mit harter Grenze, mehr Einstellungen pro Server und pro Anbieter und neben Azure die Anbieter Hetzner, DigitalOcean, Vultr und Oracle (OCI) als eigene Module.

## Regeln (nicht verhandelbar)
- **Nichts wird öffentlich.** Jeder Server bekommt den Agent per cloud-init und kommt über Tailscale in die Zentrale (`docs/NETWORK.md`). Die Firewall des Anbieters öffnet nur die öffentlichen Ports der Gameserver, nie 22 und nie Core- oder Agent-Ports. Ohne öffentliche IP bleibt die Firewall ganz zu.
- **Metadaten-Dienst zu.** Bei Hetzner, DigitalOcean, Vultr und Oracle sperrt eine systemd-Unit aus cloud-init `169.254.169.254` für alle Container (`iptables -I DOCKER-USER -d 169.254.169.254/32 -j DROP`), damit kein Gameserver die User-Data mit dem Tailscale-Key lesen kann.
- **Jeder Anbieter ist ein Modul** (`cloudhetzner`, `clouddigitalocean`, `cloudvultr`, `cloudoracle`), Standard aus, Einschalten mit Step-up. Routen `/api/cloud/<anbieter>` brauchen `cloud` **und** das Anbieter-Modul (sonst 404).
- **Zugangsdaten** (Token, API-Key, privater OCI-Schlüssel) liegen AES-256-GCM-verschlüsselt in `settings` (AAD pro Anbieter und Feld), kommen nie in Antwort, Audit, Log oder Fehlermeldung. Ändern und Entfernen nur mit Step-up. Ein neuer Schlüssel muss die bestehenden Server des Anbieters sehen, sonst 409.
- **Feste Host-Liste ohne SSRF** (`CLOUD_PROVIDER_HOSTS`): `api.hetzner.cloud`, `api.digitalocean.com`, `api.vultr.com`, `iaas.<region>.oraclecloud.com`, `identity.<region>.oraclecloud.com`. Exakter Vergleich, nur HTTPS, keine Weiterleitungen, Zeitlimit, Größenlimit, IDs vom Anbieter nur als geprüftes Pfadsegment.
- **Keine Migration.** Alles in `settings`: `cloud.<anbieter>.settings|secret|status`, `cloud.budget`, `cloud.machine.<id>` (Refs beim Anbieter, Löschschutz, Ausschaltzeit, Ausnahme vom Budget).
- **KI optional**: nichts hier braucht die KI, und keine KI-Aktion kann bestellen, starten oder löschen.

## Budget über alle Clouds
- Ein Limit in € pro Monat (`PUT /api/cloud/budget`, früher `budgetEurPerMonth` bei Azure; der alte Wert wird übernommen).
- Warnung (Meldung mit Push) ab 80 %, bei 100 % die **harte Grenze** (Standard an): keine neuen Bestellungen, laufende Server werden schlafen gelegt (deallocate/stop, nie gelöscht), klare Meldung.
- Überschreiben nur mit Bestätigung **und** Step-up: Bestellen oder Starten mit `overBudget` gilt als Ausnahme für diesen Server im laufenden Monat. Das Limit anheben oder die harte Grenze ausschalten, während das Budget aufgebraucht ist, braucht ebenfalls Step-up.
- Ein gelöschter Server zählt mit seinen Kosten bis zum Monatsende weiter (`cloud.spent`), Löschen senkt das Budget nicht.
- Server, die gerade angelegt oder eingerichtet werden, legt die harte Grenze erst schlafen, wenn sie laufen. Ein Server mit Ausnahme in diesem Monat startet auch über einen Gameserver-Start (Link, Discord, Sprache).
- Prognose: Monat bisher plus die Laufzeit-Quote jedes Servers bis Monatsende (`forecastEur`), dazu die Hochrechnung „alles bleibt wie jetzt“ (`projectedEur`) und die Kosten pro Anbieter.
- Hetzner, DigitalOcean und Vultr verrechnen einen gestoppten Server voll weiter (`CLOUD_BILLED_WHILE_OFF`). Das steht bei Bestellung, Server und Anbieter; die Prognose rechnet damit.

## Einstellungen
- Pro Anbieter: Standard-Region (nur EU/UK), erlaubte Größen (leer = alle). Größen über 16 vCPU, 64 GB RAM oder 2 €/Std. werden nie angeboten, ARM-Größen auch nicht (die Vorlagen sind amd64).
- Pro Server: Schlafen nach Leerlauf (wie M22), tägliche Ausschaltzeit mit Wochentagen (60-Min-Fenster, einmal pro Tag), Löschschutz. Löschen braucht immer Step-up und den Namen; ein geschützter Server lässt sich erst löschen, wenn der Schutz (mit Step-up) entfernt ist.
- Zu wenig RAM für das Spiel: 409 mit der empfohlenen Größe.

## Preise
- Hetzner, DigitalOcean und Vultr: Größen und Preise live aus der API (24 h im Cache, bei Fehler 10 Min, dann die eingebaute Tabelle). DigitalOcean und Vultr rechnen in USD, umgerechnet mit `USD_TO_EUR` (Stand der Tabelle).
- Oracle: keine Preis-API in Verwendung, eingebaute Tabelle mit Datum (`CLOUD_PRICE_TABLE_DATE`), Boot-Volume extra, Free-Tier `E2.1.Micro`.
- Hetzner rechnet die IPv4 (0,50 €/Monat) und deckelt beim Monatspreis.
- Alle Preise ohne USt., als Schätzung gekennzeichnet; bestätigt wird der Stundenpreis wie in M22.

## Anbieter
| Anbieter | Zugang | Firewall | Schlafen |
|---|---|---|---|
| Hetzner | Projekt-Token (Lesen und Schreiben) | Cloud-Firewall `hz-<name>` | `shutdown`, nach 2 Min `poweroff` |
| DigitalOcean | Personal Access Token | Cloud-Firewall `hz-<name>` | `shutdown`, nach 2 Min `power_off` |
| Vultr | API-Key (mit IP-Freigabe beim Anbieter empfohlen) | Firewall-Gruppe | `halt` |
| Oracle | Tenancy, Benutzer, Compartment, RSA-Schlüssel (HTTP-Signatur) | eigenes VCN, Default-Security-List geleert, NSG | `SOFTSTOP` (ACPI, Oracle wartet selbst) |

Jede Ressource beim Anbieter trägt bei der Anlage das Tag der Maschine (`hz-machine` = `hz-m-<id>-0`: Hetzner-Label, DigitalOcean-/Vultr-Tag, Oracle-Freeform-Tag; SSH-Schlüssel und Vultr-Firewall-Gruppen ohne Tags heißen danach). Übernommen oder gelöscht wird nur, was dieses Tag trägt, nie etwas nur nach Namen. Hat die Zentrale beim Löschen IDs verloren, sucht Oracle die Reste einmal über das Tag; antwortet Oracle 40-mal hintereinander mit 409, wird der Server „Fehler: Löschen beim Anbieter hängt fest“ (crit-Meldung) und lässt sich nach einer Prüfung in der Konsole erneut löschen.

Oracle bekommt pro Server ein eigenes VCN mit Internet-Gateway, Routing, Subnetz und NSG; beim Löschen wird alles in umgekehrter Reihenfolge entfernt. Oracle vergibt die öffentliche IP immer (`assignPublicIp: true`), damit die VM ohne NAT-Gateway nach außen kommt; ohne „öffentliche IP“ bleibt die NSG zu und die IP wird nicht angezeigt. Den SSH-Schlüssel erzeugt die Zentrale pro Server und vergisst den privaten Teil sofort (Pflichtfeld bei manchen Anbietern, nie benutzt, Port 22 nie offen).

## Arbeitspakete
- **WP Schema** (`packages/shared/src/api/cloud-providers.ts`, `cloud-base.ts`, `cloud.ts`): Anbieter, Regionen, Größen, Token-Formen, Einstellungen, Preise, Budget, Ausschaltzeit, Bestellung als `discriminatedUnion`.
- **WP Core** (`apps/core/src/cloud/`): `CloudDriver`-Schnittstelle, Azure als `AzureDriver` ohne Verhaltensänderung, `providers/*` mit gemeinsamer Basis (`ProviderHttp`, Katalog-Cache, Soft-Stop), Budget- und Metadaten-Speicher, Takt generisch über alle Treiber, harte Grenze und Ausschaltzeit in `enforce()`.
- **WP Web** (`apps/web/src/pages/cloud/`): Budget-Kachel mit Prognose, harter Grenze und Kosten pro Anbieter; Zugang pro Anbieter; Bestellung bei anderen Anbietern; Löschschutz und Ausschaltzeit pro Server. Kein neuer Menüpunkt.

## Offen
- **AWS und GCP** sind weggelassen: AWS braucht SigV4 und viele Dienste (EC2, VPC, IAM, Pricing-API nur in us-east-1), GCP OAuth mit Service-Account-JWT. Beides ist machbar, sprengt aber den Rahmen; als eigener Meilenstein denkbar.
- Schlafen spart bei Hetzner, DigitalOcean und Vultr nichts. „Winterschlaf“ (Snapshot, löschen, später neu anlegen) ist nicht gebaut.
- DigitalOcean und Vultr haben immer eine öffentliche IPv4; „ohne öffentliche IP“ hält dort nur die Firewall zu. Hetzner behält ohne IPv4 die IPv6 für ausgehende Verbindungen.
- Größe ändern und automatisches Einschalten zu einer Uhrzeit fehlen noch.
- Das Gameserver-Formular bestellt weiterhin nur bei Azure („Neuer Azure-Server“); bei anderen Anbietern geht es über die Cloud-Seite und danach das Ziel „vorhandener Server“.
