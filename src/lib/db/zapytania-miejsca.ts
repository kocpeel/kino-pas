// Warunkowe zapisy na tabeli `seats`. Poprawność przy równoległych żądaniach wynika
// z tego, że każdy zapis to JEDNO zdanie UPDATE z warunkiem na stanie: D1 (SQLite)
// wykonuje je atomowo, a o sukcesie mówi `meta.changes`, bez osobnego „sprawdź, potem zapisz".
// Zapis biletu po płatności jest w zapytania-platnosci.ts.

import type { StatusMiejsca } from "../domain/typy";

export interface ParametryRezerwacji {
  eventId: string;
  seatId: string;
  reservationId: string;
  expiresAt: number;
  customerName: string;
  email: string;
  idempotencyKey: string | null;
  teraz: number;
  /** 0 wyłącza limit aktywnych rezerwacji na e-mail. */
  limitNaEmail: number;
  /** Etap V: rezerwacja partnera (API albo asystent AI przez MCP). Brak = rezerwacja sklepu. */
  partner?: PartnerRezerwacji | undefined;
}

export interface PartnerRezerwacji {
  partnerId: string;
  channel: "api" | "mcp";
  /** Idempotency-Key w przestrzeni partnera (`partner/<id>/<klucz>`) i skrót danych pierwszego żądania. */
  idemKey: string | null;
  requestHash: string | null;
}

/** Job, który w chwili `expiresAt` sprawdza, czy rezerwacja partnera wygasła bez sprzedaży (zdarzenie reservation.expired). */
export const TASK_WYGASNIECIE_PARTNERA = "partner-wygasniecie";

// ?6 = teraz. Fotel jest do wzięcia, gdy jest wolny albo jego rezerwacja wygasła (leniwe wygasanie).
// Podzapytanie z limitem na e-mail jest częścią tego samego zdania, więc jest atomowe razem z resztą.
const SQL_REZERWACJA = `
UPDATE seats
   SET status = 'reserved',
       reservationId = ?1,
       expiresAt = ?2,
       customerName = ?3,
       email = ?4,
       idempotencyKey = ?5,
       code = NULL,
       secretHash = NULL,
       version = version + 1,
       updatedAt = ?6
 WHERE eventId = ?7
   AND seatId = ?8
   AND (status = 'free' OR (status = 'reserved' AND expiresAt <= ?6))
   AND (?9 = 0 OR (SELECT COUNT(*) FROM seats
                    WHERE email = ?4 AND status = 'reserved' AND expiresAt > ?6) < ?9)`;

// Wpis do historii powstaje tylko, gdy UPDATE wyżej ustawił to reservationId. Stąd też kwota:
// cena wydarzenia z tej chwili, zapisana raz i niezmienna. Etap V: partner, kanał i klucz idempotencji partnera
// (NULL dla rezerwacji sklepu).
const SQL_WPIS_REZERWACJI = `
INSERT INTO reservations (id, eventId, seatId, amount, expiresAt, createdAt, partnerId, channel, idemKey, requestHash)
SELECT s.reservationId, s.eventId, s.seatId, e.price, s.expiresAt, ?2, ?3, ?4, ?5, ?6
  FROM seats s JOIN events e ON e.id = s.eventId
 WHERE s.reservationId = ?1
RETURNING amount`;

// Etap V, karta B: w tej samej transakcji co rezerwacja partnera powstaje job na chwilę jej wygaśnięcia. Budzik
// outboxu wykona go w tej sekundzie i, jeśli nikt jej nie kupił, roześle partnerowi reservation.expired.
// Wygasanie jest leniwe (nikt nie zapisuje „wygasła”), więc bez tego joba karta B nie miałaby skąd się dowiedzieć.
const SQL_JOB_WYGASNIECIA = `
INSERT OR IGNORE INTO outbox (id, task, input, visibleAt, createdAt)
SELECT ?2 || ':' || r.id, ?2, json_object('reservationId', r.id), r.expiresAt, ?3
  FROM reservations r
 WHERE r.id = ?1 AND r.partnerId IS NOT NULL`;

/** Zwraca kwotę zapisanej rezerwacji albo null, gdy fotel nie był do wzięcia. */
export async function zarezerwujMiejsce(db: D1Database, p: ParametryRezerwacji): Promise<number | null> {
  const partner = p.partner;
  const [fotel, wpis] = await db.batch([
    db
      .prepare(SQL_REZERWACJA)
      .bind(
        p.reservationId,
        p.expiresAt,
        p.customerName,
        p.email,
        p.idempotencyKey,
        p.teraz,
        p.eventId,
        p.seatId,
        p.limitNaEmail,
      ),
    db
      .prepare(SQL_WPIS_REZERWACJI)
      .bind(
        p.reservationId,
        p.teraz,
        partner?.partnerId ?? null,
        partner?.channel ?? null,
        partner?.idemKey ?? null,
        partner?.requestHash ?? null,
      ),
    ...(partner ? [db.prepare(SQL_JOB_WYGASNIECIA).bind(p.reservationId, TASK_WYGASNIECIE_PARTNERA, p.teraz)] : []),
  ]);
  if (fotel?.meta.changes !== 1) return null;
  return (wpis?.results[0] as { amount: number } | undefined)?.amount ?? null;
}

