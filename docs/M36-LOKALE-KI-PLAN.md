# M36: Lokale KI (optional, Plan)

Stand: 30.11.2026. Wunsch des Admins vom 27.11.2026: „Lokale KI optional über Ollama mit einem kleinen Modell auf dem Heimserver (ThinkCentre, nur CPU). Vorher ein Leistungscheck, Cloud-KI als Rückfall.“

Baut auf: M24 (Modul `ai`, `apps/core/src/ai/`, Anbieter, Schwärzer, „Was geht raus?“), M21 (App-Installation über `compose.write` + `compose.up`), M10 (RAM-Reserve, Prioritäten, Drosseln).

## Grundsätze

1. **Optional und nie aufgedrängt.** Nur bei eingeschaltetem Modul `ai`. Nichts wird ohne Klick installiert oder geladen. Kein neuer Menüpunkt: alles steht unter Einstellungen → KI im Abschnitt „Lokale KI“.
2. **Erst prüfen, dann installieren.** Der Leistungscheck liest Kerne, AVX2 (neues optionales Feld `cpuAvx2` im Agent-Systeminfo, aus `/proc/cpuinfo`), freien RAM abzüglich M10-Reserve und freie Platte unter `/opt/homelab`. Ergebnis: `ok`, `schwach` oder `zu schwach` mit Begründung und einer Modell-Empfehlung. Zu schwach (weniger als 2 Kerne, x86 ohne AVX2, unter 2 GB frei, unter 4 GB Platte) wird abgelehnt.
3. **Über den bestehenden Installationsweg.** Ollama ist die eingebaute App-Vorlage `ollama` (`templates/apps/ollama`), Image auf eine Version gepinnt, `cpus` auf Kerne − 1, `mem_limit`, `cpu_shares` niedrig, `OLLAMA_NUM_PARALLEL=1`, `OLLAMA_MAX_LOADED_MODELS=1`, keine GPU. Die Vorlage erlaubt nur den Bind `tailnet` (neues Vorlagen-Feld `binds`, auch der App-Store prüft es). Nach dem Start bekommt der Container die Priorität `niedrig`, damit M10 ihn bei Last drosselt.
4. **Feste Gegenstelle.** Der Core spricht Ollama nur über `http://<Tailnet-IP des Servers>:11434` an. Erlaubte Pfade: `GET /api/tags`, `POST /api/pull`, `POST /api/show`, `POST /api/generate`, `POST /api/chat`. Keine Weiterleitungen, Antwort höchstens 1 MB, Zeitlimits je Aufruf (Pull 30 Min, Benchmark 2 Min, Anfrage 4 Min).
5. **Feste Modell-Liste.** `LOCAL_AI_MODELS` mit gepinnten Tags (Qwen 2.5 1,5B und 3B, Llama 3.2 3B, Gemma 2 2B, alle q4_K_M) mit Größe und RAM-Bedarf. Andere Namen: 400.
6. **Reihenfolge.** `local_only` (nur lokal), `local_then_cloud` (Standard nach der Installation), `cloud_only`. Ein Wechsel ändert, wohin Daten gehen: Step-up. Rückfall auf die Cloud nur bei Fehler, Zeitüberschreitung oder belegter lokaler KI und nur, wenn ein Key gesetzt ist.
7. **Gleicher Datenschutz.** Lokale Anfragen laufen durch denselben Kontext-Bauer, Pseudonymisierer und Schwärzer. „Was geht raus?“ zeigt den gleichen Text, das Ziel und den Vermerk „bleibt im Heimnetz“ (plus den Cloud-Rückfall, falls eingestellt).
8. **Server bleibt benutzbar.** Höchstens eine lokale Anfrage gleichzeitig, kleinere Ausgabe (800 Tokens) und kleinerer Kontext (24.000 Zeichen, `num_ctx` 8192), CPU-Limit und Priorität `niedrig`.

## Arbeitspakete

- **WP Schema** (`packages/shared/src/api/ai-local.ts`): Modell-Liste, Leistungscheck, Status, Reihenfolge, Benchmark, Anfragen; `cpuAvx2` in `systemInfoSchema`; `binds` in `appTemplateMetaSchema`; `aiPreviewSchema` um `scope` und `fallback` ergänzt.
- **WP Agent** (`apps/agent/src/collect/system.ts`): `cpuAvx2` aus `/proc/cpuinfo`.
- **WP Vorlage** (`templates/apps/ollama`).
- **WP Core** (`apps/core/src/ai/local/`): Ollama-Client mit Pfad-Allowlist, Leistungscheck, Dienst (Installieren über `AppService`, Modell laden, Benchmark, Entfernen), Routen unter `/api/ai/local`; in `AiService` Auswahl nach Reihenfolge mit Rückfall und Sperre für eine Anfrage.
- **WP Web** (`apps/web/src/pages/settings/AiLocalSection.tsx`): Abschnitt in der KI-Kachel.

## Routen (Modul `ai`, Admin-Session)

| Route | Step-up | Zweck |
|---|---|---|
| `GET /api/ai/local` | nein | Status, Modell-Liste, Benchmark |
| `POST /api/ai/local/check { serverId }` | nein | Leistungscheck |
| `POST /api/ai/local/install { serverId, model }` | ja | App anlegen und Modell laden (202) |
| `POST /api/ai/local/model { model }` | nein | anderes Modell aus der Liste laden |
| `POST /api/ai/local/benchmark` | nein | kurze Messung, Tokens pro Sekunde |
| `PUT /api/ai/local/routing { routing }` | ja | Reihenfolge |
| `DELETE /api/ai/local { confirmName }` | ja | Container und Modell-Daten entfernen |

Keine Migration: Zustand im Einstellungsschlüssel `ai.local`.

## Was der Admin liefern muss

Nichts. Optional: einen Cloud-Key für den Rückfall (M24).
