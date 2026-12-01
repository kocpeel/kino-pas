// S02E02 „Indeksy”: zawsze sprawdzaj plan (explain), zamiast zakładać. Ten test podsłuchuje KAŻDE zdanie SQL,
// które aplikacja wykonuje w typowych scenariuszach (sklep, płatność, punkty, lista oczekujących, partnerzy,
// outbox), i dla każdego pyta D1 o plan (EXPLAIN QUERY PLAN, odpowiednik explain("executionStats") z MongoDB).
// Zasada: żadne gorące zapytanie nie czyta całej dużej tabeli (SCAN zamiast SEARCH … USING INDEX) i nie sortuje
// w pamięci (USE TEMP B-TREE). Wyjątki są wypisane niżej z powodem. Nowe zapytanie bez indeksu = czerwony test.

import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { przetworzOutbox } from "../../src/lib/domain/outbox";
import { przesunKolejke, stanZapisu, zapiszNaListe } from "../../src/lib/domain/lista-oczekujacych";
import { Pomiar } from "../../src/lib/http/pomiar";
import { obsluzListeSeansow, obsluzSzczegolySeansu } from "../../src/lib/http/trasy";
import { wyslijZdarzeniaPartnerow } from "../../src/lib/partnerzy/dostarczanie";
import { wyczyscPamiecKluczy, uwierzytelnij } from "../../src/lib/partnerzy/klucze";
import { listaDlaPartnera, potwierdzSprzedaz, rezerwujDlaPartnera, stanDlaPartnera } from "../../src/lib/partnerzy/uslugi";
import { zarejestrujWebhook } from "../../src/lib/partnerzy/webhooki";
import { zalegleJobyPunktowKlienta } from "../../src/lib/db/zapytania-punktow";
import { wyczyscHistorieRezerwacji, wyczyscInbox } from "../../src/lib/db/zapytania-platnosci";
import { wyczyscOutbox } from "../../src/lib/db/zapytania-outbox";
import { anonimizujPoSeansach, zwolnijWygasleRezerwacje } from "../../src/lib/db/zapytania-miejsca";
import {
  checkout,
  dodajPartnerow,
  KLUCZ_A,
  SEANS,
  saldo,
  stanRezerwacji,
  sztucznyMailer,
  sztuczneKonto,
  TTL_MS,
  uslugaPunktow,
  zadanieGet,
  zaleznosci,
  zaplac,
  zarezerwuj,
  zasiej,
} from "./pomocnicze";

/** D1, który zapisuje treść każdego przygotowanego zdania (także w batchach). */
function podsluch(db: D1Database, zdania: Set<string>): D1Database {
  return new Proxy(db, {
    get(cel, nazwa) {
      if (nazwa === "prepare") {
        return (sql: string) => {
          zdania.add(sql.replace(/\s+/g, " ").trim());
          return cel.prepare(sql);
        };
      }
      const wartosc = Reflect.get(cel, nazwa);
      return typeof wartosc === "function" ? wartosc.bind(cel) : wartosc;
    },
  });
}

const DUZE_TABELE = ["seats", "reservations", "outbox", "waitlist", "sagas", "inbox", "loyalty_accounts", "partners", "partner_webhooks"];

async function plan(sql: string): Promise<string[]> {
  // Plan nie zależy od wartości parametrów, ale D1 chce je dostać: wiążemy NULL-e.
  const liczba = Math.max(0, ...[...sql.matchAll(/\?(\d+)/g)].map((m) => Number(m[1])));
  const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .bind(...Array.from({ length: liczba }, () => null))
    .all<{ detail: string }>();
  return results.map((w) => w.detail);
}

const zdania = new Set<string>();

