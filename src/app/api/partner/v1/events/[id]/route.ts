import { zaleznosciZadania } from "@/lib/db/kontekst";
import { obsluzSeansPartnera } from "@/lib/http/trasy-partnera";

export const dynamic = "force-dynamic";

/** Etap V: sala dla partnera (to samo co GET /api/events/:id, z kluczem). */
export async function GET(zadanie: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const { id } = await params;
  return obsluzSeansPartnera(zadanie, zaleznosciZadania, id);
}
