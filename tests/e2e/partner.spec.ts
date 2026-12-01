// Etap V w przeglądarce i przez HTTP: dokumentacja dla partnerów, API partnera i pełna droga asystenta AI (MCP):
// asystent rezerwuje, użytkownik otwiera paymentUrl, płaci (sztuczny Stripe), a asystent widzi bilet.
// Klucze to jawne klucze testowe lokalnej bazy e2e (scripts/e2e-serwer.mjs).

import AxeBuilder from "@axe-core/playwright";
import { expect, test, type APIRequestContext } from "@playwright/test";
import { seanse, unikalnyEmail, wolnyFotel, zaplacNaStripe } from "./pomocnicze";

const KLUCZ_A = "kp_test_e2e_partner_a";
const KLUCZ_B = "kp_test_e2e_partner_b";
const auth = (klucz = KLUCZ_A) => ({ Authorization: `Bearer ${klucz}` });

async function narzedzieMcp(request: APIRequestContext, nazwa: string, args: Record<string, unknown>) {
  const odp = await request.post("/api/mcp", {
    headers: { ...auth(), "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-06-18" },
    data: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: nazwa, arguments: args } },
  });
  expect(odp.status()).toBe(200);
  const tekst = await odp.text();
  const linia = tekst.includes("data:") ? tekst.split("\n").filter((l) => l.startsWith("data:")).pop()!.slice(5) : tekst;
  return (JSON.parse(linia) as { result: { isError?: boolean; structuredContent: Record<string, unknown> } }).result;
}

test("strona /docs opisuje wszystkie endpointy, zdarzenia, podpis i narzędzia MCP, bez naruszeń dostępności", async ({ page }) => {
  await page.goto("/docs");
  await expect(page.getByRole("heading", { level: 1, name: "API dla partnerów" })).toBeVisible();
  const tresc = await page.locator("main").innerText();
  for (const fragment of [
    "/api/partner/v1/events",
    "/api/partner/v1/events/:id",
    "/api/partner/v1/reservations",
    "/api/partner/v1/reservations/:id/confirm",
    "/api/partner/v1/reservations/:id",
    "/api/partner/v1/webhooks",
    "/api/partner/v1/webhooks/:id",
    "Authorization: Bearer",
    "Idempotency-Key",
    "X-RateLimit-Remaining",
    "Retry-After",
    "ticket.purchased",
    "reservation.expired",
    "X-Timestamp",
    "X-Signature",
    "HMAC-SHA256",
    "/api/mcp",
    "search_events",
    "get_seats",
    "reserve_seat",
    "get_reservation",
    "paymentUrl",
  ]) {
    expect(tresc, fragment).toContain(fragment);
  }
  // Przykłady wskazują adres, pod którym strona jest otwarta.
  expect(tresc).toContain(`${new URL(page.url()).origin}/api/partner/v1`);
  const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
  expect(axe.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
});

test("API partnera: bez klucza 401, rezerwacja, sprzedaż z kodem, cudza rezerwacja 404, miejsce zajęte w sklepie", async ({ request }) => {
  expect((await request.get("/api/partner/v1/events")).status()).toBe(401);
  const [seans] = await seanse(request);
  const publiczne = await (await request.get("/api/events")).json();
  expect(await (await request.get("/api/partner/v1/events", { headers: auth() })).json()).toEqual(publiczne);

  const seatId = await wolnyFotel(request, seans!.id);
  const rez = await request.post("/api/partner/v1/reservations", {
    headers: { ...auth(), "Idempotency-Key": `e2e-${Date.now()}` },
    data: { eventId: seans!.id, seatId, customerName: "Klient Partnera", email: unikalnyEmail() },
  });
  expect(rez.status()).toBe(201);
  const { reservationId } = (await rez.json()) as { reservationId: string };
  expect((await request.get(`/api/partner/v1/reservations/${reservationId}`, { headers: auth(KLUCZ_B) })).status()).toBe(404);

  const sprzedaz = await request.post(`/api/partner/v1/reservations/${reservationId}/confirm`, { headers: auth() });
  expect(sprzedaz.status()).toBe(200);
  const { code } = (await sprzedaz.json()) as { code: string };
  expect(await (await request.get(`/api/partner/v1/reservations/${reservationId}`, { headers: auth() })).json()).toMatchObject({ status: "paid", code });
  const sala = (await (await request.get(`/api/events/${seans!.id}`)).json()) as { takenSeats: string[] };
  expect(sala.takenSeats).toContain(seatId);
});

test("asystent AI: reserve_seat daje paymentUrl, użytkownik płaci w przeglądarce, get_reservation pokazuje bilet", async ({ page, request }) => {
  const [, seans] = await seanse(request);
  const seatId = await wolnyFotel(request, seans!.id);
  const rezerwacja = await narzedzieMcp(request, "reserve_seat", {
    eventId: seans!.id,
    seatId,
    customerName: "Użytkownik Asystenta",
    email: unikalnyEmail(),
  });
  expect(rezerwacja.isError).toBeFalsy();
  const { reservationId, paymentUrl } = rezerwacja.structuredContent as { reservationId: string; paymentUrl: string };

  // Użytkownik otwiera link od asystenta: zwykła strona płatności sklepu, z licznikiem.
  await page.goto(paymentUrl);
  await expect(page.getByRole("timer")).toBeVisible();
  await zaplacNaStripe(page);
  await expect(page.getByText(/[0-9A-Z]{4}-[0-9A-Z]{4}/).first()).toBeVisible({ timeout: 15_000 });

  await expect
    .poll(async () => (await narzedzieMcp(request, "get_reservation", { reservationId })).structuredContent.status, { timeout: 15_000 })
    .toBe("paid");
  const stan = await narzedzieMcp(request, "get_reservation", { reservationId });
  expect(stan.structuredContent.code).toMatch(/^[0-9A-Z]{4}-[0-9A-Z]{4}$/);
});
