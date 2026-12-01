import { zaleznosciZadania } from "@/lib/db/kontekst";
import { obsluzRejestracjeWebhooka } from "@/lib/http/trasy-partnera";

export const dynamic = "force-dynamic";

/** Etap V: adres, na który wysyłamy partnerowi zdarzenia o jego rezerwacjach. */
export function POST(zadanie: Request): Promise<Response> {
  return obsluzRejestracjeWebhooka(zadanie, zaleznosciZadania);
}
