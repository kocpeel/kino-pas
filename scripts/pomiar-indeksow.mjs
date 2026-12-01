// S02E02 „Indeksy”, slajdy 7–8 i 15 na naszej bazie: lista rezerwacji partnera od najnowszej (equality partnerId,
// sort createdAt, limit 20) przy dużej tabeli `reservations`, w trzech wariantach indeksu, z planem (EXPLAIN QUERY
// PLAN = explain() z MongoDB) i percentylami czasu. Do tego koszt indeksów przy zapisie (slajd 11).
// Ten sam SQLite co w D1, schemat z naszych migracji, wszystko w pamięci: wynik nie zależy od sieci.
//
//   node scripts/pomiar-indeksow.mjs [--wiersze 200000] [--partnerzy 50] [--proby 300]

import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const arg = (nazwa, domyslna) => {
  const i = process.argv.indexOf(`--${nazwa}`);
  return Number(i >= 0 ? process.argv[i + 1] : domyslna);
};
const WIERSZE = arg("wiersze", 200_000);
const PARTNERZY = arg("partnerzy", 50);
const PROBY = arg("proby", 300);

function percentyl(czasy, p) {
  const s = [...czasy].sort((a, b) => a - b);
  return s[Math.max(0, Math.ceil((p / 100) * s.length) - 1)];
}

const db = new DatabaseSync(":memory:");
for (const plik of readdirSync("migrations").filter((p) => p.endsWith(".sql")).sort()) {
  db.exec(readFileSync(`migrations/${plik}`, "utf8"));
}

// Dane: co czwarta rezerwacja jest partnera (reszta to sklep), partnerzy po równo, czas rośnie.
const start = Date.UTC(2026, 0, 1);
const wstaw = db.prepare(
  `INSERT INTO reservations (id, eventId, seatId, amount, expiresAt, createdAt, partnerId, channel) VALUES (?, 'seans', 'A1', 3200, ?, ?, ?, ?)`,
);
db.exec("BEGIN");
for (let i = 0; i < WIERSZE; i++) {
  const createdAt = start + i * 1000 + Math.floor(Math.random() * 1000);
  const partner = i % 4 === 0 ? `partner-${(i / 4) % PARTNERZY}` : null;
  wstaw.run(crypto.randomUUID(), createdAt + 120_000, createdAt, partner, partner ? "api" : null);
}
db.exec("COMMIT");
const naPartnera = db.prepare(`SELECT COUNT(*) AS n FROM reservations WHERE partnerId = 'partner-7'`).get().n;

// To samo zapytanie co w aplikacji (db/zapytania-partnerow.ts, SQL_LISTA), pierwsza strona.
const LISTA = `
SELECT r.id, r.eventId, r.seatId, r.amount, r.expiresAt, r.createdAt, r.channel, s.status AS seatStatus, s.code
  FROM reservations r LEFT JOIN seats s ON s.reservationId = r.id
 WHERE r.partnerId = ?1 AND (?2 IS NULL OR r.createdAt < ?2 OR (r.createdAt = ?2 AND r.id < ?3))
 ORDER BY r.createdAt DESC, r.id DESC LIMIT ?4`;

const WARIANTY = [
  { nazwa: "bez indeksu", sql: [] },
  { nazwa: "indeks (partnerId)", sql: ["CREATE INDEX t1 ON reservations (partnerId)"] },
  { nazwa: "indeks złożony (partnerId, createdAt)", sql: ["CREATE INDEX reservations_partner_idx ON reservations (partnerId, createdAt) WHERE partnerId IS NOT NULL"] },
];

console.log(`reservations: ${WIERSZE.toLocaleString("pl-PL")} wierszy, ${PARTNERZY} partnerów (${naPartnera} rezerwacji na partnera), ${PROBY} prób na wariant\n`);
const tabela = [];
for (const w of WARIANTY) {
  db.exec("DROP INDEX IF EXISTS reservations_partner_idx; DROP INDEX IF EXISTS t1;");
  for (const s of w.sql) db.exec(s);
  db.exec("ANALYZE");
  const plan = db.prepare(`EXPLAIN QUERY PLAN ${LISTA}`).all("partner-7", null, "", 20).map((k) => k.detail);
  const zapytanie = db.prepare(LISTA);
  const czasy = [];
  for (let i = 0; i < PROBY; i++) {
    const t = performance.now();
    zapytanie.all(`partner-${i % PARTNERZY}`, null, "", 20);
    czasy.push(performance.now() - t);
  }
  const sort = plan.some((k) => k.includes("TEMP B-TREE"));
  const skan = plan.some((k) => /^SCAN r\b/.test(k));
  // Ile wierszy reservations czyta baza (jak totalDocsExamined): skan = cała tabela, indeks po partnerze = wszystkie
  // rezerwacje partnera (potem sortowanie), indeks złożony = tylko 20 z pierwszej strony.
  const przeczytane = skan ? WIERSZE : sort ? naPartnera : 20;
  tabela.push({ w: w.nazwa, plan, p50: percentyl(czasy, 50), p95: percentyl(czasy, 95), p99: percentyl(czasy, 99), przeczytane, sort });
}

for (const t of tabela) {
  console.log(`${t.w}`);
  console.log(`  plan: ${t.plan.join(" | ")}`);
  console.log(`  czytane wiersze: ${t.przeczytane.toLocaleString("pl-PL")} (zwrócone: 20), sortowanie w pamięci: ${t.sort ? "TAK" : "nie"}`);
  console.log(`  czas [ms]: p50 ${t.p50.toFixed(3)}  p95 ${t.p95.toFixed(3)}  p99 ${t.p99.toFixed(3)}\n`);
}

// Slajd 11: każdy indeks kosztuje przy zapisie. 20 000 nowych rezerwacji z 0, 1 i 3 dodatkowymi indeksami.
console.log("Koszt zapisu (20 000 INSERT do reservations w jednej transakcji):");
const ZAPISY = 20_000;
for (const [nazwa, indeksy] of [
  ["bez dodatkowych indeksów", []],
  ["+ indeks złożony partnera", ["CREATE INDEX reservations_partner_idx ON reservations (partnerId, createdAt) WHERE partnerId IS NOT NULL"]],
  [
    "+ 3 indeksy „na zapas”",
    [
      "CREATE INDEX reservations_partner_idx ON reservations (partnerId, createdAt) WHERE partnerId IS NOT NULL",
      "CREATE INDEX z1 ON reservations (expiresAt)",
      "CREATE INDEX z2 ON reservations (eventId, seatId)",
    ],
  ],
]) {
  db.exec("DROP INDEX IF EXISTS reservations_partner_idx; DROP INDEX IF EXISTS t1; DROP INDEX IF EXISTS z1; DROP INDEX IF EXISTS z2;");
  for (const s of indeksy) db.exec(s);
  const t = performance.now();
  db.exec("BEGIN");
  for (let i = 0; i < ZAPISY; i++) {
    const c = start + (WIERSZE + i) * 1000;
    wstaw.run(crypto.randomUUID(), c + 120_000, c, i % 4 === 0 ? `partner-${i % PARTNERZY}` : null, i % 4 === 0 ? "api" : null);
  }
  db.exec("ROLLBACK");
  console.log(`  ${nazwa.padEnd(28)} ${(performance.now() - t).toFixed(0)} ms`);
}
