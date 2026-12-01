// Etap V: partnerzy w bazie. Klucze API (tylko skróty), rezerwacje partnera, sprzedaż bez płatności,
// adresy powiadomień i rozsyłanie zdarzeń do outboxu.
//
// Karta B (powiadomienia) nie pyta nikogo o sprzedaż ani wygaśnięcie: zdarzenie dla każdego aktywnego adresu
// partnera powstaje w outboksie W TEJ SAMEJ TRANSAKCJI co skutek, którego dotyczy (bilet z płatności, sprzedaż
// przez partnera, stwierdzone wygaśnięcie). Bilet bez zdarzenia albo zdarzenie bez biletu nie są możliwe.

export const TASK_ZDARZENIE_PARTNERA = "partner-zdarzenie";
/** Najwyżej tyle aktywnych adresów na partnera: każde zdarzenie idzie na każdy z nich. */
export const MAX_WEBHOOKOW_NA_PARTNERA = 5;

export interface Partner {
  id: string;
  name: string;
}

export async function partnerPoSkrocie(db: D1Database, keyHash: string): Promise<Partner | null> {
  return db.prepare(`SELECT id, name FROM partners WHERE keyHash = ?1 AND disabledAt IS NULL`).bind(keyHash).first<Partner>();
}

// ——— Zdarzenia do partnera ———

export type TypZdarzeniaPartnera = "ticket.purchased" | "reservation.expired";

export interface DaneZdarzeniaPartnera {
  reservationId: string;
  eventId: string;
  seatId: string;
  status: "paid" | "expired";
  expiresAt: number;
  amount: number;
  channel: "api" | "mcp";
  code?: string;
}

/** Zdarzenie dokładnie w kształcie z kontraktu: { id, type, createdAt, data }. */
export interface ZdarzeniePartnera {
  id: string;
  type: TypZdarzeniaPartnera;
  createdAt: number;
  data: DaneZdarzeniaPartnera;
}

/**
 * ID zdarzenia wynika z typu i rezerwacji, więc to samo zdarzenie ma to samo ID przy każdej próbie dostarczenia
 * i przy każdej powtórce transakcji: partner rozpoznaje duplikat po `id`, a outbox nie zapisze go drugi raz.
 */
