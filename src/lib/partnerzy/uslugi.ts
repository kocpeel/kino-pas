// Etap V: operacje partnera, wspólne dla API (karta A) i serwera MCP (karta C). Żadna z kart nie ma własnej
// logiki rezerwacji: obie wołają tych funkcji, a te tej samej `zarezerwuj` co sklep (etap I), z partnerem
// i kanałem zapisanym w historii. Dlatego wyścig o fotel, idempotencja, kolejka listy oczekujących i limity
// działają dla partnera dokładnie tak, jak w sklepie.

import { BladDomenowy } from "../domain/bledy";
import { statusRezerwacji } from "../domain/platnosc";
import { czyPoprawneIdRezerwacji, generujKodBiletu, walidujRezerwacje, zarezerwuj } from "../domain/rezerwacja";
import type { StatusRezerwacji } from "../domain/typy";
import { zdarzenieDlaPartnera } from "../domain/zdarzenia-partnera";
import { TASK_WYGASNIECIE_PARTNERA } from "../db/zapytania-miejsca";
import {
  listaRezerwacjiPartnera,
  rezerwacjaPoKluczu,
  zapiszSprzedazPartnera,
  type Partner,
  type WierszListy,
} from "../db/zapytania-partnerow";
import { czyKolizjaKodu, znajdzRezerwacje, type WierszRezerwacji } from "../db/zapytania-platnosci";
import { wPuli } from "../http/obsluga-trasy";
import { uniewaznijPoZapisie } from "../http/odczyty";
import { dokonczTeraz, ruszOutbox } from "../http/outbox-z-zadania";
import type { Pomiar } from "../http/pomiar";
import { przesunKolejkeLeniwie } from "../http/trasy";
import type { Zaleznosci } from "../zaleznosci";

export interface KontekstPartnera {
  z: Zaleznosci;
  partner: Partner;
  pomiar: Pomiar;
  /** Adres sklepu z żądania: z niego link do płatności dla użytkownika asystenta. */
  origin: string;
}

export type Kanal = "api" | "mcp";

export interface DaneRezerwacjiPartnera {
  eventId?: unknown;
  seatId?: unknown;
  customerName?: unknown;
  email?: unknown;
}

export interface RezerwacjaPartnera {
  reservationId: string;
  expiresAt: number;
  eventId: string;
  seatId: string;
  amount: number;
  /** true = to samo żądanie co wcześniej (ten sam Idempotency-Key albo podwójne kliknięcie): nic nie zapisano. */
  powtorka: boolean;
}

