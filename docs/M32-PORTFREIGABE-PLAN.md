# M32: Automatische Portfreigabe (Plan)

Stand: 29.11.2026. Entscheidungen des Admins vom 27.11.2026.

## Ziel
Gameserver auf dem Heimserver sind für Freunde von außen erreichbar, ohne dass der Admin in der FRITZ!Box Portfreigaben von Hand anlegt. Die Zentrale legt die Freigabe beim Start eines Gameservers an und entfernt sie beim Stopp.

## Regeln (nicht verhandelbar)
- **Nur über die FRITZ!Box-Anbindung aus M14** (TR-064 mit Digest, gleiche Adresse, gleiches festgenageltes Zertifikat, gleiche Zugangsdaten). Kein zweiter Zugang, kein UPnP ohne Anmeldung. Dienst `WANIPConnection:1`, bei DSL-Anschlüssen `WANPPPConnection:1` (wird erkannt).
- **Nur Ports von Gameservern.** Was freigegeben wird, kommt ausschließlich aus den öffentlichen Ports eines Gameservers (nie RCON, nie `local`). Kein Request-Feld nennt einen Port.
- **Harte Sperrliste** (`PORTFORWARD_DENY` in `packages/shared/src/api/portforward.ts`): alle Ports unter 1024, Core (`HZ_PORT`, Standard 8080), Share-Gateway 8090, Tailscale 41641/UDP, STUN 3478, FRITZ!Box-TR-064 49000/49443, Vite 5173/4173. Die Prüfung sitzt direkt vor jedem `AddPortMapping`, nicht nur in der Oberfläche.
- **Ziel ist die LAN-IP des Hosts** des Gameservers (privates IPv4, vom Admin pro Server eingetragen, Vorschlag aus der Geräteliste der FRITZ!Box). Nur Server mit Netzwerk `Zuhause` (M12).
- **Erste Freigabe pro Gameserver mit Step-up.** Die Freigabe gilt für genau diesen Server und diese Ports; ändern sich Ports oder zieht der Gameserver um, braucht es eine neue Bestätigung (bis dahin bleibt alles zu). Einschalten der Funktion und Ändern einer LAN-IP ebenfalls mit Step-up.
- **Freunde und KI lösen nie etwas aus:** keine Route unter `/s/*`, keine Discord-/Sprach-/KI-Aktion kann freigeben, Ports öffnen oder Freigaben bestätigen. Startet ein Freund einen schon vom Admin freigegebenen Gameserver, geht dessen bestätigte Freigabe auf (das ist die stehende Entscheidung des Admins). `/api/portforward` kommt nie in `SUGGESTION_ACTIONS` (M24).
- **Auf bei Start, zu bei Stopp**, auch beim Löschen, Umziehen, Ausschalten der Funktion und beim Core-Start (Abgleich: Freigaben der Zentrale, die nicht mehr gewollt sind, werden entfernt). Im Schlafmodus (M12) bleibt die Freigabe offen, damit der erste Login weckt.
- **Lease** 1 h, Erneuerung alle 20 Min. Meldet die Box „nur dauerhafte Leases“ (UPnP 725), wird mit Lease 0 angelegt; der Abgleich räumt trotzdem auf.
- **Fremde Freigaben** (vom Admin oder anderen Geräten angelegt) werden nur angezeigt, nie geändert oder überschrieben. Belegt eine fremde Freigabe einen Port, bleibt der Gameserver zu und es gibt einen Hinweis.
- Die Zentrale merkt sich ihre Freigaben im `settings`-Eintrag `portforward` (vor dem Anlegen), damit nach einem Absturz nichts liegen bleibt. **Keine Migration.**

## Hinweis „Selbstständige Portfreigaben“
In der FRITZ!Box unter Heimnetz → Netzwerk → (Heimserver) → „Selbstständige Portfreigaben für dieses Gerät erlauben“ einschalten, außerdem Internet → Freigaben → „Änderungen der Sicherheitseinstellungen über UPnP gestatten“ bzw. für den TR-064-Benutzer das Recht „FRITZ!Box Einstellungen“. „Prüfen“ (Step-up) legt pro Heimserver eine **ausgeschaltete** Test-Freigabe auf einem Gameserver-Port an und löscht sie sofort; Ergebnis: geht / FRITZ!Box lehnt ab (mit Hinweis) / Port belegt.

## Arbeitspakete
- **WP Schema** (`packages/shared/src/api/portforward.ts`): Sperrliste, LAN-IP-Schema, Ansicht, Anfragen, Prüfung.
- **WP Core** (`apps/core/src/portforward/`, TR-064-Aufrufe in `integrations/fritz-portmap.ts` + `FritzService.portAction`): Abgleich (Soll aus Gameservern, Ist aus `GetGenericPortMappingEntry`), Auslöser `games.onChange`, Minutentakt, Core-Start, Routen unter `/api/portforward` (Modul `fritzbox`), Meldung `warn` bei Fehler.
- **WP Web** (`apps/web`): Kachel „Offene Ports“ auf der Seite Netzwerk: Schalter, Hinweis mit „Prüfen“, LAN-IP pro Heimserver, Gameserver mit „Freigeben“, Liste aller Freigaben (eigene mit „Schließen“, fremde nur lesen).

## Abnahme
Mit einer TR-064-Attrappe (kein Netz): ein freigegebener Gameserver bekommt beim Start eine Freigabe auf die LAN-IP seines Hosts, beim Stopp, Löschen und Umzug verschwindet sie, nach Core-Neustart wird eine liegengebliebene Freigabe entfernt, eine fremde bleibt; die Lease wird erneuert. Sicherheitstests: Sperrliste (Core-, Agent-, Tailscale-Ports nie, Test über alle Einträge), nur Gameserver-Ports, erste Freigabe nur mit Step-up, alle Routen nur mit Admin-Session, Benutzerlinks können nichts öffnen, Zugangsdaten nie in Antwort, Log oder Fehler.