export async function idZdarzeniaPartnera(type: TypZdarzeniaPartnera, reservationId: string): Promise<string> {
  const skrot = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${type}:${reservationId}`)));
  return `evt_${Array.from(skrot.slice(0, 12), (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/**
 * Warunki, przy których zdarzenie wolno zapisać, sprawdzane w tej samej transakcji co skutek (?1 = reservationId).
 * Dzięki nim zdanie można dołożyć do batcha „na wszelki wypadek”: gdy skutku nie ma, nie zapisze niczego.
 */
export const WARUNKI_ZDARZENIA = {
  /** Bilet dała TA płatność Stripe'a (?6 = paymentIntentId): rezerwacja z MCP opłacona przez użytkownika. */
  biletZPlatnosci: `EXISTS (SELECT 1 FROM reservations p WHERE p.id = ?1 AND p.paymentIntentId = ?6)`,
  /**
   * Partner sprzedał w TEJ transakcji (?6 = kod biletu z tej próby). Równoległe potwierdzenie, które przegrało, ma inny kod,
   * więc nie dopisze zdarzenia (np. dla adresu dodanego w międzyczasie).
   */
  sprzedazPartnera: `r.confirmedAt IS NOT NULL AND EXISTS (SELECT 1 FROM seats s WHERE s.reservationId = ?1 AND s.status = 'purchased' AND s.code = ?6)`,
  /** Wygasła bez sprzedaży: fotel nie należy do niej jako kupiony. */
  wygasla: `NOT EXISTS (SELECT 1 FROM seats s WHERE s.reservationId = ?1 AND s.status = 'purchased')`,
} as const;

// Jeden job na (zdarzenie, aktywny adres partnera). ID joba = adres + ID zdarzenia, więc powtórka nic nie dopisze.
// Adresy dodane później nie dostają starych zdarzeń, wyłączone (DELETE) już żadnych.
function sqlRozeslania(warunek: string): string {
  return `
INSERT OR IGNORE INTO outbox (id, task, input, visibleAt, createdAt)
SELECT ?2 || ':' || w.id || ':' || ?3, ?2, json_object('webhookId', w.id, 'event', json(?4)), ?5, ?5
  FROM reservations r
  JOIN partner_webhooks w ON w.partnerId = r.partnerId AND w.disabledAt IS NULL
 WHERE r.id = ?1 AND r.partnerId IS NOT NULL AND ${warunek}`;
}

export function zdanieRozeslijZdarzenie(
  db: D1Database,
  zdarzenie: ZdarzeniePartnera,
  warunek: keyof typeof WARUNKI_ZDARZENIA,
  teraz: number,
  /** ?6: paymentIntentId (biletZPlatnosci) albo kod biletu (sprzedazPartnera). */
  wiazanie: string | null = null,
): D1PreparedStatement {
  const parametry: unknown[] = [zdarzenie.data.reservationId, TASK_ZDARZENIE_PARTNERA, zdarzenie.id, JSON.stringify(zdarzenie), teraz];
  // ?6 występuje tylko w warunkach płatności i sprzedaży (D1 nie przyjmie parametru bez miejsca w zdaniu).
  if (warunek !== "wygasla") parametry.push(wiazanie);
  return db.prepare(sqlRozeslania(WARUNKI_ZDARZENIA[warunek])).bind(...parametry);
}

// ——— Sprzedaż przez partnera (karta A): bez Stripe'a, rozliczenie raz w miesiącu ———

// Fotel staje się biletem tylko, gdy nadal należy do tej rezerwacji i rezerwacja jest ważna. Po expiresAt 0 zmian,
// więc partner nie sprzeda miejsca, które wróciło do puli (i może mieć już innego właściciela).
const SQL_SPRZEDAJ_FOTEL = `
UPDATE seats
   SET status = 'purchased',
       code = ?2,
       expiresAt = NULL,
       secretHash = NULL,
       version = version + 1,
       updatedAt = ?3
 WHERE reservationId = ?1
   AND status = 'reserved'
   AND expiresAt > ?3
   AND EXISTS (SELECT 1 FROM reservations r
                WHERE r.id = ?1 AND r.partnerId = ?4 AND r.channel = 'api' AND r.confirmedAt IS NULL)`;

// paidAt = chwila sprzedaży; paymentIntentId zostaje NULL (nie było płatności przez Stripe).
const SQL_ZAPISZ_SPRZEDAZ = `
UPDATE reservations
   SET confirmedAt = ?2, paidAt = ?2
 WHERE id = ?1
   AND confirmedAt IS NULL
   AND EXISTS (SELECT 1 FROM seats WHERE reservationId = ?1 AND status = 'purchased' AND code = ?3)`;

export interface Sprzedaz {
  reservationId: string;
  partnerId: string;
  code: string;
  teraz: number;
  /** Zdarzenie ticket.purchased dla adresów partnera, zapisane w tej samej transakcji. */
  zdarzenie: ZdarzeniePartnera;
}

/** Bilet, zapis sprzedaży i zdarzenia dla partnera w JEDNEJ transakcji. Zwraca true, gdy ta transakcja sprzedała. */
export async function zapiszSprzedazPartnera(db: D1Database, s: Sprzedaz): Promise<boolean> {
  const [fotel] = await db.batch([
    db.prepare(SQL_SPRZEDAJ_FOTEL).bind(s.reservationId, s.code, s.teraz, s.partnerId),
    db.prepare(SQL_ZAPISZ_SPRZEDAZ).bind(s.reservationId, s.teraz, s.code),
    zdanieRozeslijZdarzenie(db, s.zdarzenie, "sprzedazPartnera", s.teraz, s.code),
    // Job wygaśnięcia nie jest już potrzebny: rezerwacja nie wygaśnie, bo jest biletem.
    db
      .prepare(`UPDATE outbox SET completedAt = ?2 WHERE id = 'partner-wygasniecie:' || ?1 AND completedAt IS NULL
                   AND EXISTS (SELECT 1 FROM reservations WHERE id = ?1 AND confirmedAt IS NOT NULL)`)
      .bind(s.reservationId, s.teraz),
  ]);
  return fotel?.meta.changes === 1;
}

// ——— Idempotency-Key partnera ———

export interface PoprzednieZadanie {
  id: string;
  eventId: string;
  seatId: string;
  amount: number;
  expiresAt: number;
  requestHash: string | null;
}

export async function rezerwacjaPoKluczu(db: D1Database, idemKey: string): Promise<PoprzednieZadanie | null> {
  return db
    .prepare(`SELECT id, eventId, seatId, amount, expiresAt, requestHash FROM reservations WHERE idemKey = ?1`)
    .bind(idemKey)
    .first<PoprzednieZadanie>();
}

// ——— Lista rezerwacji partnera (od najnowszej, stronicowana kluczem) ———

export interface WierszListy {
  id: string;
  eventId: string;
  seatId: string;
  amount: number;
  expiresAt: number;
  createdAt: number;
  channel: "api" | "mcp";
  seatStatus: "free" | "reserved" | "purchased" | null;
  code: string | null;
}

// ESR: partnerId (równość) → createdAt, id (sortowanie). Indeks reservations_partner_idx oddaje wiersze już
// w tej kolejności, więc baza czyta tylko `limit` wierszy i nie sortuje w pamięci (sprawdza to test planu).
// Kursor (createdAt, id) zamiast OFFSET: kolejna strona zaczyna się w indeksie od razu w tym miejscu.
const SQL_LISTA = `
SELECT r.id, r.eventId, r.seatId, r.amount, r.expiresAt, r.createdAt, r.channel,
       s.status AS seatStatus, s.code
  FROM reservations r
  LEFT JOIN seats s ON s.reservationId = r.id
 WHERE r.partnerId = ?1
   AND (?2 IS NULL OR r.createdAt < ?2 OR (r.createdAt = ?2 AND r.id < ?3))
 ORDER BY r.createdAt DESC, r.id DESC
 LIMIT ?4`;

export async function listaRezerwacjiPartnera(
  db: D1Database,
  partnerId: string,
  kursor: { createdAt: number; id: string } | null,
  limit: number,
): Promise<WierszListy[]> {
  const { results } = await db
    .prepare(SQL_LISTA)
    .bind(partnerId, kursor?.createdAt ?? null, kursor?.id ?? "", limit)
    .all<WierszListy>();
  return results;
}

// ——— Adresy powiadomień (karta B) ———

export interface WebhookPartnera {
  id: string;
  partnerId: string;
  url: string;
  secret: string;
  disabledAt: number | null;
}

export async function webhook(db: D1Database, id: string): Promise<WebhookPartnera | null> {
  return db.prepare(`SELECT id, partnerId, url, secret, disabledAt FROM partner_webhooks WHERE id = ?1`).bind(id).first<WebhookPartnera>();
}

export async function aktywnyWebhookPoAdresie(db: D1Database, partnerId: string, url: string): Promise<WebhookPartnera | null> {
  return db
    .prepare(`SELECT id, partnerId, url, secret, disabledAt FROM partner_webhooks WHERE partnerId = ?1 AND url = ?2 AND disabledAt IS NULL`)
    .bind(partnerId, url)
    .first<WebhookPartnera>();
}

/**
 * Nowy adres, jeśli partner ma mniej niż limit aktywnych i nie ma już tego samego. Sprawdzenie i zapis to jedno
 * zdanie, więc dwa równoległe żądania nie przekroczą limitu ani nie dodadzą tego samego adresu dwa razy.
 */
export async function dodajWebhook(
  db: D1Database,
  w: { id: string; partnerId: string; url: string; secret: string; teraz: number },
): Promise<boolean> {
  const wynik = await db
    .prepare(
      `INSERT INTO partner_webhooks (id, partnerId, url, secret, createdAt)
       SELECT ?1, ?2, ?3, ?4, ?5
        WHERE (SELECT COUNT(*) FROM partner_webhooks WHERE partnerId = ?2 AND disabledAt IS NULL) < ?6
          AND NOT EXISTS (SELECT 1 FROM partner_webhooks WHERE partnerId = ?2 AND url = ?3 AND disabledAt IS NULL)`,
    )
    .bind(w.id, w.partnerId, w.url, w.secret, w.teraz, MAX_WEBHOOKOW_NA_PARTNERA)
    .run();
  return wynik.meta.changes === 1;
}

/** Wyłącza adres partnera. Zdarzenia, które na niego czekają, nie zostaną już wysłane (sprawdza to wysyłka). */
export async function wylaczWebhook(db: D1Database, id: string, partnerId: string, teraz: number): Promise<WebhookPartnera | null> {
  await db
    .prepare(`UPDATE partner_webhooks SET disabledAt = ?3 WHERE id = ?1 AND partnerId = ?2 AND disabledAt IS NULL`)
    .bind(id, partnerId, teraz)
    .run();
  const w = await webhook(db, id);
  return w && w.partnerId === partnerId ? w : null;
}
