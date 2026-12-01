// Etap V, karty A i B: API partnera i zdarzenia na jego adres, na prawdziwym D1 w workerd.
// Kontrakt: /api/partner/v1 z kluczem w `Authorization: Bearer`, odmowy { error: { code, message } },
// partner widzi tylko swoje rezerwacje, sprzedaż bez płatności, zdarzenia ticket.purchased i reservation.expired
// podpisane HMAC-SHA256 z „X-Timestamp.ciało”.

import { env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { przetworzOutbox } from "../../src/lib/domain/outbox";
import { podpiszZdarzenie } from "../../src/lib/domain/zdarzenia-partnera";
import { obsluzListeSeansow, obsluzSzczegolySeansu } from "../../src/lib/http/trasy";
import {
  obsluzListeRezerwacjiPartnera,
  obsluzNieznanaSciezkePartnera,
  obsluzPotwierdzeniePartnera,
  obsluzRejestracjeWebhooka,
  obsluzRezerwacjePartnera,
  obsluzSeansePartnera,
  obsluzSeansPartnera,
  obsluzStanRezerwacjiPartnera,
  obsluzUsuniecieWebhooka,
} from "../../src/lib/http/trasy-partnera";
import { wyczyscPamiecKluczy } from "../../src/lib/partnerzy/klucze";
import { wyslijZdarzeniaPartnerow } from "../../src/lib/partnerzy/dostarczanie";
import type { Zaleznosci } from "../../src/lib/zaleznosci";
import {
  checkout,
  dodajPartnerow,
  KLUCZ_A,
  KLUCZ_B,
  SEANS,
  stanRezerwacji,
  TTL_MS,
  zadanieGet,
  zaleznosci,
  zaplac,
  zarezerwuj as zarezerwujWSklepie,
  zasiej,
} from "./pomocnicze";

interface Odpowiedz<T = Record<string, unknown>> {
  status: number;
  cialo: T;
  naglowki: Headers;
}

type CialoPartnera = Record<string, unknown> & { error?: { code: string; message: string; details?: Record<string, string> } };

/** Mały router jak w worker-testowy.ts, ale z zależnościami testu (zegar testowy). */
async function partner(
  z: Zaleznosci,
  metoda: string,
  sciezka: string,
  o: { klucz?: string | null; cialo?: unknown; naglowki?: Record<string, string> } = {},
): Promise<Odpowiedz<CialoPartnera>> {
  const naglowki: Record<string, string> = { ...o.naglowki };
  const klucz = o.klucz === undefined ? KLUCZ_A : o.klucz;
  if (klucz) naglowki.authorization = `Bearer ${klucz}`;
  if (o.cialo !== undefined) naglowki["content-type"] = "application/json";
  const zadanie = new Request(`https://kasa.test/api/partner/v1${sciezka}`, {
    method: metoda,
    headers: naglowki,
    ...(o.cialo !== undefined ? { body: JSON.stringify(o.cialo) } : {}),
  });
  const d = () => z;
  let m: RegExpMatchArray | null;
  let odp: Response;
  if (metoda === "GET" && sciezka === "/events") odp = await obsluzSeansePartnera(zadanie, d);
  else if (metoda === "GET" && (m = sciezka.match(/^\/events\/([^/]+)$/))) odp = await obsluzSeansPartnera(zadanie, d, m[1]!);
  else if (metoda === "POST" && sciezka === "/reservations") odp = await obsluzRezerwacjePartnera(zadanie, d);
  else if (metoda === "GET" && sciezka.startsWith("/reservations?")) odp = await obsluzListeRezerwacjiPartnera(zadanie, d);
  else if (metoda === "GET" && sciezka === "/reservations") odp = await obsluzListeRezerwacjiPartnera(zadanie, d);
  else if (metoda === "GET" && (m = sciezka.match(/^\/reservations\/([^/]+)$/))) odp = await obsluzStanRezerwacjiPartnera(zadanie, d, m[1]!);
  else if (metoda === "POST" && (m = sciezka.match(/^\/reservations\/([^/]+)\/confirm$/))) odp = await obsluzPotwierdzeniePartnera(zadanie, d, m[1]!);
  else if (metoda === "POST" && sciezka === "/webhooks") odp = await obsluzRejestracjeWebhooka(zadanie, d);
  else if (metoda === "DELETE" && (m = sciezka.match(/^\/webhooks\/([^/]+)$/))) odp = await obsluzUsuniecieWebhooka(zadanie, d, m[1]!);
  else odp = await obsluzNieznanaSciezkePartnera(zadanie, d);
  const tekst = await odp.text();
  return { status: odp.status, cialo: (tekst ? JSON.parse(tekst) : {}) as CialoPartnera, naglowki: odp.headers };
}

function rezerwacja(seatId: string, o: { email?: string; customerName?: string; eventId?: string } = {}) {
  return {
    eventId: o.eventId ?? SEANS,
    seatId,
    customerName: o.customerName ?? "Klient Partnera",
    email: o.email ?? `klient-${seatId.toLowerCase()}@example.com`,
  };
}

async function zarezerwujUPartnera(z: Zaleznosci, seatId: string, klucz = KLUCZ_A, naglowki: Record<string, string> = {}) {
  const odp = await partner(z, "POST", "/reservations", { klucz, cialo: rezerwacja(seatId), naglowki });
  expect(odp.status, JSON.stringify(odp.cialo)).toBe(201);
  return odp.cialo as { reservationId: string; expiresAt: number };
}

async function wierszRezerwacji(id: string) {
  return env.DB.prepare(`SELECT partnerId, channel, confirmedAt, idemKey FROM reservations WHERE id = ?1`)
    .bind(id)
    .first<{ partnerId: string | null; channel: string | null; confirmedAt: number | null; idemKey: string | null }>();
}

async function jobyZdarzen() {
  const { results } = await env.DB.prepare(`SELECT id, input, completedAt FROM outbox WHERE task = 'partner-zdarzenie' ORDER BY id`).all<{
    id: string;
    input: string;
    completedAt: number | null;
  }>();
  return results.map((w) => ({ ...w, dane: JSON.parse(w.input) as { webhookId: string; event: { id: string; type: string; createdAt: number; data: Record<string, unknown> } } }));
}

/** Sztuczny serwer partnera: zapisuje dostarczenia i odpowiada podanym statusem. */
function serwerPartnera(status = 200) {
  const odebrane: { url: string; naglowki: Headers; cialo: string }[] = [];
  const wyslij = (async (url: string | URL | Request, init?: RequestInit) => {
    odebrane.push({ url: String(url), naglowki: new Headers(init?.headers), cialo: String(init?.body) });
    return new Response(status === 204 ? null : "ok", { status });
  }) as typeof fetch;
  return { odebrane, wyslij, ustawStatus: (s: number) => (status = s) };
}

beforeEach(async () => {
  await zasiej();
  await dodajPartnerow();
  wyczyscPamiecKluczy();
});

describe("karta A: klucz w nagłówku Authorization", () => {
  it.each([
    ["bez nagłówka", null],
    ["zły klucz", "kp_test_zly_klucz_ktorego_nie_ma_000000000"],
    ["śmieci zamiast klucza", "a b c"],
  ])("%s → 401 { error: { code, message } } z WWW-Authenticate", async (_opis, klucz) => {
    const z = zaleznosci();
    const odp = await partner(z, "GET", "/events", { klucz });
    expect(odp.status).toBe(401);
    expect(odp.cialo.error?.code).toBe("unauthorized");
    expect(odp.cialo.error?.message).toBeTruthy();
    expect(odp.naglowki.get("www-authenticate")).toMatch(/^Bearer /);
  });

  it("schemat Bearer bez względu na wielkość liter, klucz wyłączony = 401", async () => {
    const z = zaleznosci();
    expect((await partner(z, "GET", "/events", { klucz: null, naglowki: { authorization: `bearer ${KLUCZ_A}` } })).status).toBe(200);
    await env.DB.prepare(`UPDATE partners SET disabledAt = 1 WHERE id = 'partner-b'`).run();
    expect((await partner(z, "GET", "/events", { klucz: KLUCZ_B })).status).toBe(401);
  });

  it("nieznana ścieżka pod /api/partner/v1 → 404 w kształcie partnera", async () => {
    const odp = await partner(zaleznosci(), "GET", "/nie-ma");
    expect(odp.status).toBe(404);
    expect(odp.cialo.error?.code).toBe("not_found");
  });

  it("Server-Timing mierzy etapy żądania (klucz, baza, całość)", async () => {
    const odp = await partner(zaleznosci(), "GET", "/events");
    const naglowek = odp.naglowki.get("server-timing") ?? "";
    expect(naglowek).toMatch(/auth;dur=[\d.]+/);
    expect(naglowek).toMatch(/db;dur=[\d.]+/);
    expect(naglowek).toMatch(/total;dur=[\d.]+/);
    // ASCII: przeglądarki odrzucają nagłówki spoza ASCII.
    expect(/^[\x20-\x7e]*$/.test(naglowek)).toBe(true);
  });
});

describe("karta A: wydarzenia to samo co publiczne API", () => {
  it("GET /events i GET /events/:id mają to samo ciało co /api/events i /api/events/:id", async () => {
    const z = zaleznosci();
    const publiczna = await (await obsluzListeSeansow(zadanieGet("/api/events"), () => z)).json();
    expect((await partner(z, "GET", "/events")).cialo).toEqual(publiczna);
    const sala = await (await obsluzSzczegolySeansu(zadanieGet(`/api/events/${SEANS}`), () => z, SEANS)).json();
    expect((await partner(z, "GET", `/events/${SEANS}`)).cialo).toEqual(sala);
    const brak = await partner(z, "GET", "/events/nie-ma-takiego");
    expect(brak.status).toBe(404);
    expect(brak.cialo.error?.code).toBe("not_found");
  });
});

describe("karta A: rezerwacja dla klienta partnera", () => {
  it("201 { reservationId, expiresAt }; w historii partner i kanał api; job wygaśnięcia na expiresAt", async () => {
    const z = zaleznosci();
    const odp = await partner(z, "POST", "/reservations", { cialo: rezerwacja("F7") });
    expect(odp.status).toBe(201);
    expect(Object.keys(odp.cialo).sort()).toEqual(["expiresAt", "reservationId"]);
    expect(odp.cialo.expiresAt).toBe(z.zegar.teraz() + TTL_MS);
    const id = odp.cialo.reservationId as string;
    expect(await wierszRezerwacji(id)).toMatchObject({ partnerId: "partner-a", channel: "api", confirmedAt: null });
    const job = await env.DB.prepare(`SELECT visibleAt FROM outbox WHERE id = ?1`).bind(`partner-wygasniecie:${id}`).first<{ visibleAt: number }>();
    expect(job?.visibleAt).toBe(odp.cialo.expiresAt);
    // Miejsce zajęte na publicznej mapie.
    expect((await partner(z, "GET", `/events/${SEANS}`)).cialo.takenSeats).toContain("F7");
  });

  it("złe dane → 400 z polami; nieistniejący seans albo fotel → 404; zajęty → 409; nic nie zapisane", async () => {
    const z = zaleznosci();
    const zle = await partner(z, "POST", "/reservations", { cialo: { eventId: SEANS, seatId: "F7", customerName: "", email: "nie-email" } });
    expect(zle.status).toBe(400);
    expect(zle.cialo.error?.code).toBe("invalid_input");
    expect(Object.keys(zle.cialo.error?.details ?? {}).sort()).toEqual(["customerName", "email"]);
    expect((await partner(z, "POST", "/reservations", { cialo: rezerwacja("F7", { eventId: "nie-ma-seansu" }) })).status).toBe(404);
    expect((await partner(z, "POST", "/reservations", { cialo: rezerwacja("Z99") })).status).toBe(400);
    const { n } = (await env.DB.prepare(`SELECT COUNT(*) AS n FROM reservations`).first<{ n: number }>())!;
    expect(n).toBe(0);
    await zarezerwujUPartnera(z, "F7");
    const zajete = await partner(z, "POST", "/reservations", { cialo: rezerwacja("F7", { email: "inny@example.com" }) });
    expect(zajete.status).toBe(409);
    expect(zajete.cialo.error?.code).toBe("seat_taken");
  });

  it("20 równoczesnych rezerwacji tego samego miejsca od różnych klientów: dokładnie jedna 201, reszta 409", async () => {
    const z = zaleznosci();
    const wyniki = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        partner(z, "POST", "/reservations", { klucz: i % 2 ? KLUCZ_B : KLUCZ_A, cialo: rezerwacja("C3", { email: `k${i}@example.com` }) }),
      ),
    );
    expect(wyniki.filter((w) => w.status === 201)).toHaveLength(1);
    expect(wyniki.filter((w) => w.status === 409)).toHaveLength(19);
  });

  it("Idempotency-Key jak w Stripe: po kolei i równolegle ta sama rezerwacja; inne dane → 422", async () => {
    const z = zaleznosci();
    const naglowki = { "idempotency-key": "zamowienie-0001" };
    const pierwsza = await partner(z, "POST", "/reservations", { cialo: rezerwacja("D4"), naglowki });
    const druga = await partner(z, "POST", "/reservations", { cialo: rezerwacja("D4"), naglowki });
    expect(pierwsza.status).toBe(201);
    expect(druga.status).toBe(201);
    expect(druga.cialo).toEqual(pierwsza.cialo);
    expect(druga.naglowki.get("idempotent-replayed")).toBe("true");

    const rownolegle = await Promise.all(
      Array.from({ length: 6 }, () => partner(z, "POST", "/reservations", { cialo: rezerwacja("D5"), naglowki: { "idempotency-key": "zamowienie-0002" } })),
    );
    expect(new Set(rownolegle.map((w) => w.cialo.reservationId)).size).toBe(1);
    expect(rownolegle.every((w) => w.status === 201)).toBe(true);

    const inne = await partner(z, "POST", "/reservations", { cialo: rezerwacja("D6"), naglowki });
    expect(inne.status).toBe(422);
    expect(inne.cialo.error?.code).toBe("idempotency_key_reused");
    const { n } = (await env.DB.prepare(`SELECT COUNT(*) AS n FROM reservations`).first<{ n: number }>())!;
    expect(n).toBe(2);
  });

  it("ten sam klucz u dwóch partnerów to dwie różne przestrzenie; powtórka po wygaśnięciu oddaje tę samą odpowiedź", async () => {
    const z = zaleznosci();
    const a = await partner(z, "POST", "/reservations", { cialo: rezerwacja("E1"), naglowki: { "idempotency-key": "wspolny-klucz-1" } });
    const b = await partner(z, "POST", "/reservations", { klucz: KLUCZ_B, cialo: rezerwacja("E2"), naglowki: { "idempotency-key": "wspolny-klucz-1" } });
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(b.cialo.reservationId).not.toBe(a.cialo.reservationId);
    z.zegar.przewin(TTL_MS + 1000);
    const powtorka = await partner(z, "POST", "/reservations", { cialo: rezerwacja("E1"), naglowki: { "idempotency-key": "wspolny-klucz-1" } });
    expect(powtorka.cialo).toEqual(a.cialo);
  });

  it("identyczne żądanie bez klucza oddaje rezerwację tylko temu samemu partnerowi", async () => {
    const z = zaleznosci();
    const a = await zarezerwujUPartnera(z, "G1");
    const ponownieA = await partner(z, "POST", "/reservations", { cialo: rezerwacja("G1") });
    expect(ponownieA.cialo.reservationId).toBe(a.reservationId);
    const b = await partner(z, "POST", "/reservations", { klucz: KLUCZ_B, cialo: rezerwacja("G1") });
    expect(b.status).toBe(409);
  });
});