// Sprzątanie (Cron). Czyści też dane osobowe wygasłych rezerwacji.
const SQL_SPRZATANIE = `
UPDATE seats
   SET status = 'free',
       reservationId = NULL,
       expiresAt = NULL,
       customerName = NULL,
       email = NULL,
       idempotencyKey = NULL,
       code = NULL,
       secretHash = NULL,
       version = version + 1,
       updatedAt = ?1
 WHERE status = 'reserved'
   AND expiresAt <= ?1`;

export async function zwolnijWygasleRezerwacje(db: D1Database, teraz: number): Promise<number> {
  const wynik = await db.prepare(SQL_SPRZATANIE).bind(teraz).run();
  return wynik.meta.changes;
}

// Retencja danych osobowych: po seansie (z zapasem na reklamacje) kupione miejsca tracą imię, e-mail,
// skrót sekretu i klucz idempotencji. Zostają status i kod biletu (nie są danymi osobowymi), więc
// sala i rozliczenia się nie zmieniają. `version`/`updatedAt` bez zmian: stan sali jest ten sam.
// `startsAt` to ISO 8601, porównujemy jako czas, nie jako tekst.
const SQL_RETENCJA = `
UPDATE seats
   SET customerName = NULL,
       email = NULL,
       secretHash = NULL,
       idempotencyKey = NULL
 WHERE status = 'purchased'
   AND (customerName IS NOT NULL OR email IS NOT NULL OR secretHash IS NOT NULL OR idempotencyKey IS NOT NULL)
   AND eventId IN (SELECT id FROM events WHERE CAST(strftime('%s', startsAt) AS INTEGER) * 1000 <= ?1)`;

/** Anonimizuje kupione miejsca seansów, które zaczęły się najpóźniej w chwili `granica` (epoch ms). */
export async function anonimizujPoSeansach(db: D1Database, granica: number): Promise<number> {
  const wynik = await db.prepare(SQL_RETENCJA).bind(granica).run();
  return wynik.meta.changes;
}

// ——— Odczyty pomocnicze. Służą do odpowiedzi idempotentnych i doboru komunikatu,
// nigdy do decyzji, czy wolno zapisać. ———

export interface WierszPoKluczu {
  eventId: string;
  seatId: string;
  email: string | null;
  status: StatusMiejsca;
  reservationId: string | null;
  expiresAt: number | null;
  amount: number | null;
}

export async function znajdzPoKluczuIdempotencji(db: D1Database, klucz: string): Promise<WierszPoKluczu | null> {
  return db
    .prepare(
      `SELECT s.eventId, s.seatId, s.email, s.status, s.reservationId, s.expiresAt, r.amount
         FROM seats s LEFT JOIN reservations r ON r.id = s.reservationId
        WHERE s.idempotencyKey = ?1`,
    )
    .bind(klucz)
    .first<WierszPoKluczu>();
}

export interface StanMiejsca {
  status: StatusMiejsca;
  expiresAt: number | null;
  reservationId: string | null;
  customerName: string | null;
  email: string | null;
  amount: number | null;
  /** Etap V: czyja to rezerwacja (null = sklepu). Powtórka żądania oddaje tylko własną rezerwację. */
  partnerId: string | null;
}

export async function stanMiejsca(db: D1Database, eventId: string, seatId: string): Promise<StanMiejsca | null> {
  return db
    .prepare(
      `SELECT s.status, s.expiresAt, s.reservationId, s.customerName, s.email, r.amount, r.partnerId
         FROM seats s LEFT JOIN reservations r ON r.id = s.reservationId
        WHERE s.eventId = ?1 AND s.seatId = ?2`,
    )
    .bind(eventId, seatId)
    .first<StanMiejsca>();
}

export interface AktywneRezerwacje {
  liczba: number;
  najwczesniejWygasa: number | null;
}

export async function aktywneRezerwacjeEmaila(db: D1Database, email: string, teraz: number): Promise<AktywneRezerwacje> {
  const wiersz = await db
    .prepare(
      `SELECT COUNT(*) AS liczba, MIN(expiresAt) AS najwczesniejWygasa
         FROM seats WHERE email = ?1 AND status = 'reserved' AND expiresAt > ?2`,
    )
    .bind(email, teraz)
    .first<AktywneRezerwacje>();
  return wiersz ?? { liczba: 0, najwczesniejWygasa: null };
}

export type KolumnaUnikalna = "reservationId" | "code" | "idempotencyKey";

/** Rozpoznaje naruszenie indeksu unikalnego w błędzie D1 (np. równoległe użycie tego samego klucza). */
export function naruszonaUnikalnosc(blad: unknown): KolumnaUnikalna | null {
  const tresc = blad instanceof Error ? `${blad.message} ${String(blad.cause ?? "")}` : String(blad);
  const dopasowanie = /UNIQUE constraint failed: seats\.(reservationId|code|idempotencyKey)/.exec(tresc);
  return (dopasowanie?.[1] as KolumnaUnikalna | undefined) ?? null;
}