beforeAll(async () => {
  await zasiej();
  await dodajPartnerow();
  wyczyscPamiecKluczy();
  const db = podsluch(env.DB, zdania);
  const mailer = sztucznyMailer();
  const konto = sztuczneKonto();
  const z = zaleznosci({ db, maile: mailer, punkty: uslugaPunktow(konto) });

  // Sklep: repertuar, sala, rezerwacja, płatność z punktami, saldo.
  await obsluzListeSeansow(zadanieGet("/api/events"), () => z);
  await obsluzSzczegolySeansu(zadanieGet(`/api/events/${SEANS}`), () => z, SEANS);
  const r = await zarezerwuj(z, { seatId: "A1", email: "plan@example.com" }, { klucz: "plan-klucz-0001" });
  await zarezerwuj(z, { seatId: "A1", email: "plan@example.com" }, { klucz: "plan-klucz-0001" });
  await checkout(z, r.cialo.reservationId, { points: 100 });
  await zaplac(z, r.cialo.reservationId, { amount: 3100 });
  await stanRezerwacji(z, r.cialo.reservationId);
  await saldo(z, "plan@example.com");
  await zalegleJobyPunktowKlienta(db, "plan@example.com", z.zegar.teraz());

  // Lista oczekujących na sali testowej.
  const opcje = { teraz: z.zegar.teraz(), ttlMs: TTL_MS };
  await zarezerwuj(z, { eventId: "waitlist-test", seatId: "A1", email: "w1@example.com" });
  await zarezerwuj(z, { eventId: "waitlist-test", seatId: "A2", email: "w2@example.com" });
  const zapis = await zapiszNaListe(db, { eventId: "waitlist-test", email: "czeka@example.com", customerName: "Czeka Ktoś", adres: "https://kasa.test" }, opcje);
  await stanZapisu(db, zapis.zapis.waitlistId, opcje);

  // Partner: klucz, rezerwacja z kluczem, sprzedaż, stan, lista, adres, zdarzenia.
  const pomiar = new Pomiar();
  const partner = await uwierzytelnij(z, new Request("https://kasa.test/", { headers: { authorization: `Bearer ${KLUCZ_A}` } }), pomiar);
  const k = { z, partner, pomiar, origin: "https://kasa.test" };
  await zarejestrujWebhook(k, "https://partner.example/hook");
  const p = await rezerwujDlaPartnera(k, { eventId: SEANS, seatId: "B1", customerName: "Klient Partnera", email: "kp@example.com" }, "api", "partner-klucz-01");
  await rezerwujDlaPartnera(k, { eventId: SEANS, seatId: "B1", customerName: "Klient Partnera", email: "kp@example.com" }, "api", "partner-klucz-01");
  await potwierdzSprzedaz(k, p.reservationId);
  await rezerwujDlaPartnera(k, { eventId: SEANS, seatId: "B2", customerName: "Klient Partnera", email: "kp2@example.com" }, "mcp");
  await stanDlaPartnera(k, p.reservationId);
  await listaDlaPartnera(k, {});
  await listaDlaPartnera(k, { limit: "1" }).then((s) => (s.nextCursor ? listaDlaPartnera(k, { limit: "1", cursor: s.nextCursor }) : null));

  // Czas mija: outbox (oba tory), kolejka, sprzątanie Crona.
  z.zegar.przewin(TTL_MS + 1000);
  await przesunKolejke(db, "waitlist-test", { teraz: z.zegar.teraz(), ttlMs: TTL_MS });
  await przetworzOutbox(db, { platnosci: z.platnosci, punkty: z.punkty, maile: mailer }, { zegar: z.zegar, limit: 30 });
  await wyslijZdarzeniaPartnerow(db, { zegar: z.zegar, wyslij: (async () => new Response(null, { status: 204 })) as typeof fetch });
  await zwolnijWygasleRezerwacje(db, z.zegar.teraz());
  await anonimizujPoSeansach(db, z.zegar.teraz());
  await wyczyscInbox(db, z.zegar.teraz());
  await wyczyscOutbox(db, z.zegar.teraz());
  await wyczyscHistorieRezerwacji(db, z.zegar.teraz());
});