describe("karta A: partner widzi tylko swoje rezerwacje", () => {
  it("GET /reservations/:id: własna → { status, expiresAt }; cudza, sklepu i nieistniejąca → 404; zły id → 400", async () => {
    const z = zaleznosci();
    const r = await zarezerwujUPartnera(z, "B2");
    const wlasna = await partner(z, "GET", `/reservations/${r.reservationId}`);
    expect(wlasna.status).toBe(200);
    expect(wlasna.cialo).toEqual({ status: "held", expiresAt: r.expiresAt });
    expect((await partner(z, "GET", `/reservations/${r.reservationId}`, { klucz: KLUCZ_B })).status).toBe(404);
    const sklep = await zarezerwujWSklepie(z, { seatId: "B3" });
    expect((await partner(z, "GET", `/reservations/${sklep.cialo.reservationId}`)).status).toBe(404);
    expect((await partner(z, "GET", `/reservations/${crypto.randomUUID()}`)).status).toBe(404);
    expect((await partner(z, "GET", "/reservations/abc")).status).toBe(400);
  });

  it("lista: tylko własne, od najnowszej, stronicowana kursorem", async () => {
    const z = zaleznosci();
    const moje: string[] = [];
    for (const seat of ["A1", "A2", "A3", "A4", "A5"]) {
      moje.push((await zarezerwujUPartnera(z, seat)).reservationId);
      z.zegar.przewin(1000);
    }
    await zarezerwujUPartnera(z, "A6", KLUCZ_B);
    const strona1 = await partner(z, "GET", "/reservations?limit=2");
    expect(strona1.status).toBe(200);
    const dane1 = strona1.cialo.data as { reservationId: string; status: string }[];
    expect(dane1.map((r) => r.reservationId)).toEqual([moje[4], moje[3]]);
    expect(dane1[0]?.status).toBe("held");
    const strona2 = await partner(z, "GET", `/reservations?limit=2&cursor=${strona1.cialo.nextCursor}`);
    const strona3 = await partner(z, "GET", `/reservations?limit=2&cursor=${strona2.cialo.nextCursor}`);
    expect((strona2.cialo.data as { reservationId: string }[]).map((r) => r.reservationId)).toEqual([moje[2], moje[1]]);
    expect((strona3.cialo.data as { reservationId: string }[]).map((r) => r.reservationId)).toEqual([moje[0]]);
    expect(strona3.cialo.nextCursor).toBeNull();
    expect((await partner(z, "GET", "/reservations?limit=500")).status).toBe(400);
    expect((await partner(z, "GET", "/reservations?cursor=zly")).status).toBe(400);
  });
});

