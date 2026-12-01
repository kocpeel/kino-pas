import { zaleznosciZadania } from "@/lib/db/kontekst";
import { obsluzNieznanaSciezkePartnera } from "@/lib/http/trasy-partnera";

export const dynamic = "force-dynamic";

// Nieznana ścieżka pod /api/partner/v1: 404 w kształcie z kontraktu ({ error: { code, message } }), a nie strona HTML.
export function GET(zadanie: Request): Promise<Response> {
  return obsluzNieznanaSciezkePartnera(zadanie, zaleznosciZadania);
}
export { GET as POST, GET as PUT, GET as PATCH, GET as DELETE };