async function sha256(tekst: string): Promise<string> {
  const skrot = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(tekst)));
  return Array.from(skrot, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Link do zwykłej strony płatności tej rezerwacji (licznik i „Zapłać”): asystent przekazuje go użytkownikowi. */
export function adresPlatnosci(origin: string, r: { reservationId: string; eventId: string; seatId: string }): string {
  return `${origin}/rezerwacja/${r.reservationId}?seans=${encodeURIComponent(r.eventId)}&miejsce=${encodeURIComponent(r.seatId)}`;
}

/**
 * Rezerwacja dla klienta partnera. Idempotency-Key działa jak w API Stripe'a: ten sam klucz z tymi samymi danymi
 * oddaje tę samą rezerwację (także równolegle i także po jej wygaśnięciu), z innymi danymi to 422. Klucze są
 * w przestrzeni partnera, więc ten sam klucz u dwóch partnerów to dwie różne rezerwacje.
 */
export async function rezerwujDlaPartnera(
  k: KontekstPartnera,
  dane: DaneRezerwacjiPartnera,
  kanal: Kanal,
  kluczIdempotencji?: string,
): Promise<RezerwacjaPartnera> {
  const { z, partner, pomiar } = k;
  const wejscie = walidujRezerwacje({
    eventId: dane.eventId,
    seatId: dane.seatId,
    name: dane.customerName,
    email: dane.email,
    ...(kluczIdempotencji !== undefined ? { idempotencyKey: kluczIdempotencji } : {}),
  });
  // `/` nie może wystąpić w kluczu z nagłówka, więc klucz partnera nie zderzy się z kluczem klienta sklepu.
  const idemKey = kluczIdempotencji ? `partner/${partner.id}/${kluczIdempotencji}` : null;
  const requestHash = idemKey ? await sha256(JSON.stringify([wejscie.eventId, wejscie.seatId, wejscie.name, wejscie.email])) : null;

  if (idemKey) {
    const poprzednie = await pomiar.zmierz("db", () => wPuli(z, "rezerwacja", (db) => rezerwacjaPoKluczu(db, idemKey)));
    if (poprzednie) {
      if (poprzednie.requestHash !== requestHash) throw new BladDomenowy("KLUCZ_UZYTY");
      return {
        reservationId: poprzednie.id,
        expiresAt: poprzednie.expiresAt,
        eventId: poprzednie.eventId,
        seatId: poprzednie.seatId,
        amount: poprzednie.amount,
        powtorka: true,
      };
    }
  }

  // Pierwszeństwo listy oczekujących: zwolnione miejsce najpierw dla kolejki, jak w sklepie.
  await pomiar.zmierz("kolejka", () => przesunKolejkeLeniwie(z, wejscie.eventId));
  const teraz = z.zegar.teraz();
  const wynik = await pomiar.zmierz("db", () =>
    wPuli(z, "rezerwacja", (db) =>
      zarezerwuj(db, { ...wejscie, ...(idemKey ? { idempotencyKey: idemKey } : {}) }, {
        teraz,
        ttlMs: z.konfiguracja.ttlMs,
        limitNaEmail: z.konfiguracja.limitAktywnychNaEmail,
        partner: { partnerId: partner.id, channel: kanal, idemKey, requestHash },
      }),
    ),
  );
  uniewaznijPoZapisie(z, wejscie.eventId);
  z.powiadomSale?.(wejscie.eventId);
  // Job wygaśnięcia ma termin expiresAt: budzik nastawia się na niego (reservation.expired w tej sekundzie).
  if (!wynik.powtorka) z.budzik?.();
  return {
    reservationId: wynik.rezerwacja.reservationId,
    expiresAt: wynik.rezerwacja.expiresAt,
    eventId: wejscie.eventId,
    seatId: wejscie.seatId,
    amount: wynik.rezerwacja.amount,
    powtorka: wynik.powtorka,
  };
}

function wymagajIdRezerwacji(reservationId: string): void {
  if (!czyPoprawneIdRezerwacji(reservationId)) {
    throw new BladDomenowy("NIEPOPRAWNE_DANE", { komunikat: "Niepoprawny identyfikator rezerwacji." });
  }
}

/** Rezerwacja tego partnera albo 404: cudza (innego partnera albo sklepu) wygląda tak samo jak nieistniejąca. */
async function wlasnaRezerwacja(k: KontekstPartnera, reservationId: string): Promise<WierszRezerwacji> {
  wymagajIdRezerwacji(reservationId);
  const w = await k.pomiar.zmierz("db", () => wPuli(k.z, "szczegoly", (db) => znajdzRezerwacje(db, reservationId)));
  if (!w || w.partnerId !== k.partner.id) throw new BladDomenowy("NIE_ZNALEZIONO", { komunikat: "Nie ma takiej rezerwacji." });
  return w;
}

const MAX_PROB_KODU = 5;

/**
 * Sprzedaż przez partnera, bez płatności (rozliczenie raz w miesiącu). Bilet, zapis sprzedaży i zdarzenia
 * ticket.purchased to jedna transakcja; ponowienie po sprzedaży oddaje ten sam kod.
 * Odmowy: 410, gdy rezerwacja wygasła; 402, gdy rezerwację założył asystent AI (płaci użytkownik linkiem).
 */
export async function potwierdzSprzedaz(k: KontekstPartnera, reservationId: string): Promise<{ code: string }> {
  const { z, partner, pomiar } = k;
  const w = await wlasnaRezerwacja(k, reservationId);
  const odmowa = (r: WierszRezerwacji): BladDomenowy | { code: string } => {
    const status = statusRezerwacji(r, z.zegar.teraz());
    if (status === "paid" && r.code) {
      return r.confirmedAt !== null ? { code: r.code } : new BladDomenowy("JUZ_OPLACONA");
    }
    if (r.channel === "mcp") {
      return new BladDomenowy("PLATNOSC_WYMAGANA", {
        komunikat: "Tę rezerwację założył asystent AI (MCP): płaci za nią użytkownik linkiem do płatności (paymentUrl).",
      });
    }
    return new BladDomenowy("WYGASLA");
  };
  if (statusRezerwacji(w, z.zegar.teraz()) !== "held" || w.channel !== "api") {
    const wynik = odmowa(w);
    if (wynik instanceof BladDomenowy) throw wynik;
    return wynik;
  }

  for (let proba = 1; ; proba++) {
    const teraz = z.zegar.teraz();
    const code = generujKodBiletu();
    const zdarzenie = await zdarzenieDlaPartnera("ticket.purchased", w, teraz, code);
    let sprzedane: boolean;
    try {
      sprzedane = await pomiar.zmierz("db", () =>
        wPuli(z, "zakup", (db) => zapiszSprzedazPartnera(db, { reservationId: w.id, partnerId: partner.id, code, teraz, zdarzenie })),
      );
    } catch (blad) {
      if (czyKolizjaKodu(blad) && proba < MAX_PROB_KODU) continue;
      throw blad;
    }
    if (sprzedane) {
      uniewaznijPoZapisie(z, w.eventId);
      z.powiadomSale?.(w.eventId);
      // Zdarzenia dla adresów partnera czekają w outboksie: budzik (albo samo żądanie w tle) wyśle je od razu.
      ruszOutbox(z);
      return { code };
    }
    // 0 zmian: równoległe potwierdzenie zdążyło pierwsze albo rezerwacja właśnie wygasła.
    const swieza = await pomiar.zmierz("db", () => wPuli(z, "zakup", (db) => znajdzRezerwacje(db, w.id)));
    if (!swieza) throw new BladDomenowy("WYGASLA");
    const wynik = odmowa(swieza);
    if (wynik instanceof BladDomenowy) throw wynik;
    return wynik;
  }
}

export interface StanDlaPartnera {
  status: StatusRezerwacji;
  expiresAt: number;
  code?: string;
}

/**
 * Stan rezerwacji jak w etapie II: { status, expiresAt, code? }. Gdy rezerwacja właśnie wygasła, a job wygaśnięcia
 * jeszcze czeka (np. `next dev` bez budzika), odczyt dokańcza go przed odpowiedzią: reservation.expired wychodzi
 * najpóźniej przy pierwszym odczycie, tak jak wygasanie rezerwacji z etapu I.
 */
export async function stanDlaPartnera(k: KontekstPartnera, reservationId: string): Promise<StanDlaPartnera & { wiersz: WierszRezerwacji }> {
  const w = await wlasnaRezerwacja(k, reservationId);
  const status = statusRezerwacji(w, k.z.zegar.teraz());
  if (status === "expired") {
    await dokonczTeraz(k.z, [`${TASK_WYGASNIECIE_PARTNERA}:${w.id}`]);
    // Zdarzenia z wygaśnięcia czekają już w outboksie (bez budzika wyśle je to żądanie w tle).
    ruszOutbox(k.z);
  }
  return { status, expiresAt: w.expiresAt, ...(status === "paid" && w.code ? { code: w.code } : {}), wiersz: w };
}

// ——— Lista rezerwacji partnera (poza kontraktem z zadania: „partner widzi tylko swoje rezerwacje”) ———

export const DOMYSLNY_LIMIT_LISTY = 20;
export const MAX_LIMIT_LISTY = 100;

export interface PozycjaListy {
  reservationId: string;
  eventId: string;
  seatId: string;
  status: StatusRezerwacji;
  expiresAt: number;
  createdAt: number;
  amount: number;
  channel: Kanal;
  code?: string;
}

function kodujKursor(w: { createdAt: number; id: string }): string {
  return btoa(`${w.createdAt}.${w.id}`).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function dekodujKursor(kursor: string): { createdAt: number; id: string } {
  try {
    const tekst = atob(kursor.replace(/-/g, "+").replace(/_/g, "/"));
    const [czas, id] = [tekst.slice(0, tekst.indexOf(".")), tekst.slice(tekst.indexOf(".") + 1)];
    const createdAt = Number(czas);
    if (!Number.isSafeInteger(createdAt) || !czyPoprawneIdRezerwacji(id)) throw new Error("zły kursor");
    return { createdAt, id };
  } catch {
    throw new BladDomenowy("NIEPOPRAWNE_DANE", { komunikat: "Niepoprawny kursor.", szczegoly: { cursor: "Użyj nextCursor z poprzedniej strony." } });
  }
}

function stanZListy(w: WierszListy, teraz: number): StatusRezerwacji {
  if (w.seatStatus === "purchased") return "paid";
  if (w.seatStatus === "reserved" && w.expiresAt > teraz) return "held";
  return "expired";
}

export async function listaDlaPartnera(
  k: KontekstPartnera,
  parametry: { limit?: string | null; cursor?: string | null },
): Promise<{ data: PozycjaListy[]; nextCursor: string | null }> {
  let limit = DOMYSLNY_LIMIT_LISTY;
  if (parametry.limit !== null && parametry.limit !== undefined) {
    limit = Number(parametry.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT_LISTY) {
      throw new BladDomenowy("NIEPOPRAWNE_DANE", { szczegoly: { limit: `Liczba całkowita od 1 do ${MAX_LIMIT_LISTY}.` } });
    }
  }
  const kursor = parametry.cursor ? dekodujKursor(parametry.cursor) : null;
  // O jeden wiersz więcej: tak wiadomo, czy jest następna strona, bez osobnego COUNT(*).
  const wiersze = await k.pomiar.zmierz("db", () =>
    wPuli(k.z, "lista", (db) => listaRezerwacjiPartnera(db, k.partner.id, kursor, limit + 1)),
  );
  const teraz = k.z.zegar.teraz();
  const strona = wiersze.slice(0, limit);
  const ostatni = strona[strona.length - 1];
  return {
    data: strona.map((w) => {
      const status = stanZListy(w, teraz);
      return {
        reservationId: w.id,
        eventId: w.eventId,
        seatId: w.seatId,
        status,
        expiresAt: w.expiresAt,
        createdAt: w.createdAt,
        amount: w.amount,
        channel: w.channel,
        ...(status === "paid" && w.code ? { code: w.code } : {}),
      };
    }),
    nextCursor: wiersze.length > limit && ostatni ? kodujKursor(ostatni) : null,
  };
}
