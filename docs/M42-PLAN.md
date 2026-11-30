# M42 Für alle deploybar und anpassbar: Plan

Wunsch des Eigentümers vom 27.11.2026: Jeder mit dem GitHub-Repo (auch Freunde) soll die Zentrale aufsetzen können, und jede Installation soll anders aussehen. Produktname **Nookbase**. Oberfläche und README auf Englisch, Deutsch bleibt wählbar. KI bleibt optional, keine persönlichen Daten im Repo, die Zentrale ist nie öffentlich.

## Entscheidungen

1. **Produktname aus einer Konstante:** `PRODUCT_NAME = 'Nookbase'` und `PRODUCT_SHORT_NAME` in `packages/shared/src/product.ts`. Web (Titel, Manifest, Brand-Fallback), TOTP-Issuer und README nutzen sie. Repo, npm-Pakete (`@hz/…`), `HZ_`-Variablen, `hz-`-Klassen und Docker-Images bleiben (keine Umbenennung ohne eigene Entscheidung).
2. **Eigene typisierte Wörterbücher, keine i18n-Bibliothek** (siehe unten). Sprachen `en` und `de`.
3. **Sprache pro Installation, Gerät überschreibt** (erster Paint: `index.html` startet mit `lang="en"`, `initLanguage()` setzt vor dem ersten Render die zuletzt bekannte Sprache aus `hz-lang` oder `hz-lang-install`, damit Login und Shell nicht von Englisch auf Deutsch springen; die Vorschau im Assistenten schreibt nichts in diesen Cache): Die Installation speichert ihre Sprache in `settings` (`appearance`). Jedes Gerät kann in Einstellungen → Darstellung eine eigene Sprache wählen (`localStorage` `hz-lang`), sonst gilt die der Installation (Cache `hz-lang-install`, damit der Login nicht flackert). Englisch formatiert mit `en-GB` und 24-Stunden-Uhr, Deutsch bleibt `de-AT` (`7,8 GB`, `23:04`).
4. **Bestehende Installationen bleiben Deutsch:** Beim ersten Start mit M42 schreibt der Core einmal den Marker `appearance.m42`. Gibt es zu diesem Zeitpunkt schon einen Admin, wird `language: 'de'` und `wizard: 'done'` gespeichert. Neue Installationen starten mit `HZ_DEFAULT_LANGUAGE` (Standard `en`). Sobald der erste Admin angelegt ist (und bei jedem Start mit Admin), speichert der Core die wirksame Sprache und den Assistentenstatus, falls sie noch fehlen; eine spätere Änderung von `HZ_DEFAULT_LANGUAGE` oder `HZ_SETUP_WIZARD` kippt sie nicht mehr.
5. **Assistent `/welcome`** nach dem ersten Admin (Status `pending`), überspringbar (`skipped`), fertig (`done`), wieder aufrufbar unter Einstellungen → Darstellung. `HZ_SETUP_WIZARD=0` startet neue Installationen mit `skipped`.
6. **Akzent nur aus Presets** (`amber` als Standard, `violet`; Rosé entfiel, zu nah an `crit`), erzeugt aus `design/tokens.json` mit `design/build-tokens.mjs`, als CSS-Variablen in `design/tokens.css` (`[data-accent=…][data-theme=…]`), Kontrast pro Preset und Theme im Test. Keine freie Farbe (kein CSS aus Eingaben).
7. **Logo nur PNG oder WebP**, geprüft nach Magic Bytes, höchstens 256 KB und 1024 px Kantenlänge, gespeichert in `settings` (`appearance.logo`). SVG und HTML werden abgewiesen (415). Auslieferung mit `nosniff`, `Content-Security-Policy: sandbox; default-src 'none'` und nur mit Session.
8. **Öffentlicher Auth-State** zeigt nur Sprache, Akzent und Theme (für den Login-Bildschirm). Name und Logo erst nach dem Login.
9. **Keine Migration:** alles in `settings` (`appearance`, `appearance.logo`, `appearance.m42`).

## Arbeitspakete

- **WP Schema** (`packages/shared/src/api/appearance.ts`, `product.ts`): Sprachen, Akzente, Themes, Startseiten (`standard`, `compact`, `games`, `home`), Instanzname (1–40 Zeichen, nur Buchstaben, Ziffern, Leerzeichen und `._'&()+-`), `checkLogo`/`sniffLogo`, öffentlicher Teil im Auth-State. Fertig.
- **WP Core** (`apps/core/src/appearance`): `GET/PUT /api/settings/appearance`, `PUT/GET/DELETE /api/settings/appearance/logo`, Audit nur mit Feldnamen, Antworten nie mit Echo der Eingabe. Env `HZ_DEFAULT_LANGUAGE`, `HZ_SETUP_WIZARD`. Fertig.
- **WP i18n** (`apps/web/src/i18n`, `packages/ui/src/i18n.ts`): Wörterbücher, Sprach-Store, Formate. Fertig.
- **WP Teil 1**: Shell, Navigation, Login/TOTP, Einrichtung, Wiederherstellungscodes, Assistent, Übersicht (samt Kacheln Server, Container, Gameserver, Websites), Einstellungs-Gerüst, Module, Fehlertexte, Step-up, gemeinsame Komponenten in `packages/ui` (Status, Schalter, Nav). Fertig.
- **WP Teil 2 ∥**: übrige Seitenordner, je Ordner ein Paket (Liste unten).
- **WP Assistent**: fünf Schritte Name und Logo, Farben, Sprache, Module, Startseite. Jeder Schritt speichert bei „Weiter“. Fertig.
- **WP README**: Englisch, Banner und Logo in `design/brand/`, Screenshots aus `e2e/m42-setup.spec.ts`. Fertig.