describe("karta A: sprzedaż przez partnera (confirm)", () => {
  it("200 { code }; potem paid z tym samym kodem; powtórka oddaje ten sam kod; miejsce kupione w sklepie", async () => {
    const z = zaleznosci();
    const r = await zarezerwujUPartnera(z, "H1");
    const sprzedaz = await partner(z, "POST", `/reservations/${r.reservationId}/confirm`);
    expect(sprzedaz.status).toBe(200);
    expect(sprzedaz.cialo.code).toMatch(/^[0-9A-Z]{4}-[0-9A-Z]{4}$/);
    expect((await partner(z, "GET", `/reservations/${r.reservationId}`)).cialo).toEqual({
      status: "paid",
      expiresAt: r.expiresAt,
      code: sprzedaz.cialo.code,
    });
    expect((await partner(z, "POST", `/reservations/${r.reservationId}/confirm`)).cialo).toEqual({ code: sprzedaz.cialo.code });
    expect((await stanRezerwacji(z, r.reservationId)).cialo).toMatchObject({ status: "paid", code: sprzedaz.cialo.code });
    // Po expiresAt bilet zostaje biletem.
    z.zegar.przewin(TTL_MS * 3);
    expect((await partner(z, "GET", `/reservations/${r.reservationId}`)).cialo.status).toBe("paid");
    expect(await wierszRezerwacji(r.reservationId)).toMatchObject({ confirmedAt: expect.any(Number) });
  });

  it("równoległe potwierdzenia: jeden bilet, ten sam kod dla wszystkich i jedno zdarzenie ticket.purchased", async () => {
    const z = zaleznosci();
    await partner(z, "POST", "/webhooks", { cialo: { url: "https://partner-a.example/hook" } });
    const r = await zarezerwujUPartnera(z, "H2");
    const wyniki = await Promise.all(Array.from({ length: 5 }, () => partner(z, "POST", `/reservations/${r.reservationId}/confirm`)));
    expect(wyniki.every((w) => w.status === 200)).toBe(true);
    expect(new Set(wyniki.map((w) => w.cialo.code)).size).toBe(1);
    const joby = await jobyZdarzen();
    expect(joby).toHaveLength(1);
    expect(joby[0]?.dane.event.data.code).toBe(wyniki[0]?.cialo.code);
  });

  it("po wygaśnięciu → 410 i miejsce nie jest sprzedane; cudza → 404", async () => {
    const z = zaleznosci();
    const r = await zarezerwujUPartnera(z, "H3");
    expect((await partner(z, "POST", `/reservations/${r.reservationId}/confirm`, { klucz: KLUCZ_B })).status).toBe(404);
    z.zegar.przewin(TTL_MS);
    const po = await partner(z, "POST", `/reservations/${r.reservationId}/confirm`);
    expect(po.status).toBe(410);
    expect(po.cialo.error?.code).toBe("reservation_expired");
    expect((await partner(z, "GET", `/events/${SEANS}`)).cialo.takenSeats).not.toContain("H3");
  });

  it("rezerwacji z API nie da się opłacić w sklepie (409 partner_sale), a płatności przez Stripe nie ma", async () => {
    const z = zaleznosci();
    const r = await zarezerwujUPartnera(z, "H4");
    const odp = await checkout(z, r.reservationId);
    expect(odp.status).toBe(409);
    expect(odp.cialo.error).toBe("partner_sale");
  });
});