/**
 * Świadome wyjątki: zapytanie (początek treści) → powód. Każdy inny SCAN dużej tabeli albo sortowanie w pamięci
 * (USE TEMP B-TREE) to błąd testu. Indeks to nie darmowe przyspieszenie (koszt każdego zapisu), więc zapytania
 * rzadkie albo na małych zbiorach go nie dostają.
 */
const WYJATKI: [RegExp, string][] = [
  [/^DELETE FROM outbox WHERE completedAt IS NOT NULL/, "Cron raz na dobę; indeks na completedAt spowalniałby każdy zapis do outboxu (tabela głównie do zapisu)"],
  [/^DELETE FROM reservations WHERE expiresAt </, "Cron raz na dobę; reservations to tabela głównie do zapisu"],
  [/^DELETE FROM sagas WHERE updatedAt </, "Cron raz na dobę"],
  [/^SELECT e\.id, e\.movie/, "repertuar: kilka wierszy w events, wynik w cache izolatu (5 s)"],
  [/^SELECT seatId FROM seats WHERE eventId = \?1 AND \(status = 'free'/, "sortuje najwyżej jedną salę (≤ 80 wierszy wybranych indeksem po eventId)"],
  [/^UPDATE seats SET customerName = NULL, email = NULL, secretHash = NULL/, "retencja raz na dobę; SCAN dotyczy małej tabeli events"],
];

describe("plany zapytań (EXPLAIN QUERY PLAN, S02E02)", () => {
  it("scenariusze wykonały dziesiątki różnych zapytań (podsłuch działa)", () => {
    expect(zdania.size).toBeGreaterThan(60);
  });

  it("żadne gorące zapytanie nie czyta całej dużej tabeli ani nie sortuje w pamięci", async () => {
    const problemy: string[] = [];
    for (const sql of [...zdania].sort()) {
      if (/^(EXPLAIN|SELECT 1$)/.test(sql)) continue;
      const kroki = await plan(sql);
      const zle = kroki.filter(
        (k) => /USE TEMP B-TREE/.test(k) || DUZE_TABELE.some((t) => new RegExp(`^SCAN ${t}\\b`).test(k)) || /^SCAN (e|events)\b/.test(k),
      );
      if (zle.length > 0 && !WYJATKI.some(([wzor]) => wzor.test(sql))) problemy.push(`${sql.slice(0, 140)}\n    ${kroki.join("\n    ")}`);
    }
    expect(problemy.join("\n\n")).toBe("");
  });

  it("zapytania partnera idą indeksem: klucz, lista od najnowszej bez sortowania, Idempotency-Key, adresy", async () => {
    const znajdz = (poczatek: string) => [...zdania].find((s) => s.startsWith(poczatek))!;
    expect((await plan(znajdz("SELECT id, name FROM partners WHERE keyHash"))).join(" ")).toMatch(/SEARCH partners USING INDEX/);
    const lista = (await plan(znajdz("SELECT r.id, r.eventId, r.seatId, r.amount, r.expiresAt, r.createdAt, r.channel"))).join(" ");
    expect(lista).toMatch(/SEARCH r USING INDEX reservations_partner_idx \(partnerId=\?/);
    expect(lista).not.toMatch(/TEMP B-TREE/);
    expect((await plan(znajdz("SELECT id, eventId, seatId, amount, expiresAt, requestHash FROM reservations WHERE idemKey"))).join(" ")).toMatch(
      /USING INDEX reservations_idem_uq/,
    );
    const rozeslanie = (await plan(znajdz("INSERT OR IGNORE INTO outbox (id, task, input, visibleAt, createdAt) SELECT ?2 || ':' || w.id"))).join(" ");
    expect(rozeslanie).toMatch(/USING (COVERING )?INDEX partner_webhooks_aktywne_idx/);
  });

  it("wyjątki są nadal potrzebne (każdy pasuje do zapytania, które aplikacja wykonuje)", () => {
    for (const [wzor, powod] of WYJATKI) expect([...zdania].some((s) => wzor.test(s)), powod).toBe(true);
  });
});
