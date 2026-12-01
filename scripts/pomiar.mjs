// S02E01 „Pomiar”: latencja API partnera i serwera MCP w percentylach (p50, p95, p99, max), a nie w średniej,
// razem z rozbiciem na etapy po stronie serwera (nagłówek Server-Timing: auth, limit, kolejka, db, mcp, total).
// Tak widać wąskie gardło, zanim cokolwiek się poprawia, i wynik „przed” i „po” w tych samych warunkach.
//
//   node scripts/pomiar.mjs --base http://localhost:8790 --klucz PARTNER_A_KEY_LOCAL [--n 100] [--tempo 55]
//                          [--etykieta przed] [--wynik pomiar-przed.json] [--bez-zapisow]
//
// --klucz to NAZWA zmiennej z .env.partnerzy (klucza nie podaje się w linii poleceń, więc nie trafia do historii).
// --tempo: ile żądań na minutę na klucz (domyślnie 55, poniżej limitu 60); 0 = bez czekania (środowisko z wyższym
// limitem). Scenariusz zapisu (POST rezerwacji) zajmuje kolejne wolne miejsca jednego seansu: nie uruchamiaj go na
// produkcji (--bez-zapisow pomija zapisy).

import { readFileSync, writeFileSync } from "node:fs";

const arg = (nazwa, domyslna) => {
  const i = process.argv.indexOf(`--${nazwa}`);
  return i >= 0 ? process.argv[i + 1] : domyslna;
};
const flaga = (nazwa) => process.argv.includes(`--${nazwa}`);

const BASE = arg("base", "http://localhost:8790").replace(/\/$/, "");
const N = Number(arg("n", "100"));
const TEMPO = Number(arg("tempo", "55"));
const ETYKIETA = arg("etykieta", "pomiar");
/** Nieliczone żądania na start scenariusza: oba pomiary w tych samych warunkach (rozgrzane izolaty i limiter). */
const ROZGRZEWKA = Number(arg("rozgrzewka", "10"));
const PLIK_WYNIKU = arg("wynik", null);
const nazwaKlucza = arg("klucz", "PARTNER_A_KEY_LOCAL");
const env = Object.fromEntries(
  readFileSync(".env.partnerzy", "utf8")
    .split(/\r?\n/)
    .filter((l) => l.includes("="))
    .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
);
const KLUCZ = env[nazwaKlucza];
if (!KLUCZ) {
  console.error(`Brak ${nazwaKlucza} w .env.partnerzy (node scripts/partner-klucz.mjs …).`);
  process.exit(2);
}
const AUTH = { authorization: `Bearer ${KLUCZ}` };

/** Percentyl metodą najbliższej rangi, jak na slajdzie 9: posortuj i weź element na pozycji p% długości. */
export function percentyl(czasy, p) {
  const posortowane = [...czasy].sort((a, b) => a - b);
  const i = Math.ceil((p / 100) * posortowane.length) - 1;
  return posortowane[Math.max(0, i)];
}

function etapy(naglowek) {
  const wynik = {};
  for (const czesc of (naglowek ?? "").split(",")) {
    const m = /^\s*([a-z][a-z0-9-]*);dur=([\d.]+)/.exec(czesc);
    if (m) wynik[m[1]] = Number(m[2]);
  }
  return wynik;
}

const czekaj = (ms) => new Promise((r) => setTimeout(r, ms));
let ostatnie = 0;
async function wTempie() {
  if (TEMPO <= 0) return;
  const odstep = 60_000 / TEMPO;
  const teraz = Date.now();
  if (teraz - ostatnie < odstep) await czekaj(odstep - (teraz - ostatnie));
  ostatnie = Date.now();
}

async function zmierz(opis, wywolaj, { rozgrzewka = ROZGRZEWKA } = {}) {
  for (let i = 0; i < rozgrzewka; i++) {
    await wTempie();
    await (await wywolaj(-1 - i)).arrayBuffer();
  }
  const czasy = [];
  const serwer = {};
  const statusy = {};
  for (let i = 0; i < N; i++) {
    await wTempie();
    const start = performance.now();
    const odp = await wywolaj(i);
    await odp.arrayBuffer();
    czasy.push(performance.now() - start);
    statusy[odp.status] = (statusy[odp.status] ?? 0) + 1;
    for (const [etap, ms] of Object.entries(etapy(odp.headers.get("server-timing")))) (serwer[etap] ??= []).push(ms);
  }
  const opisz = (t) => ({
    p50: Math.round(percentyl(t, 50)),
    p95: Math.round(percentyl(t, 95)),
    p99: Math.round(percentyl(t, 99)),
    max: Math.round(Math.max(...t)),
    srednia: Math.round(t.reduce((a, b) => a + b, 0) / t.length),
  });
  return { opis, n: N, statusy, klient: opisz(czasy), serwer: Object.fromEntries(Object.entries(serwer).map(([e, t]) => [e, opisz(t)])) };
}

