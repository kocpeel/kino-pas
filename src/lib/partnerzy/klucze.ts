// Etap V: klucz API partnera. Przychodzi w nagłówku `Authorization: Bearer <klucz>` (API i MCP).
// W bazie jest tylko skrót SHA-256 klucza (kolumna z indeksem unikalnym), więc wyciek bazy nie daje kluczy.
//
// Pomiar (S02E01) pokazał, że sprawdzenie klucza to osobna podróż do D1 przy KAŻDYM żądaniu partnera. Dlatego
// izolat pamięta wynik: znany klucz przez PARTNER_KEY_CACHE_SECONDS (domyślnie 60 s), nieznany najwyżej 10 s
// (zalew złych kluczy nie trafia do bazy). Cena: wyłączenie klucza działa najpóźniej po tym czasie.

import { BladDomenowy } from "../domain/bledy";
import { partnerPoSkrocie, type Partner } from "../db/zapytania-partnerow";
import { wPuli } from "../http/obsluga-trasy";
import type { Pomiar } from "../http/pomiar";
import type { Zaleznosci } from "../zaleznosci";

export const PREFIKS_KLUCZA = "kp_test_";
const WZOR_KLUCZA = /^[A-Za-z0-9_-]{16,200}$/;
/** Nieznany klucz pamiętamy krócej (najwyżej tyle), żeby nowo dodany partner nie czekał minuty. */
const PAMIEC_NIEZNANEGO_MS = 10_000;
const MAX_WPISOW = 256;

/** Nowy klucz: 32 losowe bajty (256 bitów) w base64url. Pokazywany raz, zapisywany tylko jako skrót. */
export function nowyKlucz(): string {
  const bajty = crypto.getRandomValues(new Uint8Array(32));
  return PREFIKS_KLUCZA + btoa(String.fromCharCode(...bajty)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function skrotKlucza(klucz: string): Promise<string> {
  const skrot = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(klucz)));
  return Array.from(skrot, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Klucz z nagłówka `Authorization: Bearer <klucz>`; null, gdy go nie ma albo ma zły kształt. */
export function kluczZNaglowka(zadanie: Request): string | null {
  const naglowek = zadanie.headers.get("authorization");
  if (!naglowek) return null;
  const dopasowanie = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(naglowek);
  const klucz = dopasowanie?.[1];
  return klucz && WZOR_KLUCZA.test(klucz) ? klucz : null;
}

interface WpisPamieci {
  partner: Partner | null;
  wygasa: number;
}

// Na globalThis, bo Next.js pakuje każdy route handler osobno (zmienna modułu nie byłaby wspólna dla API i MCP).
const KLUCZ_PAMIECI = Symbol.for("kasa-kino.klucze-partnerow");

function pamiec(): Map<string, WpisPamieci> {
  const g = globalThis as { [KLUCZ_PAMIECI]?: Map<string, WpisPamieci> };
  return (g[KLUCZ_PAMIECI] ??= new Map());
}

/** Tylko testy: czyści pamięć kluczy izolatu. */
export function wyczyscPamiecKluczy(): void {
  pamiec().clear();
}

/**
 * Partner z klucza albo 401. Odpowiedź nie mówi, czy klucza brakuje, czy jest zły, a porównanie idzie po skrócie
 * w indeksie bazy, więc czas odpowiedzi nie zdradza, jak „blisko” był zgadywany klucz.
 */
export async function uwierzytelnij(z: Zaleznosci, zadanie: Request, pomiar?: Pomiar): Promise<Partner> {
  const klucz = kluczZNaglowka(zadanie);
  if (!klucz) throw new BladDomenowy("NIEAUTORYZOWANY");
  const skrot = await skrotKlucza(klucz);
  const teraz = z.zegar.teraz();
  const mapa = pamiec();
  const wpis = mapa.get(skrot);
  const pamiecMs = z.konfiguracja.pamiecKluczyMs;
  if (pamiecMs > 0 && wpis && wpis.wygasa > teraz) {
    pomiar?.dodaj("auth", 0, "cache");
    if (!wpis.partner) throw new BladDomenowy("NIEAUTORYZOWANY");
    return wpis.partner;
  }
  const odczyt = () => wPuli(z, "szczegoly", (db) => partnerPoSkrocie(db, skrot));
  const partner = pomiar ? await pomiar.zmierz("auth", odczyt, "db") : await odczyt();
  if (pamiecMs > 0) {
    if (mapa.size >= MAX_WPISOW) mapa.delete(mapa.keys().next().value as string);
    mapa.set(skrot, { partner, wygasa: teraz + (partner ? pamiecMs : Math.min(pamiecMs, PAMIEC_NIEZNANEGO_MS)) });
  }
  if (!partner) throw new BladDomenowy("NIEAUTORYZOWANY");
  return partner;
}
