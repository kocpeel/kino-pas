// Etap V, karta A: endpointy partnera pod /api/partner/v1. Każdy przechodzi przez ten sam wrapper:
// klucz (401) → limit klucza 60/min (429) → handler → odpowiedź. Błędy mają kształt z kontraktu etapu V:
// { error: { code, message } } (publiczne API sklepu zostaje przy { error, message }, z którego korzysta UI).
// Każda odpowiedź niesie Server-Timing (pomiar etapów, S02E01) i X-RateLimit-* (partner wie, ile mu zostało).

import { BladKonfiguracji } from "../config";
import { BladDomenowy, czyBladDomenowy } from "../domain/bledy";
import { uwierzytelnij } from "../partnerzy/klucze";
import { listaDlaPartnera, potwierdzSprzedaz, rezerwujDlaPartnera, stanDlaPartnera, type KontekstPartnera } from "../partnerzy/uslugi";
import { wylaczWebhookPartnera, zarejestrujWebhook } from "../partnerzy/webhooki";
import { sprawdzLimitPartnera } from "../resilience/limit-zapytan";
import type { DostawcaZaleznosci } from "./obsluga-trasy";
import { pobierzRepertuar, pobierzSzczegoly } from "./odczyty";
import { jsonZEtagiem } from "./odpowiedzi";
import { Pomiar, zNaglowkami } from "./pomiar";
import { przesunKolejkeLeniwie } from "./trasy";
import { czytajObiektJson, kluczIdempotencji } from "./walidacja";

export interface CialoBleduPartnera {
  error: { code: string; message: string; details?: Record<string, string> };
}

const BEZ_CACHE = { "Cache-Control": "no-store" };

export function jsonPartnera(dane: unknown, status = 200, naglowki: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(dane), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...BEZ_CACHE, ...naglowki },
  });
}

/** Jedyne mapowanie błędów partnera na odpowiedź (te same kody i statusy co w sklepie, inny kształt ciała). */
export function odpowiedzBleduPartnera(blad: unknown): Response {
  if (czyBladDomenowy(blad)) {
    const cialo: CialoBleduPartnera = { error: { code: blad.kod, message: blad.message } };
    if (blad.szczegoly && Object.keys(blad.szczegoly).length > 0) cialo.error.details = blad.szczegoly;
    const naglowki: Record<string, string> = {};
    const ponowZaS = blad.ponowZaS ?? (blad.status === 503 ? 2 : undefined);
    if (ponowZaS !== undefined) naglowki["Retry-After"] = String(ponowZaS);
    if (blad.status === 401) naglowki["WWW-Authenticate"] = 'Bearer realm="kasa-kino", error="invalid_token"';
    return jsonPartnera(cialo, blad.status, naglowki);
  }
  if (blad instanceof BladKonfiguracji) {
    console.error("Błąd konfiguracji:", blad.message);
    return jsonPartnera({ error: { code: "server_misconfigured", message: "Błąd konfiguracji serwera." } } satisfies CialoBleduPartnera, 500);
  }
  console.error("Nieoczekiwany błąd (partner):", blad);
  return jsonPartnera({ error: { code: "internal_error", message: "Wystąpił nieoczekiwany błąd." } } satisfies CialoBleduPartnera, 500);
}

export type HandlerPartnera = (k: KontekstPartnera) => Promise<Response>;

/**
 * Wrapper każdego żądania partnera (API i MCP). Żądanie bez poprawnego klucza nie liczy się do niczyjego limitu;
 * z kluczem liczy się każde, także zakończone odmową 4xx (limit chroni nas, a nie tylko udane zapisy).
 */
export async function obsluzZadaniePartnera(zadanie: Request, dostawca: DostawcaZaleznosci, handler: HandlerPartnera): Promise<Response> {
  const pomiar = new Pomiar();
  const naglowki: Record<string, string> = {};
  let odpowiedz: Response;
  try {
    const z = dostawca();
    const partner = await uwierzytelnij(z, zadanie, pomiar);
    const limit = z.konfiguracja.limitZapytanPartnera;
    if (limit > 0) naglowki["X-RateLimit-Limit"] = String(limit);
    try {
      const { pozostalo } = await pomiar.zmierz("limit", () =>
        sprawdzLimitPartnera(z.limitery.partner, partner.id, z.konfiguracja.timeoutLimiteraMs),
      );
      if (pozostalo !== undefined) naglowki["X-RateLimit-Remaining"] = String(pozostalo);
    } catch (blad) {
      if (limit > 0) naglowki["X-RateLimit-Remaining"] = "0";
      throw blad;
    }
    odpowiedz = await handler({ z, partner, pomiar, origin: new URL(zadanie.url).origin });
  } catch (blad) {
    odpowiedz = odpowiedzBleduPartnera(blad);
  }
  return zNaglowkami(odpowiedz, { ...naglowki, "Server-Timing": pomiar.naglowek() });
}

// ——— Endpointy ———

