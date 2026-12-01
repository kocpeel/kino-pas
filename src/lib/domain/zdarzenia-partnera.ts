// Etap V, karta B: kształt zdarzeń dla partnera i ich podpis. Bez Next.js i bez Cloudflare.
//
// Zdarzenie: { id, type, createdAt, data }. Podpis jak u Stripe'a: X-Signature = HMAC-SHA256(sekret,
// `${X-Timestamp}.${ciało}`) zapisany szesnastkowo, X-Timestamp w sekundach. Kluczem HMAC jest cały sekret
// adresu (tekst `whsec_…` w UTF-8), który partner dostał przy rejestracji.

import {
  idZdarzeniaPartnera,
  type DaneZdarzeniaPartnera,
  type TypZdarzeniaPartnera,
  type ZdarzeniePartnera,
} from "../db/zapytania-partnerow";

interface RezerwacjaDoZdarzenia {
  id: string;
  eventId: string;
  seatId: string;
  amount: number;
  expiresAt: number;
  channel: "api" | "mcp" | null;
}

export async function zdarzenieDlaPartnera(
  type: TypZdarzeniaPartnera,
  r: RezerwacjaDoZdarzenia,
  teraz: number,
  code?: string,
): Promise<ZdarzeniePartnera> {
  const data: DaneZdarzeniaPartnera = {
    reservationId: r.id,
    eventId: r.eventId,
    seatId: r.seatId,
    status: type === "ticket.purchased" ? "paid" : "expired",
    expiresAt: r.expiresAt,
    amount: r.amount,
    channel: r.channel ?? "api",
    ...(type === "ticket.purchased" && code ? { code } : {}),
  };
  return { id: await idZdarzeniaPartnera(type, r.id), type, createdAt: teraz, data };
}

function szesnastkowo(bajty: ArrayBuffer): string {
  return Array.from(new Uint8Array(bajty), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** HMAC-SHA256 z tekstu `${timestamp}.${cialo}`, szesnastkowo (nagłówek X-Signature). */
export async function podpiszZdarzenie(sekret: string, timestamp: number | string, cialo: string): Promise<string> {
  const klucz = await crypto.subtle.importKey("raw", new TextEncoder().encode(sekret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  return szesnastkowo(await crypto.subtle.sign("HMAC", klucz, new TextEncoder().encode(`${timestamp}.${cialo}`)));
}

/** Nowy sekret adresu: 32 losowe bajty (base64url) z przedrostkiem, jak u Stripe'a. */
export function nowySekretWebhooka(): string {
  const bajty = crypto.getRandomValues(new Uint8Array(32));
  const b64 = btoa(String.fromCharCode(...bajty)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return `whsec_${b64}`;
}
