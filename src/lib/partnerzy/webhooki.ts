// Etap V, karta B: adresy powiadomień partnera (POST i DELETE /api/partner/v1/webhooks).
// Wysyłka zdarzeń na te adresy jest w dostarczanie.ts (osobny tor outboxu).

import { BladDomenowy } from "../domain/bledy";
import { nowySekretWebhooka } from "../domain/zdarzenia-partnera";
import { aktywnyWebhookPoAdresie, dodajWebhook, wylaczWebhook } from "../db/zapytania-partnerow";
import { wPuli } from "../http/obsluga-trasy";
import type { KontekstPartnera } from "./uslugi";

const MAX_DLUGOSC_ADRESU = 2048;
const WZOR_ID_WEBHOOKA = /^wh_[0-9a-f-]{36}$/;

// ——— Rejestracja adresu ———

function czyLokalny(host: string): boolean {
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host.endsWith(".localhost");
}

/**
 * Adres zdarzeń: tylko https (zdarzenie niesie kod biletu), bez loginu i hasła w adresie, nie nasz własny host.
 * http wolno tylko na localhost, i tylko gdy serwer sam działa lokalnie (testy, `npm run dev`). Adresy prywatne
 * i tak są poza zasięgiem: Worker ma `global_fetch_strictly_public` (wysyła wyłącznie do publicznego internetu).
 */
export function walidujAdres(surowy: unknown, wlasnyOrigin: string): string {
  const odmowa = (powod: string) => new BladDomenowy("NIEPOPRAWNE_DANE", { komunikat: powod, szczegoly: { url: powod } });
  if (typeof surowy !== "string" || surowy.trim() === "") throw odmowa("Podaj adres url, na który mamy wysyłać zdarzenia.");
  const tekst = surowy.trim();
  if (tekst.length > MAX_DLUGOSC_ADRESU) throw odmowa(`Adres może mieć najwyżej ${MAX_DLUGOSC_ADRESU} znaków.`);
  let url: URL;
  try {
    url = new URL(tekst);
  } catch {
    throw odmowa("To nie jest poprawny adres URL.");
  }
  const wlasny = new URL(wlasnyOrigin);
  const lokalnie = czyLokalny(wlasny.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && lokalnie && czyLokalny(url.hostname))) {
    throw odmowa("Adres musi zaczynać się od https://.");
  }
  if (url.username || url.password) throw odmowa("Adres nie może zawierać loginu ani hasła.");
  if (url.host === wlasny.host) throw odmowa("Adres nie może wskazywać na nasz serwer.");
  url.hash = "";
  return url.toString();
}

export interface ZarejestrowanyWebhook {
  webhookId: string;
  secret: string;
  /** false = ten adres partner już miał: oddajemy ten sam webhookId i sekret (rejestracja jest idempotentna). */
  nowy: boolean;
}

export async function zarejestrujWebhook(k: KontekstPartnera, surowyUrl: unknown): Promise<ZarejestrowanyWebhook> {
  const url = walidujAdres(surowyUrl, k.origin);
  const { z, partner, pomiar } = k;
  const id = `wh_${crypto.randomUUID()}`;
  const secret = nowySekretWebhooka();
  return pomiar.zmierz("db", () =>
    wPuli(z, "zakup", async (db) => {
      if (await dodajWebhook(db, { id, partnerId: partner.id, url, secret, teraz: z.zegar.teraz() })) {
        return { webhookId: id, secret, nowy: true };
      }
      const istniejacy = await aktywnyWebhookPoAdresie(db, partner.id, url);
      if (istniejacy) return { webhookId: istniejacy.id, secret: istniejacy.secret, nowy: false };
      throw new BladDomenowy("LIMIT_WEBHOOKOW");
    }),
  );
}

/** DELETE: wyłącza wysyłanie na adres. Cudzy albo nieistniejący adres = 404, ponowne wyłączenie = 200. */
export async function wylaczWebhookPartnera(k: KontekstPartnera, webhookId: string): Promise<{ webhookId: string; status: "disabled" }> {
  if (!WZOR_ID_WEBHOOKA.test(webhookId)) throw new BladDomenowy("NIE_ZNALEZIONO", { komunikat: "Nie ma takiego adresu powiadomień." });
  const w = await k.pomiar.zmierz("db", () =>
    wPuli(k.z, "zakup", (db) => wylaczWebhook(db, webhookId, k.partner.id, k.z.zegar.teraz())),
  );
  if (!w) throw new BladDomenowy("NIE_ZNALEZIONO", { komunikat: "Nie ma takiego adresu powiadomień." });
  return { webhookId: w.id, status: "disabled" };
}
