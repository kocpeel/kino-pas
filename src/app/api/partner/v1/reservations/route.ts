import { zaleznosciZadania } from "@/lib/db/kontekst";
import { obsluzListeRezerwacjiPartnera, obsluzRezerwacjePartnera } from "@/lib/http/trasy-partnera";

export const dynamic = "force-dynamic";

/** Etap V: rezerwacja dla klienta partnera. */
export function POST(zadanie: Request): Promise<Response> {
  return obsluzRezerwacjePartnera(zadanie, zaleznosciZadania);
}

/** Etap V: rezerwacje tego klucza, od najnowszej. */
export function GET(zadanie: Request): Promise<Response> {
  return obsluzListeRezerwacjiPartnera(zadanie, zaleznosciZadania);
}