/** GET /api/partner/v1/events: to samo co publiczne GET /api/events (z ETagiem). */
export function obsluzSeansePartnera(zadanie: Request, dostawca: DostawcaZaleznosci): Promise<Response> {
  return obsluzZadaniePartnera(zadanie, dostawca, async ({ z, pomiar }) => {
    const wynik = await pomiar.zmierz("db", () => pobierzRepertuar(z), "repertuar");
    // Odpowiedź dla konkretnego klucza: wspólne cache (CDN) jej nie trzymają.
    const naglowki: Record<string, string> = { "Cache-Control": "private, no-cache" };
    if (wynik.nieaktualne) Object.assign(naglowki, { "X-Data-Stale": "true", "X-Data-Age": String(Math.round(wynik.wiekMs / 1000)) });
    return jsonZEtagiem(zadanie, wynik.dane, naglowki);
  });
}

/** GET /api/partner/v1/events/:id: to samo co publiczne GET /api/events/:id (kolejka listy oczekujących też). */
export function obsluzSeansPartnera(zadanie: Request, dostawca: DostawcaZaleznosci, eventId: string): Promise<Response> {
  return obsluzZadaniePartnera(zadanie, dostawca, async ({ z, pomiar }) => {
    await pomiar.zmierz("kolejka", () => przesunKolejkeLeniwie(z, eventId));
    const wynik = await pomiar.zmierz("db", () => pobierzSzczegoly(z, eventId), "sala");
    const naglowki: Record<string, string> = { "Cache-Control": "private, no-cache" };
    if (wynik.nieaktualne) naglowki["X-Data-Stale"] = "true";
    return jsonZEtagiem(zadanie, wynik.dane, naglowki);
  });
}

/** POST /api/partner/v1/reservations { eventId, seatId, customerName, email } → 201 { reservationId, expiresAt }. */
export function obsluzRezerwacjePartnera(zadanie: Request, dostawca: DostawcaZaleznosci): Promise<Response> {
  return obsluzZadaniePartnera(zadanie, dostawca, async (k) => {
    const klucz = kluczIdempotencji(zadanie);
    const cialo = await czytajObiektJson(zadanie);
    const wynik = await rezerwujDlaPartnera(k, cialo, "api", klucz);
    return jsonPartnera(
      { reservationId: wynik.reservationId, expiresAt: wynik.expiresAt },
      201,
      wynik.powtorka ? { "Idempotent-Replayed": "true" } : {},
    );
  });
}

/** GET /api/partner/v1/reservations/:id → { status, expiresAt, code? } (tylko rezerwacje tego klucza). */
export function obsluzStanRezerwacjiPartnera(zadanie: Request, dostawca: DostawcaZaleznosci, reservationId: string): Promise<Response> {
  return obsluzZadaniePartnera(zadanie, dostawca, async (k) => {
    const { status, expiresAt, code } = await stanDlaPartnera(k, reservationId);
    return jsonPartnera({ status, expiresAt, ...(code ? { code } : {}) });
  });
}

/** GET /api/partner/v1/reservations?limit=&cursor= → { data, nextCursor } (rezerwacje tego klucza, od najnowszej). */
export function obsluzListeRezerwacjiPartnera(zadanie: Request, dostawca: DostawcaZaleznosci): Promise<Response> {
  return obsluzZadaniePartnera(zadanie, dostawca, async (k) => {
    const parametry = new URL(zadanie.url).searchParams;
    return jsonPartnera(await listaDlaPartnera(k, { limit: parametry.get("limit"), cursor: parametry.get("cursor") }));
  });
}

/** POST /api/partner/v1/reservations/:id/confirm → 200 { code }; 410 po wygaśnięciu. */
export function obsluzPotwierdzeniePartnera(zadanie: Request, dostawca: DostawcaZaleznosci, reservationId: string): Promise<Response> {
  return obsluzZadaniePartnera(zadanie, dostawca, async (k) => jsonPartnera(await potwierdzSprzedaz(k, reservationId)));
}

/** POST /api/partner/v1/webhooks { url } → 201 { webhookId, secret } (200, gdy ten adres już był zarejestrowany). */
export function obsluzRejestracjeWebhooka(zadanie: Request, dostawca: DostawcaZaleznosci): Promise<Response> {
  return obsluzZadaniePartnera(zadanie, dostawca, async (k) => {
    const cialo = await czytajObiektJson(zadanie);
    const w = await zarejestrujWebhook(k, cialo.url);
    return jsonPartnera({ webhookId: w.webhookId, secret: w.secret }, w.nowy ? 201 : 200);
  });
}

/** DELETE /api/partner/v1/webhooks/:id → 200 { webhookId, status: "disabled" }. */
export function obsluzUsuniecieWebhooka(zadanie: Request, dostawca: DostawcaZaleznosci, webhookId: string): Promise<Response> {
  return obsluzZadaniePartnera(zadanie, dostawca, async (k) => jsonPartnera(await wylaczWebhookPartnera(k, webhookId)));
}

/** Każda inna ścieżka pod /api/partner/v1: 404 w kształcie partnera (po kluczu, żeby nie zdradzać API bez klucza). */
export function obsluzNieznanaSciezkePartnera(zadanie: Request, dostawca: DostawcaZaleznosci): Promise<Response> {
  return obsluzZadaniePartnera(zadanie, dostawca, async () => {
    throw new BladDomenowy("NIE_ZNALEZIONO", { komunikat: "Nie ma takiego endpointu. Zobacz /docs." });
  });
}

