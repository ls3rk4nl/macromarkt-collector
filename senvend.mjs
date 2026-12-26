// Senvend-Collector (nur lesend): meldet sich bei my.senvend.com an, liest die Seiten Verkäufe, Bestand, Produktplanung, Kassenstand,
// Ereignisse und Dashboard des Automaten und schickt sie an das Backend. Alle Einstellungen kommen aus Umgebungsvariablen
// (GitHub-Actions-Secrets) oder, lokal, aus Dateien in ~/.macromarkt/ (siehe cfg()). Im Code steht nichts Internes.
// Es werden ausschließlich Seiten geladen und gelesen; es wird nichts angeklickt außer dem Anmelden.
//   node senvend.mjs            ein Durchlauf (mit LOOP_MINUTES=55 eine Schleife alle 5 Minuten, so läuft der GitHub-Workflow)
//   node senvend.mjs --probe    liest die Seiten und legt sie lokal unter ~/.macromarkt/senvend-probe/ ab (kein Versand)
//   node senvend.mjs --dry      liest und zeigt nur Anzahlen, kein Versand
import { chromium } from 'playwright-core';
import { readFileSync, writeFileSync, mkdirSync, existsSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const HOME = join(homedir(), '.macromarkt');
const PAGES = { sales: 'verkaeufe', stock: 'bestand', cash: 'kassenstand', planogram: 'planogram', events: 'ereignisse', dashboard: 'dashboard' };
const NAV_TIMEOUT = 45000;
const args = new Set(process.argv.slice(2));

const lines = (path) => (existsSync(path) ? readFileSync(path, 'utf8').split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : []);
// Wert aus der Umgebungsvariablen, sonst aus Zeile `line` der Datei ~/.macromarkt/<file>.
const cfg = (env, file, line = 0) => (process.env[env] || '').trim() || lines(join(HOME, file))[line] || '';
const BASE = cfg('SENVEND_BASE', 'senvend-base.txt').replace(/\/+$/, '');
const INGEST = cfg('SENVEND_INGEST_URL', 'senvend-ingest-url.txt');
const SECRETS = [BASE, INGEST, process.env.SENVEND_PASSWORD, process.env.SENVEND_INGEST_TOKEN].filter((v) => v && v.length > 5);
// Logs sind bei öffentlichen Repos öffentlich: Adressen, IDs und Geheimnisse nie ausgeben.
const redact = (msg) => SECRETS.reduce((m, v) => m.split(v).join('…'), String(msg)).replace(/\/automaten\/[0-9a-f-]{8,}/gi, '/automaten/…').replace(/https?:\/\/\S+/g, (u) => (/auth\.senvend\.com|my\.senvend\.com/.test(u) ? '(Senvend-Adresse)' : u)).slice(0, 400);
const log = (msg) => console.log(`${new Date().toISOString()} ${redact(msg)}`);

// Läuft im Browser: sammelt alle Tabellen (echte <table> und ARIA-Tabellen) sowie den sichtbaren Text der Seite.
function extractPage() {
  const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
  const tables = [];
  for (const t of document.querySelectorAll('table')) {
    const headCells = [...t.querySelectorAll('thead th, thead td')].map((c) => clean(c.innerText));
    const rows = [...t.querySelectorAll('tbody tr')].map((tr) => [...tr.children].map((c) => clean(c.innerText)));
    if (headCells.length || rows.length) tables.push({ headers: headCells, rows });
  }
  for (const g of document.querySelectorAll('[role="table"], [role="grid"]')) {
    if (g.tagName === 'TABLE') continue;
    const all = [...g.querySelectorAll('[role="row"]')].map((r) => ({ head: Boolean(r.querySelector('[role="columnheader"]')), cells: [...r.querySelectorAll('[role="columnheader"], [role="cell"], [role="gridcell"]')].map((c) => clean(c.innerText)) }));
    tables.push({ headers: all.find((r) => r.head)?.cells ?? [], rows: all.filter((r) => !r.head).map((r) => r.cells) });
  }
  return { url: location.pathname, title: clean(document.title), tables, text: String(document.body?.innerText ?? '').slice(0, 20000) };
}

async function login(page, email, password) {
  const user = page.locator('input[name="uidField"], input[name="uid_field"], input[type="email"], input[autocomplete="username"]').first();
  await user.waitFor({ timeout: 30000 });
  await user.fill(email);
  await user.press('Enter');
  const pass = page.locator('input[type="password"]').first();
  await pass.waitFor({ timeout: 30000 });
  await pass.fill(password);
  await pass.press('Enter');
  // Die Adresse der Anmeldeseite enthält my.senvend.com als Parameter, daher den Host prüfen.
  await page.waitForURL((url) => url.hostname === 'my.senvend.com', { timeout: NAV_TIMEOUT });
}

async function readPage(page, key, sub) {
  await page.goto(`${BASE}/${sub}`, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT });
  // Die Daten kommen nach dem Laden per WebSocket; auf Tabelle oder Inhalt warten.
  await page.waitForSelector('table tbody tr, [role="row"]', { timeout: 15000 }).catch(() => {});
  await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
  await page.waitForTimeout(1500);
  return page.evaluate(extractPage);
}

