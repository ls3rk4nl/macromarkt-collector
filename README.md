# macromarkt-collector

Liest die Verkaufs-, Bestands- und Ereignisdaten eines Senvend-Automaten (nur lesend, es wird nichts verändert) und sendet sie an das macro.markt-Backend.

- Läuft als GitHub-Actions-Workflow (`.github/workflows/senvend.yml`) auf `ubuntu-latest` mit Playwright und dem dort vorinstallierten Chrome.
- Ausgelöst per `workflow_dispatch` (alle 5 Minuten vom Backend), zusätzlich als Reserve per Zeitplan.
- Das Repo ist öffentlich und enthält **keine** Zugangsdaten, Adressen oder Daten. Alles kommt aus Actions-Secrets: `SENVEND_EMAIL`, `SENVEND_PASSWORD`, `SENVEND_BASE`, `SENVEND_INGEST_URL`, `SENVEND_INGEST_TOKEN`. Die Logs enthalten nur Anzahlen; Adressen und Geheimnisse werden geschwärzt.
- Lokal testen: Werte als Umgebungsvariablen oder Dateien in `~/.macromarkt/` (siehe `cfg()` in `senvend.mjs`), dann `node senvend.mjs --dry` (kein Versand).
