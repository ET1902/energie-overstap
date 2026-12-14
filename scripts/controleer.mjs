// Dagelijkse persoonlijke check in GitHub Actions.
// Leest jouw profiel uit het GitHub-geheim PROFIEL_JSON (nooit uit de repository), rekent de vergelijking door
// en stuurt alleen bij iets nieuws een melding via ntfy.sh (push naar je iPhone, optioneel doorgestuurd per e-mail).
// Let op: de logboeken van een openbare repository zijn openbaar. Dit script logt daarom GEEN bedragen of verbruik.
import fs from 'node:fs';
import { analyse, waarschuwingen } from '../calc.js';
import { STANDAARD_INSTELLINGEN } from '../standaard.js';

const lees = (p) => JSON.parse(fs.readFileSync(new URL(p, import.meta.url)));
const STAAT = '.staat/laatste.json';
const vandaag = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Amsterdam' });

// Geheimen worden vaak met een spatie of regeleinde geplakt: die halen we weg.
const onderwerp = (process.env.NTFY_TOPIC || '').trim();
const email = (process.env.MELDING_EMAIL || '').trim();
const profielTekst = (process.env.PROFIEL_JSON || '').trim();
const test = process.env.TESTMELDING === 'true';
// Diagnose zonder geheimen te tonen:
console.log(`Instellingen: NTFY_TOPIC ${onderwerp ? `ingesteld (${onderwerp.length} tekens${onderwerp.startsWith('energie-') ? ', gemaakt in de app' : ''})` : 'ONTBREEKT'}; PROFIEL_JSON ${profielTekst ? 'ingesteld' : 'ONTBREEKT'}; MELDING_EMAIL ${email ? 'ingesteld' : 'niet ingesteld'}; testmelding ${test ? 'ja' : 'nee'}.`);

// Openbaar statusbestand (zonder bedragen of persoonsgegevens), zodat de app kan laten zien of de check werkte.
const status = { gecontroleerd: new Date().toISOString(), ntfyIngesteld: !!onderwerp, emailIngesteld: !!email, profielIngesteld: !!profielTekst, profielGeldig: null, testmelding: test, meldingen: 0, verstuurd: 0, ntfyFout: null, uitkomst: '' };
function klaar(uitkomst, code = 0) {
  status.uitkomst = uitkomst;
  try { fs.writeFileSync(new URL('../data/status.json', import.meta.url), JSON.stringify(status, null, 1)); } catch {}
  console.log(uitkomst);
  process.exit(code);
}

async function stuur(m) {
  if (!onderwerp) return false;
  // Parameters via de URL (ntfy ondersteunt dat), zodat tekens als € geen probleem geven in HTTP-headers.
  const bouw = (metEmail) => {
    const q = new URLSearchParams({ title: m.titel, priority: String(m.prioriteit), tags: m.tags });
    if (process.env.APP_URL) q.set('click', process.env.APP_URL + (m.pad || ''));
    if (metEmail) q.set('email', email);
    return `https://ntfy.sh/${encodeURIComponent(onderwerp)}?${q}`;
  };
  try {
    let r = await fetch(bouw(!!email), { method: 'POST', body: m.tekst });
    if (!r.ok && email && r.status === 400) {
      // ntfy.sh staat e-mail zonder (geverifieerd) account niet toe en weigert dan het hele bericht. Dan zonder e-mail.
      status.emailFout = 'ntfy.sh verstuurt geen e-mail zonder account';
      console.log('E-mail via ntfy.sh is niet toegestaan zonder account; push wordt zonder e-mail verstuurd.');
      r = await fetch(bouw(false), { method: 'POST', body: m.tekst });
    }
    if (!r.ok) { status.ntfyFout = 'HTTP ' + r.status; console.log(`ntfy gaf HTTP ${r.status}. Controleer het geheim NTFY_TOPIC.`); }
    return r.ok;
  } catch (e) { status.ntfyFout = 'niet bereikbaar'; console.log('ntfy niet bereikbaar: ' + e.message); return false; }
}

if (!profielTekst) {
  if (test) { status.meldingen = 1; if (await stuur({ titel: 'Testmelding energie-app', tekst: 'De verbinding met je telefoon werkt. Zet nog het geheim PROFIEL_JSON in GitHub voor de persoonlijke check.', prioriteit: 3, tags: 'white_check_mark' })) status.verstuurd = 1; }
  klaar('Geen PROFIEL_JSON ingesteld in GitHub: de persoonlijke check is overgeslagen.');
}
let invoer;
try { invoer = JSON.parse(profielTekst); status.profielGeldig = true; } catch { status.profielGeldig = false; if (test) { status.meldingen = 1; if (await stuur({ titel: 'Testmelding energie-app', tekst: 'Je telefoon is bereikbaar, maar PROFIEL_JSON in GitHub is ongeldig. Kopieer hem opnieuw uit de app.', prioriteit: 3, tags: 'warning' })) status.verstuurd = 1; } klaar('PROFIEL_JSON in GitHub is geen geldige tekst. Kopieer hem opnieuw uit de app (Meldingen → Kopieer gegevens voor GitHub).', 1); }

