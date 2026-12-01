// Etap V, karta C: serwer MCP pod /api/mcp przez pełną ścieżkę HTTP w workerd (Streamable HTTP, bez sesji),
// tak jak łączy się MCP Inspector albo connector w Claude: initialize → tools/list → tools/call.

import { env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { wyczyscPamiecKluczy } from "../../src/lib/partnerzy/klucze";
import { dodajPartnerow, KLUCZ_A, KLUCZ_B, SEANS, zasiej } from "./pomocnicze";

const WERSJA = "2025-06-18";
let licznik = 0;

/** Odpowiedź JSON-RPC z JSON albo ze strumienia SSE (`data: …`). */
async function odczytajRpc(odp: Response): Promise<{ result?: Record<string, unknown>; error?: { code: number; message: string } }> {
  const tekst = await odp.text();
  if ((odp.headers.get("content-type") ?? "").includes("text/event-stream")) {
    const dane = tekst
      .split("\n")
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trim())
      .filter(Boolean);
    return JSON.parse(dane[dane.length - 1] ?? "{}");
  }
  return JSON.parse(tekst);
}

async function rpc(method: string, params: Record<string, unknown> = {}, klucz: string | null = KLUCZ_A) {
  const naglowki: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": WERSJA,
  };
  if (klucz) naglowki.authorization = `Bearer ${klucz}`;
  const odp = await exports.default.fetch(
    new Request("https://kasa.test/api/mcp", {
      method: "POST",
      headers: naglowki,
      body: JSON.stringify({ jsonrpc: "2.0", id: ++licznik, method, params }),
    }),
  );
  return { status: odp.status, naglowki: odp.headers, odp };
}

interface WynikNarzedzia {
  isError?: boolean;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
}

async function narzedzie(nazwa: string, args: Record<string, unknown>, klucz = KLUCZ_A): Promise<WynikNarzedzia> {
  const { status, odp } = await rpc("tools/call", { name: nazwa, arguments: args }, klucz);
  expect(status).toBe(200);
  const wynik = await odczytajRpc(odp);
  expect(wynik.error, JSON.stringify(wynik.error)).toBeUndefined();
  return wynik.result as unknown as WynikNarzedzia;
}

beforeEach(async () => {
  await zasiej();
  await dodajPartnerow();
  wyczyscPamiecKluczy();
});

describe("serwer MCP: połączenie", () => {
  it("bez klucza → 401 (także dla MCP), z kluczem initialize podaje serwer i narzędzia", async () => {
    const bez = await rpc("initialize", { protocolVersion: WERSJA, capabilities: {}, clientInfo: { name: "test", version: "1" } }, null);
    expect(bez.status).toBe(401);
    expect(bez.naglowki.get("www-authenticate")).toMatch(/^Bearer /);
    expect(((await bez.odp.json()) as { error: { code: string } }).error.code).toBe("unauthorized");

    const init = await rpc("initialize", { protocolVersion: WERSJA, capabilities: {}, clientInfo: { name: "test", version: "1" } });
    expect(init.status).toBe(200);
    const wynik = await odczytajRpc(init.odp);
    expect(wynik.result).toMatchObject({ serverInfo: { name: "kasa-kino" }, capabilities: { tools: {} } });
    expect(String(wynik.result?.instructions)).toContain("paymentUrl");
  });

  it("tools/list: dokładnie search_events, get_seats, reserve_seat i get_reservation, ze schematami wejścia", async () => {
    const wynik = await odczytajRpc((await rpc("tools/list")).odp);
    const narzedzia = (wynik.result?.tools ?? []) as { name: string; inputSchema: { properties: Record<string, unknown>; required?: string[] } }[];
    expect(narzedzia.map((n) => n.name).sort()).toEqual(["get_reservation", "get_seats", "reserve_seat", "search_events"]);
    const rezerwacja = narzedzia.find((n) => n.name === "reserve_seat")!;
    expect(rezerwacja.inputSchema.required?.sort()).toEqual(["customerName", "email", "eventId", "seatId"]);
  });

  it("każde żądanie MCP liczy się do limitu klucza (ten sam co w API) i ma Server-Timing", async () => {
    const pierwsze = await rpc("tools/list");
    const drugie = await rpc("tools/list");
    expect(Number(drugie.naglowki.get("x-ratelimit-remaining"))).toBe(Number(pierwsze.naglowki.get("x-ratelimit-remaining")) - 1);
    expect(drugie.naglowki.get("server-timing")).toMatch(/total;dur=/);
  });
});

