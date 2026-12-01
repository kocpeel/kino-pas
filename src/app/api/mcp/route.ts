import { zaleznosciZadania } from "@/lib/db/kontekst";
import { obsluzMcp } from "@/lib/http/mcp";

export const dynamic = "force-dynamic";

// Etap V: serwer MCP (Streamable HTTP, bez sesji). GET i DELETE dostają od SDK 405, bo serwer nie trzyma sesji.
export function POST(zadanie: Request): Promise<Response> {
  return obsluzMcp(zadanie, zaleznosciZadania);
}
export { POST as GET, POST as DELETE };
