// Etap V, karta C: serwer MCP (Streamable HTTP) pod /api/mcp, na pakiecie mcp-handler (SDK MCP v2).
// Bez sesji (stateless): każde żądanie to osobny serwer z narzędziami tego partnera, więc nie ma stanu do zgubienia
// między izolatami Workera. Klucz i limit 60/min są te same co w API partnera (ten sam wrapper), a każde żądanie
// HTTP do MCP liczy się do limitu klucza.

import { createMcpHandler } from "mcp-handler";
import { INSTRUKCJE_MCP, zarejestrujNarzedzia } from "../partnerzy/mcp";
import type { DostawcaZaleznosci } from "./obsluga-trasy";
import { obsluzZadaniePartnera } from "./trasy-partnera";

const SERWER = { name: "kasa-kino", version: "1.0.0" };

export function obsluzMcp(zadanie: Request, dostawca: DostawcaZaleznosci): Promise<Response> {
  return obsluzZadaniePartnera(zadanie, dostawca, async (k) => {
    const handler = createMcpHandler((serwer) => zarejestrujNarzedzia(serwer, k), {
      serverInfo: SERWER,
      instructions: INSTRUKCJE_MCP,
    });
    return k.pomiar.zmierz("mcp", () => handler(zadanie));
  });
}
