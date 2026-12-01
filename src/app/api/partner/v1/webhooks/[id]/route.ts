import { zaleznosciZadania } from "@/lib/db/kontekst";
import { obsluzUsuniecieWebhooka } from "@/lib/http/trasy-partnera";

export const dynamic = "force-dynamic";

/** Etap V: wyłącza wysyłanie zdarzeń na ten adres. */
export async function DELETE(zadanie: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const { id } = await params;
  return obsluzUsuniecieWebhooka(zadanie, zaleznosciZadania, id);
}
