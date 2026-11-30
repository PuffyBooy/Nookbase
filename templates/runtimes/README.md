# Laufzeit-Vorlagen (M28 „Projekte hosten“)

Hat ein Projekt kein eigenes `Dockerfile`, rendert die Zentrale eines aus diesen festen
Vorlagen (`apps/core/src/projects/recipes.ts`) und schickt es an den Agent (`project.build`).

- Basis-Images sind auf eine Version gepinnt, die App läuft als eigener Benutzer (nicht root).
- Platzhalter `@@NAME@@` werden nur durch feste Werte der Zentrale ersetzt: Befehle als
  JSON-Liste (Exec-Form, keine Shell), Port als Zahl, Ordner aus einer festen Auswahl.
- Inhalte aus dem Repo (Skriptnamen, Procfile) landen höchstens als einzelne geprüfte
  Argumente in `CMD` (Zeichen `A–Z a–z 0–9 . _ : = / @ % + , -`), nie in einer Shell.
- `/data` ist ein benanntes Volume des Projekts und bleibt über Revisionen erhalten.
