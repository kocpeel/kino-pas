import { zaleznosciZadania } from "@/lib/db/kontekst";
import { obsluzSeansePartnera } from "@/lib/http/trasy-partnera";

export const dynamic = "force-dynamic";

/** Etap V: repertuar dla partnera (to samo co GET /api/events, z kluczem). */
export function GET(zadanie: Request): Promise<Response> {
  return obsluzSeansePartnera(zadanie, zaleznosciZadania);
}
