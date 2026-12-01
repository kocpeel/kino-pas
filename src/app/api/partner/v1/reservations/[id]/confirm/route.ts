import { zaleznosciZadania } from "@/lib/db/kontekst";
import { obsluzPotwierdzeniePartnera } from "@/lib/http/trasy-partnera";

export const dynamic = "force-dynamic";

/** Etap V: sprzedaż przez partnera, bez płatności (rozliczenie raz w miesiącu). */
export async function POST(zadanie: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const { id } = await params;
  return obsluzPotwierdzeniePartnera(zadanie, zaleznosciZadania, id);
}