const mcp = (metoda, params) =>
  fetch(`${BASE}/api/mcp`, {
    method: "POST",
    headers: { ...AUTH, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: metoda, params }),
  });

const seanse = await (await fetch(`${BASE}/api/partner/v1/events`, { headers: AUTH })).json();
const seans = seanse.filter((s) => s.id !== "waitlist-test").sort((a, b) => b.freeSeats - a.freeSeats)[0];
if (!seans) throw new Error("Brak seansu do pomiaru.");

const wyniki = [];
wyniki.push(await zmierz("GET /api/partner/v1/events", () => fetch(`${BASE}/api/partner/v1/events`, { headers: AUTH })));
wyniki.push(await zmierz("GET /api/partner/v1/events/:id", () => fetch(`${BASE}/api/partner/v1/events/${seans.id}`, { headers: AUTH })));
wyniki.push(await zmierz("MCP tools/call search_events", () => mcp("tools/call", { name: "search_events", arguments: {} })));

if (!flaga("bez-zapisow")) {
  const sala = await (await fetch(`${BASE}/api/partner/v1/events/${seans.id}`, { headers: AUTH })).json();
  const zajete = new Set(sala.takenSeats);
  const wolne = [];
  for (const rzad of "ABCDEFGHIJKLMNOPQRSTUVWXYZ".slice(0, sala.event.rowsCount)) {
    for (let n = 1; n <= sala.event.seatsPerRow; n++) if (!zajete.has(`${rzad}${n}`)) wolne.push(`${rzad}${n}`);
  }
  const ileZapisow = Math.min(N, wolne.length);
  if (ileZapisow < N) console.warn(`Wolnych miejsc ${wolne.length} < ${N}: od ${ileZapisow + 1}. zapisu miejsca się powtarzają (409).`);
  const idy = [];
  const zapisy = await zmierz("POST /api/partner/v1/reservations", async (i) => {
    const odp = await fetch(`${BASE}/api/partner/v1/reservations`, {
      method: "POST",
      headers: { ...AUTH, "content-type": "application/json" },
      body: JSON.stringify({ eventId: seans.id, seatId: wolne[i % ileZapisow], customerName: "Pomiar Wydajności", email: `pomiar-${i}@example.com` }),
    });
    const klon = odp.clone();
    klon.json().then((j) => j.reservationId && idy.push(j.reservationId)).catch(() => {});
    return odp;
  }, { rozgrzewka: 0 });
  wyniki.push(zapisy);
  await czekaj(200);
  if (idy.length > 0) {
    wyniki.push(await zmierz("GET /api/partner/v1/reservations/:id", (i) => fetch(`${BASE}/api/partner/v1/reservations/${idy[i % idy.length]}`, { headers: AUTH })));
  }
}

console.log(`\n${ETYKIETA}: ${BASE}, ${N} żądań na scenariusz, tempo ${TEMPO > 0 ? `${TEMPO}/min` : "bez czekania"}\n`);
for (const w of wyniki) {
  console.log(`${w.opis}  (statusy ${JSON.stringify(w.statusy)})`);
  console.log(`  klient [ms]   p50 ${w.klient.p50}  p95 ${w.klient.p95}  p99 ${w.klient.p99}  max ${w.klient.max}  (średnia ${w.klient.srednia})`);
  for (const [etap, s] of Object.entries(w.serwer)) {
    console.log(`  ${`serwer ${etap}`.padEnd(14)}p50 ${s.p50}  p95 ${s.p95}  p99 ${s.p99}  max ${s.max}`);
  }
}
if (PLIK_WYNIKU) writeFileSync(PLIK_WYNIKU, JSON.stringify({ etykieta: ETYKIETA, base: BASE, czas: new Date().toISOString(), wyniki }, null, 2));
