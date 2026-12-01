import { zaleznosciZadania } from "@/lib/db/kontekst";
import { obsluzStanRezerwacjiPartnera } from "@/lib/http/trasy-partnera";

export const dynamic = "force-dynamic";

/** Etap V: stan rezerwacji partnera (tylko jego własnej). */
export async function GET(zadanie: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const { id } = await params;
  return obsluzStanRezerwacjiPartnera(zadanie, zaleznosciZadania, id);
}