describe("karta B: adresy powiadomień", () => {
  it("POST → 201 { webhookId, secret }; ten sam adres → 200 ten sam; zły adres → 400; limit 5 → 409", async () => {
    const z = zaleznosci();
    const nowy = await partner(z, "POST", "/webhooks", { cialo: { url: "https://partner-a.example/hook" } });
    expect(nowy.status).toBe(201);
    expect(nowy.cialo.webhookId).toMatch(/^wh_/);
    expect(nowy.cialo.secret).toMatch(/^whsec_/);
    const znowu = await partner(z, "POST", "/webhooks", { cialo: { url: "https://partner-a.example/hook" } });
    expect(znowu.status).toBe(200);
    expect(znowu.cialo).toEqual(nowy.cialo);
    for (const url of ["http://partner-a.example/hook", "nie-adres", "https://user:haslo@x.example/", "https://kasa.test/api/x"]) {
      const odp = await partner(z, "POST", "/webhooks", { cialo: { url } });
      expect(odp.status, url).toBe(400);
      expect(odp.cialo.error?.code).toBe("invalid_input");
    }
    for (let i = 2; i <= 5; i++) expect((await partner(z, "POST", "/webhooks", { cialo: { url: `https://partner-a.example/hook${i}` } })).status).toBe(201);
    const szosty = await partner(z, "POST", "/webhooks", { cialo: { url: "https://partner-a.example/hook6" } });
    expect(szosty.status).toBe(409);
    expect(szosty.cialo.error?.code).toBe("too_many_webhooks");
  });

  it("DELETE wyłącza adres (200), cudzy i nieistniejący → 404, po wyłączeniu wolno dodać nowy", async () => {
    const z = zaleznosci();
    const w = await partner(z, "POST", "/webhooks", { cialo: { url: "https://partner-a.example/hook" } });
    const id = w.cialo.webhookId as string;
    expect((await partner(z, "DELETE", `/webhooks/${id}`, { klucz: KLUCZ_B })).status).toBe(404);
    expect((await partner(z, "DELETE", `/webhooks/wh_${crypto.randomUUID()}`)).status).toBe(404);
    const usun = await partner(z, "DELETE", `/webhooks/${id}`);
    expect(usun.status).toBe(200);
    expect(usun.cialo).toEqual({ webhookId: id, status: "disabled" });
    expect((await partner(z, "DELETE", `/webhooks/${id}`)).status).toBe(200);
    const ponownie = await partner(z, "POST", "/webhooks", { cialo: { url: "https://partner-a.example/hook" } });
    expect(ponownie.status).toBe(201);
    expect(ponownie.cialo.webhookId).not.toBe(id);
  });
});

