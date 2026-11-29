# M43 Finanzen: Plan

Wunsch des Admins vom 29.11.2026: Einnahmen und Ausgaben automatisch aus den eigenen Banken (z. B. Erste/George, Bank Austria, DADAT, Trade Republic), schöne Sparziele mit Bild, das sich füllt (z. B. ein Motorrad), Monatsauswertungen, KI nur optional. Gratis, per Klick aus dem App-Store, nur über Tailscale.

## Recherche (Stand 29.11.2026)

| Baustein | Ergebnis |
| --- | --- |
| Buchhaltung | **Firefly III** (AGPL, selbst gehostet, REST-API, Sparschweine, Kategorien, Regeln). Actual Budget wäre die Alternative, hat aber eine schwächere API für automatische Abfragen. Maybe Finance ist eingestellt. |
| Bankabgleich (PSD2) | **Enable Banking** über den Firefly **Data Importer**: gratis „restricted mode" für die eigenen Konten (Konten im Enable-Banking-Portal verknüpfen, App-ID + privater Schlüssel, Redirect braucht HTTPS, also `tailscale serve`). GoCardless Bank Account Data nimmt keine neuen Konten mehr an. |
| Österreich | Bei Enable Banking gelistet: Erste Bank/Sparkassen (George-Benutzer, s Identity), UniCredit Bank Austria (MobileBanking-App), Raiffeisen, BAWAG. DADAT: nicht bestätigt, Rückfall CSV-Import. |
| Trade Republic | Verrechnungskonto hat eine PSD2-Schnittstelle (TPP API). Depot nur inoffiziell (`pytr`) oder per CSV. Das Depot kommt deshalb in **Ghostfolio**, als Import der Abrechnungen. `pytr` bauen wir nicht ein: inoffiziell, braucht Telefonnummer + PIN, kann jederzeit brechen. |
| Depot | **Ghostfolio** (AGPL, selbst gehostet, Kurse über Yahoo Finance), Zugriff über das Security-Token. |

## Entscheidung

1. **App-Store-Vorlagen** `firefly-iii` (Firefly III + Data Importer + MariaDB + täglicher Auto-Import) und `ghostfolio` (Ghostfolio + PostgreSQL + Redis). Ports nur auf der Tailnet-IP, Freigabe per `tailscale serve`.
2. **Modul `finance`** in der Zentrale (Standard aus, Einschalten mit Step-up): liest Firefly III und Ghostfolio nur lesend und zeigt sie im Designsystem. Keine eigene Buchhaltung, kein Bank-Login in der Zentrale.
3. **Sparziele** gehören der Zentrale: Ziel, Betrag, Bild (eingebautes Motiv oder eigenes Foto), Quelle des Stands (manuell, Firefly-Sparschwein, Firefly-Konto, Depotwert), Frist, Prognose.
4. **Hinweise ohne KI** (Regeln): Kategorie deutlich teurer als im Vormonat, Sparquote, Minus-Monat, Ziel erreicht oder im Verzug, Bank-Abgleich hängt. Ein KI-Monatsbericht kommt später über das M24-Modul `ai` als optionaler Knopf.
5. **Keine Migration:** Ziele und Einstellungen liegen in `settings` (`finance.goals`, `finance.firefly.*`, `finance.ghostfolio.*`), Bilder unter `<HZ_DATA_DIR>/finance/<goalId>`. So gibt es keinen Konflikt mit parallel laufenden Migrationen.

## Arbeitspakete

- **WP Schema** (`packages/shared/src/api/finance.ts`): fertig vor den parallelen Paketen.
- **WP Vorlagen ∥** (`templates/apps/firefly-iii`, `templates/apps/ghostfolio`, README-Tabelle, Test in `apps/agent/test/app-templates.test.ts` läuft automatisch mit).
- **WP Core ∥** (`apps/core/src/finance`): Firefly- und Ghostfolio-Client über `integrations/http.ts`, Cache mit Abfrage alle 15 Min, Routen laut Schema, Ziele in `settings`, Bild-Upload mit Magic-Bytes-Prüfung, Alarme, Demo-Daten nur mit `HZ_DEMO=1`.
- **WP Web ∥** (`apps/web/src/pages/finance`, Komponente `GoalFill` in `packages/ui`): Seite „Finanzen" mit Kennzahlen, Sparzielen als Bilder, 12-Monats-Balken, Kategorien, Konten, Depot; Einrichtung mit Schritt-für-Schritt-Anleitung; Schalter unter Module.

## Was der Admin selbst tun muss

1. In der Zentrale unter Apps `Firefly III` installieren, per `tailscale serve` freigeben, Konto anlegen.
2. Kostenloses Konto bei enablebanking.com anlegen, App (Production, restricted) erstellen, Redirect `https://<importer>/eb-callback`, Schlüssel herunterladen, unter „Link accounts" die Banken verknüpfen (Login bei jeder Bank).
3. App-ID und Schlüssel bei der Firefly-App in der Zentrale eintragen, im Importer einmal pro Bank importieren und die Konfiguration speichern; ab dann läuft der Import täglich.
4. In Firefly ein Personal Access Token erzeugen und in der Zentrale unter Finanzen eintragen.
5. Optional: Ghostfolio installieren, Trade-Republic-Abrechnungen importieren, Security-Token eintragen.
6. Alle 90 bis 180 Tage verlangt die Bank eine neue Freigabe; die Zentrale meldet sich, wenn ein Konto zu lange nichts Neues bekommt.