describe("serwer MCP: znajdź mi miejsce na piątek", () => {
  it("search_events po dniu (czas polski) i fragmencie tytułu bez polskich znaków", async () => {
    // Metropolis: 2026-11-06T18:30Z = piątek 6 listopada, 19:30 w Polsce.
    const piatek = await narzedzie("search_events", { date: "2026-11-06" });
    const seanse = piatek.structuredContent?.events as { eventId: string; movie: string; startsAtLocal: string; freeSeats: number }[];
    expect(seanse.map((s) => s.eventId)).toEqual([SEANS]);
    expect(seanse[0]?.startsAtLocal).toContain("piątek");
    expect(piatek.structuredContent?.today).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const poTytule = await narzedzie("search_events", { query: "NOSFER" });
    expect((poTytule.structuredContent?.events as { movie: string }[]).map((s) => s.movie)).toEqual(["Nosferatu"]);
    const nic = await narzedzie("search_events", { date: "2030-01-01" });
    expect(nic.structuredContent?.count).toBe(0);
  });

  it("get_seats → wolne miejsca; reserve_seat → reservationId, expiresAt, paymentUrl; get_reservation → held", async () => {
    const miejsca = await narzedzie("get_seats", { eventId: SEANS });
    expect(miejsca.structuredContent?.freeSeats).toContain("F7");
    expect(miejsca.structuredContent?.freeCount).toBe(80);

    const r = await narzedzie("reserve_seat", { eventId: SEANS, seatId: "F7", customerName: "Ala Kowalska", email: "ala@example.com" });
    expect(r.isError).toBeFalsy();
    const { reservationId, expiresAt, paymentUrl } = r.structuredContent as { reservationId: string; expiresAt: number; paymentUrl: string };
    expect(expiresAt).toBeGreaterThan(Date.now());
    expect(paymentUrl).toBe(`https://kasa.test/rezerwacja/${reservationId}?seans=${SEANS}&miejsce=F7`);
    const wiersz = await env.DB.prepare(`SELECT partnerId, channel FROM reservations WHERE id = ?1`).bind(reservationId).first();
    expect(wiersz).toEqual({ partnerId: "partner-a", channel: "mcp" });

    const po = await narzedzie("get_seats", { eventId: SEANS });
    expect(po.structuredContent?.freeSeats).not.toContain("F7");
    const stan = await narzedzie("get_reservation", { reservationId });
    expect(stan.structuredContent).toMatchObject({ status: "held", paymentUrl });
    // Inny partner nie widzi cudzej rezerwacji.
    const cudza = await narzedzie("get_reservation", { reservationId }, KLUCZ_B);
    expect(cudza.isError).toBe(true);
    expect(cudza.structuredContent).toMatchObject({ error: { code: "not_found" } });
  });

  it("odmowy jako wynik narzędzia z isError i { error: { code, message } }: zajęte miejsce, złe dane", async () => {
    await narzedzie("reserve_seat", { eventId: SEANS, seatId: "A1", customerName: "Ala Kowalska", email: "ala@example.com" });
    const zajete = await narzedzie("reserve_seat", { eventId: SEANS, seatId: "A1", customerName: "Ola Nowak", email: "ola@example.com" });
    expect(zajete.isError).toBe(true);
    expect(zajete.structuredContent).toMatchObject({ error: { code: "seat_taken" } });
    const zlyMail = await narzedzie("reserve_seat", { eventId: SEANS, seatId: "A2", customerName: "Ola Nowak", email: "to-nie-mail" });
    expect(zlyMail.isError).toBe(true);
    expect(zlyMail.structuredContent).toMatchObject({ error: { code: "invalid_input" } });
    const brakSeansu = await narzedzie("get_seats", { eventId: "nie-ma-takiego" });
    expect(brakSeansu.structuredContent).toMatchObject({ error: { code: "not_found" } });
  });
});