describe("karta B: zdarzenia dla partnera", () => {
  async function zarejestruj(z: Zaleznosci, url = "https://partner-a.example/hook", klucz = KLUCZ_A) {
    const w = await partner(z, "POST", "/webhooks", { klucz, cialo: { url } });
    return w.cialo as { webhookId: string; secret: string };
  }

  it("confirm → ticket.purchased w transakcji z biletem, z poprawnym podpisem HMAC i nagłówkami", async () => {
    const z = zaleznosci();
    const w = await zarejestruj(z);
    await zarejestruj(z, "https://partner-b.example/hook", KLUCZ_B);
    const r = await zarezerwujUPartnera(z, "A8");
    const { cialo } = await partner(z, "POST", `/reservations/${r.reservationId}/confirm`);
    const joby = await jobyZdarzen();
    // Tylko adres partnera, który sprzedał; partner-b nic o tym nie wie.
    expect(joby).toHaveLength(1);
    expect(joby[0]?.dane.webhookId).toBe(w.webhookId);

    const serwer = serwerPartnera(200);
    const wynik = await wyslijZdarzeniaPartnerow(env.DB, { zegar: z.zegar, wyslij: serwer.wyslij });
    expect(wynik.dostarczone).toBe(1);
    const [dostawa] = serwer.odebrane;
    expect(dostawa?.url).toBe("https://partner-a.example/hook");
    const zdarzenie = JSON.parse(dostawa!.cialo) as { id: string; type: string; createdAt: number; data: Record<string, unknown> };
    expect(Object.keys(zdarzenie).sort()).toEqual(["createdAt", "data", "id", "type"]);
    expect(zdarzenie.type).toBe("ticket.purchased");
    expect(zdarzenie.id).toMatch(/^evt_[0-9a-f]{24}$/);
    expect(zdarzenie.data).toMatchObject({ reservationId: r.reservationId, eventId: SEANS, seatId: "A8", status: "paid", code: cialo.code, channel: "api" });
    const timestamp = dostawa!.naglowki.get("x-timestamp")!;
    expect(timestamp).toBe(String(Math.floor(z.zegar.teraz() / 1000)));
    expect(dostawa!.naglowki.get("x-signature")).toBe(await podpiszZdarzenie(w.secret, timestamp, dostawa!.cialo));
    expect(dostawa!.naglowki.get("content-type")).toBe("application/json");
    expect((await jobyZdarzen())[0]?.completedAt).not.toBeNull();
  });

  it("partner nie przyjął (5xx) → ponowienie z backoffem, a drugie dostarczenie ma to samo id zdarzenia", async () => {
    const z = zaleznosci();
    await zarejestruj(z);
    const r = await zarezerwujUPartnera(z, "B8");
    await partner(z, "POST", `/reservations/${r.reservationId}/confirm`);
    const serwer = serwerPartnera(503);
    expect((await wyslijZdarzeniaPartnerow(env.DB, { zegar: z.zegar, wyslij: serwer.wyslij })).ponowione).toBe(1);
    // Przed terminem ponowienia nikt go nie bierze.
    expect((await wyslijZdarzeniaPartnerow(env.DB, { zegar: z.zegar, wyslij: serwer.wyslij })).ponowione).toBe(0);
    z.zegar.przewin(61_000);
    serwer.ustawStatus(204);
    expect((await wyslijZdarzeniaPartnerow(env.DB, { zegar: z.zegar, wyslij: serwer.wyslij })).dostarczone).toBe(1);
    const [pierwsza, druga] = serwer.odebrane.map((o) => JSON.parse(o.cialo) as { id: string });
    expect(druga?.id).toBe(pierwsza?.id);
  });

  it("DELETE adresu: zaległe zdarzenia na niego już nie wychodzą", async () => {
    const z = zaleznosci();
    const w = await zarejestruj(z);
    const r = await zarezerwujUPartnera(z, "C8");
    await partner(z, "POST", `/reservations/${r.reservationId}/confirm`);
    await partner(z, "DELETE", `/webhooks/${w.webhookId}`);
    const serwer = serwerPartnera(200);
    const wynik = await wyslijZdarzeniaPartnerow(env.DB, { zegar: z.zegar, wyslij: serwer.wyslij });
    expect(wynik.pominiete).toBe(1);
    expect(serwer.odebrane).toHaveLength(0);
    // Nowa sprzedaż nie tworzy zdarzeń dla wyłączonego adresu.
    const r2 = await zarezerwujUPartnera(z, "D8");
    await partner(z, "POST", `/reservations/${r2.reservationId}/confirm`);
    expect((await jobyZdarzen()).filter((j) => j.completedAt === null)).toHaveLength(0);
  });

  it("reservation.expired: job wygaśnięcia w chwili expiresAt rozsyła zdarzenie (bez żadnego odczytu)", async () => {
    const z = zaleznosci();
    const w = await zarejestruj(z);
    const r = await zarezerwujUPartnera(z, "E8");
    // Przed expiresAt job nie jest gotowy.
    await przetworzOutbox(env.DB, {}, { zegar: z.zegar });
    expect(await jobyZdarzen()).toHaveLength(0);
    z.zegar.ustaw(r.expiresAt);
    await przetworzOutbox(env.DB, {}, { zegar: z.zegar });
    const serwer = serwerPartnera(200);
    await wyslijZdarzeniaPartnerow(env.DB, { zegar: z.zegar, wyslij: serwer.wyslij });
    expect(serwer.odebrane).toHaveLength(1);
    const zdarzenie = JSON.parse(serwer.odebrane[0]!.cialo) as { type: string; data: Record<string, unknown> };
    expect(zdarzenie.type).toBe("reservation.expired");
    expect(zdarzenie.data).toMatchObject({ reservationId: r.reservationId, status: "expired", expiresAt: r.expiresAt, seatId: "E8" });
    expect(zdarzenie.data.code).toBeUndefined();
    expect(serwer.odebrane[0]!.naglowki.get("x-signature")).toBe(
      await podpiszZdarzenie(w.secret, serwer.odebrane[0]!.naglowki.get("x-timestamp")!, serwer.odebrane[0]!.cialo),
    );
  });

  it("sprzedana rezerwacja nie wysyła reservation.expired; rezerwacja sklepu nie wysyła niczego", async () => {
    const z = zaleznosci();
    await zarejestruj(z);
    const r = await zarezerwujUPartnera(z, "F8");
    await partner(z, "POST", `/reservations/${r.reservationId}/confirm`);
    await zarezerwujWSklepie(z, { seatId: "G8" });
    z.zegar.przewin(TTL_MS + 1000);
    await przetworzOutbox(env.DB, {}, { zegar: z.zegar });
    const typy = (await jobyZdarzen()).map((j) => j.dane.event.type);
    expect(typy).toEqual(["ticket.purchased"]);
  });

  it("odczyt GET /reservations/:id po wygaśnięciu dokańcza zaległy job wygaśnięcia (bez budzika)", async () => {
    const z = zaleznosci();
    await zarejestruj(z);
    const r = await zarezerwujUPartnera(z, "H8");
    z.zegar.przewin(TTL_MS + 5000);
    const stan = await partner(z, "GET", `/reservations/${r.reservationId}`);
    expect(stan.cialo.status).toBe("expired");
    expect((await jobyZdarzen()).map((j) => j.dane.event.type)).toEqual(["reservation.expired"]);
  });

  it("asystent AI (kanał mcp): użytkownik płaci kartą → ticket.purchased; partner nie może potwierdzić (402)", async () => {
    const z = zaleznosci();
    await zarejestruj(z);
    const { rezerwujDlaPartnera } = await import("../../src/lib/partnerzy/uslugi");
    const { Pomiar } = await import("../../src/lib/http/pomiar");
    const k = { z, partner: { id: "partner-a", name: "Partner A" }, pomiar: new Pomiar(), origin: "https://kasa.test" };
    const r = await rezerwujDlaPartnera(k, rezerwacja("E9"), "mcp");
    const potw = await partner(z, "POST", `/reservations/${r.reservationId}/confirm`);
    expect(potw.status).toBe(402);
    expect(potw.cialo.error?.code).toBe("payment_required");
    expect((await checkout(z, r.reservationId)).status).toBe(200);
    expect((await zaplac(z, r.reservationId)).status).toBe(200);
    const joby = await jobyZdarzen();
    expect(joby.map((j) => j.dane.event.type)).toEqual(["ticket.purchased"]);
    expect(joby[0]?.dane.event.data).toMatchObject({ reservationId: r.reservationId, status: "paid", channel: "mcp" });
    expect((await partner(z, "GET", `/reservations/${r.reservationId}`)).cialo.status).toBe("paid");
  });

  it("wygaśnięcie rezerwacji z otwartą sesją płatności czeka na strażnika sesji", async () => {
    const z = zaleznosci();
    await zarejestruj(z);
    const { rezerwujDlaPartnera } = await import("../../src/lib/partnerzy/uslugi");
    const { Pomiar } = await import("../../src/lib/http/pomiar");
    const k = { z, partner: { id: "partner-a", name: "Partner A" }, pomiar: new Pomiar(), origin: "https://kasa.test" };
    const r = await rezerwujDlaPartnera(k, rezerwacja("F9"), "mcp");
    expect((await checkout(z, r.reservationId)).status).toBe(200);
    z.zegar.ustaw(r.expiresAt);
    // Jeden przebieg: strażnik wygasza sesję, a wygaśnięcie rozsyła zdarzenie, gdy strażnik skończy.
    await przetworzOutbox(env.DB, { platnosci: z.platnosci }, { zegar: z.zegar });
    z.zegar.przewin(2000);
    await przetworzOutbox(env.DB, { platnosci: z.platnosci }, { zegar: z.zegar });
    expect((await jobyZdarzen()).map((j) => j.dane.event.type)).toEqual(["reservation.expired"]);
  });
});