export async function collect() {
  const email = cfg('SENVEND_EMAIL', 'senvend.txt', 0);
  const password = cfg('SENVEND_PASSWORD', 'senvend.txt', 1);
  if (!email || !password) throw new Error('Senvend-Zugang fehlt (SENVEND_EMAIL/SENVEND_PASSWORD oder ~/.macromarkt/senvend.txt)');
  if (!BASE) throw new Error('SENVEND_BASE fehlt (Adresse der Automaten-Seite)');
  const profile = join(HOME, 'senvend-profile');
  mkdirSync(profile, { recursive: true, mode: 0o700 });
  const context = await chromium.launchPersistentContext(profile, { channel: 'chrome', headless: true, locale: 'de-DE', timezoneId: 'Europe/Berlin', viewport: { width: 1400, height: 1000 } });
  try {
    // Nur lesen: außer beim Anmelden (auth.senvend.com) sind keine Schreibzugriffe erlaubt.
    await context.route('**/*', (route) => {
      const req = route.request();
      const readOnly = ['GET', 'HEAD', 'OPTIONS'].includes(req.method());
      return readOnly || new URL(req.url()).hostname === 'auth.senvend.com' ? route.continue() : route.abort();
    });
    const page = context.pages()[0] ?? await context.newPage();
    page.setDefaultTimeout(NAV_TIMEOUT);
    await page.goto(`${BASE}/${PAGES.sales}`, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT });
    await page.waitForTimeout(2500);
    if (new URL(page.url()).hostname === 'auth.senvend.com') {
      log('Anmeldung nötig');
      await login(page, email, password);
    }
    const pages = {};
    const errors = [];
    for (const [key, sub] of Object.entries(PAGES)) {
      try { pages[key] = await readPage(page, key, sub); } catch (err) { errors.push(`${key}: ${String(err.message).split('\n')[0].slice(0, 150)}`); }
    }
    if (new URL(page.url()).hostname === 'auth.senvend.com') throw new Error('Anmeldung bei Senvend fehlgeschlagen');
    return { pages, errors };
  } finally {
    await context.close();
  }
}

async function send(body) {
  const token = cfg('SENVEND_INGEST_TOKEN', 'senvend-ingest.txt');
  if (!token || !INGEST) throw new Error('SENVEND_INGEST_TOKEN oder SENVEND_INGEST_URL fehlt');
  const res = await fetch(INGEST, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`Backend antwortet mit ${res.status}`);
  return res.json();
}

async function main() {
  const started = Date.now();
  let payload;
  try {
    const { pages, errors } = await collect();
    payload = { version: 1, collectedAt: new Date().toISOString(), pages, errors };
  } catch (err) {
    payload = { version: 1, collectedAt: new Date().toISOString(), pages: {}, error: String(err.message).split('\n')[0].slice(0, 200) };
  }
  const summary = Object.entries(payload.pages).map(([k, p]) => `${k}: ${p.tables.length} Tabelle(n), ${p.tables.reduce((s, t) => s + t.rows.length, 0)} Zeilen`).join('; ');
  if (args.has('--probe')) {
    const dir = join(HOME, 'senvend-probe');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, 'payload.json'), JSON.stringify(payload, null, 2), { mode: 0o600 });
    chmodSync(join(dir, 'payload.json'), 0o600);
    log(`Probe gespeichert (${summary || 'keine Seiten'}${payload.error ? `; Fehler: ${payload.error}` : ''}${payload.errors?.length ? `; Teilfehler: ${payload.errors.join(' | ')}` : ''})`);
    return;
  }
  if (args.has('--dry')) { log(`Trockenlauf: ${summary}${payload.error ? `; Fehler: ${payload.error}` : ''}`); return; }
  const res = await send(payload).catch((err) => { log(`Versand fehlgeschlagen: ${err.message}`); process.exitCode = 1; return null; });
  if (res) log(`Gesendet in ${Math.round((Date.now() - started) / 1000)} s: ${summary || 'keine Seiten'}${payload.error ? `; Fehler: ${payload.error}` : ''} → ${JSON.stringify(res).slice(0, 200)}`);
  if (payload.error) process.exitCode = 1;
}

// GitHub-Zeitpläne sind unzuverlässig: Mit LOOP_MINUTES läuft der Collector so lange in einer Schleife (alle LOOP_INTERVAL_SECONDS,
// Standard 300 s) und der Workflow startet sich danach selbst neu.
async function loop() {
  const until = Date.now() + Number(process.env.LOOP_MINUTES || 0) * 60000;
  const every = Math.max(60, Number(process.env.LOOP_INTERVAL_SECONDS) || 300) * 1000;
  for (;;) {
    const start = Date.now();
    await main().catch((err) => { log(`Abbruch: ${err.message}`); process.exitCode = 1; });
    if (start + every > until) return;
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, start + every - Date.now())));
  }
}

loop();