## Muster für Übersetzungen

Jeder Seitenordner hat **eine** Datei `pages/<ordner>/i18n.ts`. So können Pakete parallel übersetzen, ohne eine gemeinsame Datei anzufassen.

```ts
// pages/servers/i18n.ts
import { defineDict } from '../../i18n/dict.js';
export const serversDict = defineDict({
  en: { title: 'Servers', withProblem: '{n} · {bad} with a problem' },
  de: { title: 'Server', withProblem: '{n} · {bad} mit Problem' },
});

// In einer Komponente
const t = useT(serversDict);
t('withProblem', { n: formatNumber(3, 0), bad: formatNumber(1, 0) });

// Außerhalb von React (lib/*.ts): liest die aktuelle Sprache bei jedem Aufruf
const t = tr(serversDict);
```

- `en` legt die Schlüssel fest, `de` muss genau dieselben haben (Typprüfung über `NoInfer`).
- Platzhalter `{name}`, Zahlen vorher mit `formatNumber`/`formatBytes` formatieren (Locale kommt aus der Sprache).
- Singular/Plural als zwei Schlüssel (`…One`, `…Many`), keine Grammatik im Code.
- `apps/web/src/i18n/i18n.test.ts` findet alle `pages/*/i18n.ts` per Glob und prüft gleiche Schlüssel, gleiche Platzhalter und keine leeren Texte.
- Unit-Tests laufen auf Deutsch (`src/test-setup.ts`), damit bestehende Tests mit deutschen Texten gültig bleiben. Englisch testet man mit `resetLanguageForTests('en')`.
- Gemeinsame Texte (Knöpfe, Step-up, Fehler) stehen in `src/i18n/common.ts`, Shell und Navigation in `src/i18n/shell.ts`, Modulnamen in `src/i18n/modules.ts`. Diese Dateien gehören Teil 1; Teil-2-Pakete ändern sie nicht, sondern nehmen eigene Schlüssel in ihre Ordnerdatei.
- Texte, die `lib/*.ts` für eine Seite baut (Statussätze), gehören in das Wörterbuch des Seitenordners und werden mit `tr()` gelesen (Beispiel: `lib/containers.ts` → `pages/containers/i18n.ts`).
- E2E-Specs vor M42 setzen `E2E_LEGACY_UI_ENV` (Deutsch, ohne Assistent) und laufen unverändert.

## Teil 2: offene Ordner

Grobe Zählung deutscher Literale (Heuristik, `.ts/.tsx` ohne Tests, Stand Ende Teil 1). Eine Zeile ist ein Paket.

| Ordner | Literale | Hinweis |
| --- | ---: | --- |
| `settings` (übrige Kacheln) | 741 | Gerüst, Module und Darstellung sind fertig |
| `games` | 591 | Kachel auf der Übersicht fertig |
| `servers` | 287 | Kachel auf der Übersicht fertig |
| `apps` | 273 | |
| `containers` | 224 | Kachel und Laufzähler fertig |
| `internet` | 213 | |
| `dev-ui` | 202 | nur Entwicklung, niedrige Priorität |
| `github` | 194 | |
| `cloud` | 166 | |
| `automation` | 123 | |
| `comfort` | 117 | |
| `finance` | 114 | |
| `printer` | 103 | |
| `network` | 101 | |
| `websites` | 94 | Kachel auf der Übersicht fertig |
| `projects` | 93 | |
| `throttle` | 83 | |
| `files` | 67 | |
| `door` | 64 | |
| `security` | 48 | |
| `console` | 44 | |
| `suggestions` | 41 | |
| `home` | 38 | |
| `alerts` | 34 | |
| `map`, `wall`, `vms` | je ~31 | |
| `logsearch`, `storage` | 24, 11 | |
| `overview/BriefingTile` | 11 | Briefing-Texte kommen teils vom Core |
| `lib/` (Satz-Helfer) | ~1730 | gehört jeweils zum Ordner, der den Satz zeigt |
| `shell/` (CommandPalette, AlertToasts, pageMeta der übrigen Seiten) | 136 | |

Außerdem offen: `apps/share` (öffentliche Benutzerlinks) und Texte, die der Core erzeugt (Meldungen, Briefing, Onboarding-Hinweise). Für den Core braucht es eine eigene Entscheidung (Sprache der Installation beim Erzeugen oder Schlüssel statt Text).

## Offene Fragen (Stand: beantwortet, siehe `docs/QUESTIONS.md`)

- **Lizenz:** AGPL-3.0-only.
- **Core-Texte:** bleiben vorerst Deutsch; Schlüssel statt Texte können später kommen.
- **Name und Logo am Login:** erst nach dem Login sichtbar.
- **Theme der Installation:** folgt standardmäßig dem Gerät (`null`).