describe("karta A: limit 60 żądań na minutę na klucz (prawdziwy limiter w workerd)", () => {
  it("61. żądanie → 429 z Retry-After; drugi klucz działa dalej; nagłówki X-RateLimit-*", async () => {
    const fetchKluczem = (klucz: string) =>
      exports.default.fetch(new Request("https://kasa.test/api/partner/v1/events", { headers: { authorization: `Bearer ${klucz}` } }));
    const statusy: number[] = [];
    let ostatnia: Response | null = null;
    for (let i = 0; i < 61; i++) {
      ostatnia = await fetchKluczem(KLUCZ_A);
      statusy.push(ostatnia.status);
      if (i === 0) {
        expect(ostatnia.headers.get("x-ratelimit-limit")).toBe("60");
        expect(ostatnia.headers.get("x-ratelimit-remaining")).toBe("59");
      }
      await ostatnia.arrayBuffer();
    }
    expect(statusy.slice(0, 60).every((s) => s === 200)).toBe(true);
    expect(statusy[60]).toBe(429);
    expect(Number(ostatnia!.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect(ostatnia!.headers.get("x-ratelimit-remaining")).toBe("0");
    const cialo = (await fetchKluczem(KLUCZ_A).then((r) => r.json())) as CialoPartnera;
    expect(cialo.error?.code).toBe("rate_limited");
    expect((await fetchKluczem(KLUCZ_B)).status).toBe(200);
  });
});