const tarieven = lees('../data/tarieven.json');
const prijzen = (() => { try { return lees('../data/prijzen.json'); } catch { return null; } })();
const basisAanbod = lees('../data/aanbiedingen.json').aanbiedingen;
const verborgen = new Set(invoer.verborgen || []);
const aanbiedingen = [...basisAanbod.filter((a) => !verborgen.has(a.id)), ...(invoer.eigenAanbiedingen || [])];
const instellingen = { ...STANDAARD_INSTELLINGEN, ...(invoer.instellingen || {}) };
if (instellingen.meldingen === false && !test) klaar('Meldingen staan uit in je gegevens (app → Meldingen).');

const res = analyse({ profiel: invoer.profiel, huidig: invoer.huidig, aanbiedingen, prijzen, tarieven, instellingen, vandaagISO: vandaag });
if (res.fout) klaar('Je gegevens in PROFIEL_JSON zijn onvolledig: ' + res.fout, 1);
const w = waarschuwingen({ huidig: invoer.huidig, aanbiedingen, prijzen, instellingen, vandaagISO: vandaag, analyseResultaat: res });

const staat = (() => { try { return JSON.parse(fs.readFileSync(STAAT)); } catch { return { gemeld: {} }; } })();
const berichten = [];

// 1. Betere overstapmogelijkheid: alleen melden als het nieuw is of de besparing duidelijk is gestegen.
if (res.advies.soort === 'overstappen') {
  const b = res.beste, sleutel = 'kans:' + b.contract.id;
  const vorige = staat.gemeld[sleutel];
  if (!vorige || b.besparing - vorige.besparing >= 25 || dagenSinds(vorige.datum) >= 30) {
    berichten.push({ titel: `Overstappen kan ~€${Math.round(b.besparing)} besparen`, tekst: `${res.advies.tekst}\nZekerheid: ${b.zekerheid.niveau}. ${res.advies.wanneer || ''}\nOpen de app voor de berekening.`, prioriteit: 4, tags: 'zap' });
    staat.gemeld[sleutel] = { besparing: b.besparing, datum: vandaag };
  }
}
// 2. Contract loopt af / aanbieding verloopt: één keer per waarschuwing.
for (const x of w.filter((x) => x.soort === 'contract' || x.soort === 'aanbod')) {
  const sleutel = 'w:' + x.tekst.replace(/\d+ dagen/, '');
  if (staat.gemeld[sleutel]) continue;
  berichten.push({ titel: x.soort === 'contract' ? 'Contract loopt af' : 'Aanbieding verloopt', tekst: x.tekst, prioriteit: x.ernst === 'hoog' ? 4 : 3, tags: 'calendar' });
  staat.gemeld[sleutel] = { datum: vandaag };
}
// 3. Wekelijks overzicht (maandag), als je dat wilt.
if (instellingen.weekoverzicht && new Date().getUTCDay() === 1) {
  berichten.push({ titel: 'Weekoverzicht energie', tekst: `${res.advies.tekst}\nHuidig contract komende 12 mnd: ~€${Math.round(res.basis.totaal)}.`, prioriteit: 2, tags: 'bar_chart' });
}

// 4. Maandelijkse herinnering om de stand uit de ANWB-app bij te werken (op de 1e).
const dagVanMaand = Number(vandaag.slice(8, 10));
if (instellingen.standHerinnering !== false && dagVanMaand === 1 && !staat.gemeld['stand:' + vandaag.slice(0, 7)]) {
  berichten.push({ titel: 'Tijd om je stand bij te werken', tekst: 'Neem de kosten en het verbruik van dit jaar over uit de ANWB-app. Tik hier om de app te openen. Daarna: Meldingen → Kopieer gegevens voor GitHub.', prioriteit: 3, tags: 'memo', pad: '#stand' });
  staat.gemeld['stand:' + vandaag.slice(0, 7)] = { datum: vandaag };
}
// 5. Testmelding op verzoek (Run workflow → 'Stuur een testmelding')
if (test) {
  berichten.push({ titel: 'Testmelding energie-app', tekst: `De meldingen werken.\nHuidig advies: ${res.advies.tekst}`, prioriteit: 3, tags: 'white_check_mark' });
}

let verstuurd = 0;
for (const m of berichten) if (await stuur(m)) verstuurd++;
fs.mkdirSync('.staat', { recursive: true });
fs.writeFileSync(STAAT, JSON.stringify(staat));
status.meldingen = berichten.length; status.verstuurd = verstuurd;
klaar(!berichten.length ? 'Check uitgevoerd. Niets nieuws te melden (geen nieuwe overstapkans boven je drempel, geen herinnering vandaag).'
  : !onderwerp ? `Check uitgevoerd: ${berichten.length} melding(en), maar NTFY_TOPIC ontbreekt in GitHub, dus niets verstuurd.`
  : verstuurd === berichten.length ? `Check uitgevoerd: ${verstuurd} melding(en) verstuurd naar ntfy.`
  : `Check uitgevoerd: ${verstuurd} van ${berichten.length} melding(en) verstuurd${status.ntfyFout ? ' (ntfy: ' + status.ntfyFout + ')' : ''}.`);

function dagenSinds(d) { return (new Date(vandaag) - new Date(d)) / 86400000; }
