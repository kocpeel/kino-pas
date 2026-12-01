// Etap V, karta C: narzędzia serwera MCP dla asystentów AI. Te same operacje co API partnera (karta A), z tej samej
// logiki (partnerzy/uslugi.ts); rezerwacja ma kanał `mcp`, więc płaci za nią użytkownik linkiem (paymentUrl),
// a partner nie może jej „sprzedać” bez płatności. Asystent nie płaci: dostaje link i przekazuje go użytkownikowi.
//
// search_events filtruje repertuar w pamięci (lista z cache izolatu), a nie w bazie: wyszukiwanie „zawiera”
// (fragment tytułu, bez wielkości liter i polskich znaków) nie skorzysta z indeksu B-tree (S02E02), a repertuar
// i tak jest już w pamięci, więc to zero zapytań do D1.

import type { McpServer } from "@modelcontextprotocol/server";
import { z as schemat } from "zod";
import { czyBladDomenowy } from "../domain/bledy";
import type { SeansNaLiscie } from "../domain/typy";
import { wszystkieMiejsca } from "../domain/uklad-sali";
import { formatujCene, formatujDatePelna, formatujGodzine, formatujGodzineZSekundami } from "../format";
import { pobierzRepertuar, pobierzSzczegoly } from "../http/odczyty";
import { przesunKolejkeLeniwie } from "../http/trasy";
import { adresPlatnosci, rezerwujDlaPartnera, stanDlaPartnera, type KontekstPartnera } from "./uslugi";

const STREFA = "Europe/Warsaw";
const dzienWStrefie = new Intl.DateTimeFormat("en-CA", { timeZone: STREFA, year: "numeric", month: "2-digit", day: "2-digit" });
const dzienTygodnia = new Intl.DateTimeFormat("pl-PL", { timeZone: STREFA, weekday: "long" });

/** "2026-12-04": dzień w polskiej strefie (seans o 0:30 w sobotę czasu polskiego to sobota, nie piątek UTC). */
export function dzienLokalny(chwila: string | number): string {
  return dzienWStrefie.format(new Date(chwila));
}

function bezZnakow(tekst: string): string {
  return tekst
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/ł/g, "l")
    .replace(/Ł/g, "L")
    .toLowerCase();
}

function terminLokalny(iso: string): string {
  return `${formatujDatePelna(iso)}, ${formatujGodzine(iso)}`;
}

/** Wynik narzędzia: tekst (dla modelu) i structuredContent (dla klientów, które go czytają). */
function wynik(dane: Record<string, unknown>, podsumowanie: string) {
  return {
    content: [{ type: "text" as const, text: `${podsumowanie}\n\n${JSON.stringify(dane, null, 2)}` }],
    structuredContent: dane,
  };
}

/** Błąd jako wynik narzędzia (isError), w kształcie z kontraktu: { error: { code, message } }. */
function bladNarzedzia(blad: unknown) {
  const dane = czyBladDomenowy(blad)
    ? { error: { code: blad.kod, message: blad.message, ...(blad.szczegoly ? { details: blad.szczegoly } : {}) } }
    : { error: { code: "internal_error", message: "Wystąpił nieoczekiwany błąd. Spróbuj ponownie za chwilę." } };
  if (!czyBladDomenowy(blad)) console.error("Narzędzie MCP:", blad);
  return { isError: true, content: [{ type: "text" as const, text: JSON.stringify(dane) }], structuredContent: dane };
}

async function bezpiecznie<T extends object>(praca: () => Promise<T>) {
  try {
    return await praca();
  } catch (blad) {
    return bladNarzedzia(blad);
  }
}

function opisSeansu(e: SeansNaLiscie) {
  return {
    eventId: e.id,
    movie: e.movie,
    startsAt: e.startsAt,
    startsAtLocal: terminLokalny(e.startsAt),
    date: dzienLokalny(e.startsAt),
    hall: e.hall,
    price: e.price,
    priceText: formatujCene(e.price),
    freeSeats: e.freeSeats,
    totalSeats: e.totalSeats,
  };
}

