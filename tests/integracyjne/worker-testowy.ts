// Minimalny Worker dla testów: te same handlery co route handlery Next.js i ta sama trasa
// WebSocket co worker.ts, wywoływane z bindingami z Miniflare (D1, rate limit, Durable Objecty sali i limitera).
// Pozwala testować pełną ścieżkę Request → Response.

import { zaleznosciZBindingow, type Bindingi } from "../../src/lib/db/polaczenie";
import {
  obsluzCheckout,
  obsluzListeSeansow,
  obsluzOdczytRezerwacji,
  obsluzRezerwacje,
  obsluzSaldo,
  obsluzStanZapisu,
  obsluzSzczegolySeansu,
  obsluzWebhookResend,
  obsluzWebhookStripe,
  obsluzWypisanie,
  obsluzZakup,
  obsluzZapisNaListe,
  obsluzZdrowie,
} from "../../src/lib/http/trasy";
import { obsluzMcp } from "../../src/lib/http/mcp";
import {
  obsluzListeRezerwacjiPartnera,
  obsluzNieznanaSciezkePartnera,
  obsluzPotwierdzeniePartnera,
  obsluzRejestracjeWebhooka,
  obsluzRezerwacjePartnera,
  obsluzSeansePartnera,
  obsluzSeansPartnera,
  obsluzStanRezerwacjiPartnera,
  obsluzUsuniecieWebhooka,
} from "../../src/lib/http/trasy-partnera";
import { polaczZSala } from "../../src/lib/push/polaczenie-na-zywo";
import { WZOR_SCIEZKI_NA_ZYWO } from "../../src/lib/push/protokol";

export { SalaSeansu } from "../../src/lib/push/sala-seansu";
export { LimiterZadan } from "../../src/lib/resilience/limiter-zadan";
export { BudzikOutboxu } from "../../src/lib/budzik/budzik-outboxu";

export default {
  async fetch(zadanie, env, ctx) {
    const dostawca = () => zaleznosciZBindingow(env as unknown as Bindingi, { wTle: (p) => ctx.waitUntil(p) });
    const { pathname } = new URL(zadanie.url);
    const metoda = zadanie.method;
    let m: RegExpMatchArray | null;
    if ((m = WZOR_SCIEZKI_NA_ZYWO.exec(pathname))) {
      return polaczZSala(zadanie, env.SALE, decodeURIComponent(m[1] as string), { limiter: env.RL_KANAL_IP, okresLimituS: 60 });
    }
    if (metoda === "GET" && pathname === "/api/events") return obsluzListeSeansow(zadanie, dostawca);
    if (metoda === "GET" && pathname === "/api/zdrowie") return obsluzZdrowie(dostawca);
    if (metoda === "GET" && (m = pathname.match(/^\/api\/events\/([^/]+)$/))) {
      return obsluzSzczegolySeansu(zadanie, dostawca, decodeURIComponent(m[1] as string));
    }
    if (metoda === "POST" && pathname === "/api/reservations") return obsluzRezerwacje(zadanie, dostawca);
    if (metoda === "POST" && (m = pathname.match(/^\/api\/reservations\/([^/]+)\/purchase$/))) {
      return obsluzZakup(zadanie, dostawca, decodeURIComponent(m[1] as string));
    }
    if (metoda === "POST" && (m = pathname.match(/^\/api\/reservations\/([^/]+)\/checkout$/))) {
      return obsluzCheckout(zadanie, dostawca, decodeURIComponent(m[1] as string));
    }
    if (metoda === "GET" && (m = pathname.match(/^\/api\/reservations\/([^/]+)$/))) {
      return obsluzOdczytRezerwacji(zadanie, dostawca, decodeURIComponent(m[1] as string));
    }
    if (metoda === "POST" && pathname === "/api/webhooks/stripe") return obsluzWebhookStripe(zadanie, dostawca);
    if (metoda === "POST" && pathname === "/api/webhooks/resend") return obsluzWebhookResend(zadanie, dostawca);
    if (metoda === "GET" && pathname === "/api/loyalty") return obsluzSaldo(zadanie, dostawca);
    if (metoda === "POST" && (m = pathname.match(/^\/api\/events\/([^/]+)\/waitlist$/))) {
      return obsluzZapisNaListe(zadanie, dostawca, decodeURIComponent(m[1] as string));
    }
    if ((m = pathname.match(/^\/api\/waitlist\/([^/]+)$/))) {
      const id = decodeURIComponent(m[1] as string);
      if (metoda === "GET") return obsluzStanZapisu(zadanie, dostawca, id);
      if (metoda === "DELETE") return obsluzWypisanie(zadanie, dostawca, id);
    }
    // Etap V: API partnera i serwer MCP (te same handlery co route handlery Next.js).
    if (pathname === "/api/mcp") return obsluzMcp(zadanie, dostawca);
    if (pathname.startsWith("/api/partner/v1/")) {
      const p = pathname.slice("/api/partner/v1".length);
      if (metoda === "GET" && p === "/events") return obsluzSeansePartnera(zadanie, dostawca);
      if (metoda === "GET" && (m = p.match(/^\/events\/([^/]+)$/))) return obsluzSeansPartnera(zadanie, dostawca, decodeURIComponent(m[1] as string));
      if (metoda === "POST" && p === "/reservations") return obsluzRezerwacjePartnera(zadanie, dostawca);
      if (metoda === "GET" && p === "/reservations") return obsluzListeRezerwacjiPartnera(zadanie, dostawca);
      if (metoda === "GET" && (m = p.match(/^\/reservations\/([^/]+)$/))) {
        return obsluzStanRezerwacjiPartnera(zadanie, dostawca, decodeURIComponent(m[1] as string));
      }
      if (metoda === "POST" && (m = p.match(/^\/reservations\/([^/]+)\/confirm$/))) {
        return obsluzPotwierdzeniePartnera(zadanie, dostawca, decodeURIComponent(m[1] as string));
      }
      if (metoda === "POST" && p === "/webhooks") return obsluzRejestracjeWebhooka(zadanie, dostawca);
      if (metoda === "DELETE" && (m = p.match(/^\/webhooks\/([^/]+)$/))) {
        return obsluzUsuniecieWebhooka(zadanie, dostawca, decodeURIComponent(m[1] as string));
      }
      return obsluzNieznanaSciezkePartnera(zadanie, dostawca);
    }
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Cloudflare.Env>;