export const INSTRUKCJE_MCP = [
  "Kasa biletowa Kina Pas. Typowy przebieg: search_events (dzień seansu w polskiej strefie czasowej i/albo fragment tytułu)",
  "→ get_seats (wolne miejsca) → zapytaj użytkownika o imię i e-mail → reserve_seat → przekaż użytkownikowi paymentUrl",
  "i godzinę, do której miejsce czeka (expiresAtLocal). Nie możesz zapłacić za użytkownika: płaci on sam pod paymentUrl.",
  "Nieopłacona rezerwacja wygasa, a miejsce wraca do puli. get_reservation pokazuje, czy użytkownik już zapłacił",
  "(status paid i kod biletu). Kwoty są w groszach (price 3200 = 32 zł), czasy expiresAt w epoch ms.",
].join(" ");

export function zarejestrujNarzedzia(serwer: McpServer, k: KontekstPartnera): void {
  serwer.registerTool(
    "search_events",
    {
      title: "Szukaj seansów",
      description:
        "Wyszukuje seanse w repertuarze. Filtry są opcjonalne: date (dzień w czasie polskim, RRRR-MM-DD, np. najbliższy piątek) " +
        "i query (fragment tytułu filmu). Domyślnie tylko seanse z wolnymi miejscami. Zwraca też dzisiejszą datę w Polsce.",
      inputSchema: schemat.object({
        date: schemat
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, "Data w formacie RRRR-MM-DD.")
          .optional()
          .describe("Dzień seansu w czasie polskim (Europe/Warsaw), np. 2026-12-04."),
        query: schemat.string().max(100).optional().describe("Fragment tytułu filmu, bez znaczenia wielkość liter i polskie znaki."),
        onlyAvailable: schemat.boolean().optional().describe("Tylko seanse z wolnymi miejscami (domyślnie true)."),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ date, query, onlyAvailable }) =>
      bezpiecznie(async () => {
        const repertuar = await k.pomiar.zmierz("db", () => pobierzRepertuar(k.z), "repertuar");
        const fraza = query ? bezZnakow(query.trim()) : "";
        const wyniki = repertuar.dane
          .filter((e) => !date || dzienLokalny(e.startsAt) === date)
          .filter((e) => !fraza || bezZnakow(e.movie).includes(fraza))
          .filter((e) => onlyAvailable === false || e.freeSeats > 0)
          .map(opisSeansu);
        const dzis = dzienLokalny(k.z.zegar.teraz());
        const dane = { today: dzis, todayWeekday: dzienTygodnia.format(new Date(k.z.zegar.teraz())), count: wyniki.length, events: wyniki };
        const opis =
          wyniki.length === 0
            ? "Nie znaleziono seansów dla tych filtrów."
            : wyniki.map((e) => `• ${e.movie}: ${e.startsAtLocal}, ${e.hall}, ${e.priceText}, wolne ${e.freeSeats}/${e.totalSeats} (eventId ${e.eventId})`).join("\n");
        return wynik(dane, opis);
      }),
  );

  serwer.registerTool(
    "get_seats",
    {
      title: "Wolne miejsca na seansie",
      description: "Pokazuje wolne miejsca na seansie (identyfikatory jak A1, F7: rząd i numer). Gdy soldOut = true, wolnych miejsc nie ma.",
      inputSchema: schemat.object({ eventId: schemat.string().min(1).max(64).describe("eventId z search_events.") }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ eventId }) =>
      bezpiecznie(async () => {
        // Jak GET /api/events/:id: najpierw kolejka listy oczekujących (ma pierwszeństwo do zwolnionych miejsc).
        await k.pomiar.zmierz("kolejka", () => przesunKolejkeLeniwie(k.z, eventId));
        const { dane: sala } = await k.pomiar.zmierz("db", () => pobierzSzczegoly(k.z, eventId), "sala");
        const zajete = new Set(sala.takenSeats);
        const wolne = wszystkieMiejsca({ rzedy: sala.event.rowsCount, miejscaWRzedzie: sala.event.seatsPerRow }).filter((m) => !zajete.has(m));
        const rzedy: Record<string, string[]> = {};
        for (const m of wolne) (rzedy[m.charAt(0)] ??= []).push(m);
        const dane = {
          eventId: sala.event.id,
          movie: sala.event.movie,
          startsAt: sala.event.startsAt,
          startsAtLocal: terminLokalny(sala.event.startsAt),
          hall: sala.event.hall,
          price: sala.event.price,
          priceText: formatujCene(sala.event.price),
          soldOut: sala.soldOut,
          freeCount: wolne.length,
          freeSeats: wolne,
          freeByRow: rzedy,
        };
        const opis = sala.soldOut
          ? `${sala.event.movie} (${dane.startsAtLocal}) jest wyprzedany.`
          : `${sala.event.movie} (${dane.startsAtLocal}): wolne ${wolne.length} miejsc, cena ${dane.priceText}. ` +
            Object.entries(rzedy)
              .map(([rzad, m]) => `Rząd ${rzad}: ${m.map((s) => s.slice(1)).join(", ")}`)
              .join("; ");
        return wynik(dane, opis);
      }),
  );

  serwer.registerTool(
    "reserve_seat",
    {
      title: "Zarezerwuj miejsce",
      description:
        "Rezerwuje miejsce dla użytkownika. Wymaga jego imienia (customerName) i e-maila (email): zapytaj o nie, nie zmyślaj. " +
        "Zwraca reservationId, expiresAt i paymentUrl: przekaż link użytkownikowi, bo zapłacić może tylko on. " +
        "Nieopłacona rezerwacja wygasa o expiresAt i miejsce wraca do puli.",
      inputSchema: schemat.object({
        eventId: schemat.string().min(1).max(64).describe("eventId z search_events."),
        seatId: schemat.string().min(2).max(3).describe("Miejsce z get_seats, np. F7."),
        customerName: schemat.string().min(2).max(80).describe("Imię (i nazwisko) użytkownika."),
        email: schemat.string().min(3).max(254).describe("E-mail użytkownika: tam przyjdzie bilet po opłaceniu."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (args) =>
      bezpiecznie(async () => {
        const r = await rezerwujDlaPartnera(k, args, "mcp");
        const paymentUrl = adresPlatnosci(k.origin, r);
        const dane = {
          reservationId: r.reservationId,
          expiresAt: r.expiresAt,
          expiresAtLocal: formatujGodzineZSekundami(r.expiresAt),
          paymentUrl,
          eventId: r.eventId,
          seatId: r.seatId,
          amount: r.amount,
          amountText: formatujCene(r.amount),
        };
        return wynik(
          dane,
          `Zarezerwowano miejsce ${r.seatId}. Miejsce czeka do ${dane.expiresAtLocal} (czas polski). ` +
            `Użytkownik płaci sam pod adresem: ${paymentUrl}`,
        );
      }),
  );

  serwer.registerTool(
    "get_reservation",
    {
      title: "Stan rezerwacji",
      description: "Stan rezerwacji założonej przez reserve_seat: held (czeka na płatność), paid (opłacona, z kodem biletu) albo expired.",
      inputSchema: schemat.object({ reservationId: schemat.string().min(1).max(64).describe("reservationId z reserve_seat.") }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ reservationId }) =>
      bezpiecznie(async () => {
        const stan = await stanDlaPartnera(k, reservationId);
        const w = stan.wiersz;
        const dane = {
          reservationId: w.id,
          status: stan.status,
          expiresAt: stan.expiresAt,
          expiresAtLocal: formatujGodzineZSekundami(stan.expiresAt),
          eventId: w.eventId,
          seatId: w.seatId,
          ...(stan.code ? { code: stan.code } : {}),
          ...(stan.status === "held" && w.channel === "mcp" ? { paymentUrl: adresPlatnosci(k.origin, { reservationId: w.id, eventId: w.eventId, seatId: w.seatId }) } : {}),
        };
        const opis =
          stan.status === "paid"
            ? `Opłacona. Kod biletu: ${stan.code}.`
            : stan.status === "held"
              ? `Czeka na płatność do ${dane.expiresAtLocal}.`
              : "Wygasła bez płatności, miejsce wróciło do puli.";
        return wynik(dane, opis);
      }),
  );
}

/** Dla testów i dokumentacji: nazwy narzędzi z kontraktu. */
export const NARZEDZIA_MCP = ["search_events", "get_seats", "reserve_seat", "get_reservation"] as const;

