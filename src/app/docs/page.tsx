// Etap V: dokumentacja dla partnerów (API, zdarzenia i podpis, serwer MCP). Partnerzy podłączają się raz według tej
// strony, więc każdy kod, nagłówek i pole są tu dokładnie takie, jakie zwraca kod (sprawdza to tests/ui i e2e).
// Adres bazowy w przykładach to adres, pod którym strona została otwarta.

import type { Metadata } from "next";
import { headers } from "next/headers";
import type { ReactNode } from "react";
import { LIMIT_ZAPYTAN_PARTNERA } from "@/lib/config";
import { MAX_WEBHOOKOW_NA_PARTNERA } from "@/lib/db/zapytania-partnerow";
import { MAX_LIMIT_LISTY, DOMYSLNY_LIMIT_LISTY } from "@/lib/partnerzy/uslugi";
import { TIMEOUT_DOSTARCZENIA_MS } from "@/lib/partnerzy/dostarczanie";

export const metadata: Metadata = {
  title: "API dla partnerów",
  description: "Dokumentacja API partnera, powiadomień o rezerwacjach i serwera MCP Kina Pas.",
};

function Kod({ children, jezyk }: { children: string; jezyk?: string }) {
  return (
    // Przewijany w poziomie blok musi dać się przewinąć z klawiatury (WCAG 2.1.1), więc dostaje fokus.
    <pre className="dok__kod" data-jezyk={jezyk} tabIndex={0} aria-label={jezyk ? `Przykład: ${jezyk}` : "Przykład"}>
      <code>{children.trim()}</code>
    </pre>
  );
}

function Sekcja({ id, tytul, children }: { id: string; tytul: string; children: ReactNode }) {
  return (
    <section id={id} className="dok__sekcja" aria-labelledby={`${id}-tytul`}>
      <h2 id={`${id}-tytul`} className="dok__h2">
        <a href={`#${id}`} className="dok__kotwica">
          {tytul}
        </a>
      </h2>
      {children}
    </section>
  );
}

function Endpoint({ metoda, sciezka, children }: { metoda: string; sciezka: string; children: ReactNode }) {
  const id = `${metoda}-${sciezka}`.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/-+$/, "");
  return (
    <article className="dok__endpoint" id={id} aria-labelledby={`${id}-tytul`}>
      <h3 id={`${id}-tytul`} className="dok__h3">
        <span className={`dok__metoda dok__metoda--${metoda.toLowerCase()}`}>{metoda}</span> <code>{sciezka}</code>
      </h3>
      {children}
    </article>
  );
}

const BLEDY: [number, string, string][] = [
  [400, "invalid_input", "Niepoprawne dane: brak pola, zły e-mail, zły identyfikator, zły JSON. Pola z błędami są w error.details."],
  [401, "unauthorized", "Brak klucza, zły klucz albo klucz wyłączony. Odpowiedź ma nagłówek WWW-Authenticate: Bearer."],
  [402, "payment_required", "POST …/confirm dla rezerwacji założonej przez asystenta AI (MCP): płaci użytkownik linkiem paymentUrl."],
  [404, "not_found", "Nie ma takiego wydarzenia, miejsca, rezerwacji albo adresu powiadomień, także gdy należy do innego partnera."],
  [409, "seat_taken", "Miejsce jest zajęte (kupione albo z ważną rezerwacją)."],
  [409, "reservation_already_paid", "POST …/confirm dla rezerwacji opłaconej przez użytkownika kartą."],
  [409, "too_many_webhooks", `Partner ma już ${MAX_WEBHOOKOW_NA_PARTNERA} aktywnych adresów powiadomień.`],
  [410, "reservation_expired", "Rezerwacja wygasła (minął expiresAt), miejsce wróciło do puli."],
  [413, "payload_too_large", "Ciało żądania jest większe niż 4 KiB."],
  [422, "idempotency_key_reused", "Ten Idempotency-Key był już użyty z innymi danymi."],
  [429, "rate_limited", `Przekroczono limit ${LIMIT_ZAPYTAN_PARTNERA} żądań na minutę tego klucza. Nagłówek Retry-After podaje sekundy.`],
  [429, "too_many_active_reservations", "Ten e-mail klienta ma już maksymalną liczbę aktywnych rezerwacji (Retry-After)."],
  [503, "overloaded / unavailable", "Chwilowe przeciążenie albo niedostępność bazy. Ponów po Retry-After."],
];

export default async function DokumentacjaPartnera() {
  const naglowki = await headers();
  const host = naglowki.get("host") ?? "kasa-kino.jajcokgt.workers.dev";
  const lokalnie = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host);
  const base = `${naglowki.get("x-forwarded-proto") ?? (lokalnie ? "http" : "https")}://${host}`;
  const api = `${base}/api/partner/v1`;
  const timeoutS = TIMEOUT_DOSTARCZENIA_MS / 1000;

  return (
    <div className="dok">
      <h1 className="tytul-strony">API dla partnerów</h1>
      <p className="podtytul">
        Sprzedawaj bilety Kina Pas u siebie: przez API (karta A), z powiadomieniami o rezerwacjach na Twój adres (karta B)
        albo przez asystenta AI połączonego z naszym serwerem MCP (karta C). Wersja API: <code>v1</code>.
      </p>

      <nav className="dok__spis" aria-label="Spis treści">
        <ol>
          <li><a href="#start">Start: klucz, limit, odpowiedzi</a></li>
          <li><a href="#endpointy">Endpointy API</a></li>
          <li><a href="#zdarzenia">Powiadomienia o rezerwacjach</a></li>
          <li><a href="#podpis">Sprawdzanie podpisu</a></li>
          <li><a href="#mcp">Serwer MCP dla asystentów AI</a></li>
          <li><a href="#pomiar">Czas odpowiedzi (Server-Timing)</a></li>
        </ol>
      </nav>

      <Sekcja id="start" tytul="1. Start: klucz, limit, odpowiedzi">
        <p>
          Adres bazowy API: <code>{api}</code>. Wszystkie odpowiedzi to JSON (<code>application/json; charset=utf-8</code>), ciała
          żądań też (<code>Content-Type: application/json</code>).
        </p>
        <h3 className="dok__h3">Klucz API</h3>
        <p>
          Każdy partner ma jeden klucz (np. <code>partner-a</code>, <code>partner-b</code>). Wysyłaj go w każdym żądaniu, w API i w MCP:
        </p>
        <Kod>{`Authorization: Bearer <klucz>`}</Kod>
        <p>
          Klucz traktuj jak hasło: trzymaj go na swoim serwerze, nie w aplikacji klienta. U nas zapisany jest tylko jego skrót SHA-256.
          Brak klucza albo zły klucz to <code>401</code>.
        </p>
        <h3 className="dok__h3">Limit: {LIMIT_ZAPYTAN_PARTNERA} żądań na minutę na klucz</h3>
        <p>
          Limit liczy wszystkie żądania z kluczem (API i MCP razem, także te zakończone odmową) w oknie przesuwnym ostatnich 60 sekund.
          Każda odpowiedź ma nagłówki <code>X-RateLimit-Limit</code> (limit) i <code>X-RateLimit-Remaining</code> (ile zostało). Po
          przekroczeniu dostajesz <code>429</code> z nagłówkiem <code>Retry-After</code> (sekundy do zwolnienia miejsca w oknie).
        </p>
        <h3 className="dok__h3">Konwencja odpowiedzi</h3>
        <p>
          <code>2xx</code> to sukces, <code>4xx</code> to odmowa (popraw żądanie albo poczekaj), <code>5xx</code> to błąd serwera (ponów
          później). Odmowa i błąd mają zawsze to samo ciało; <code>details</code> pojawia się tylko przy błędach pól (400):
        </p>
        <Kod jezyk="json">{`{ "error": { "code": "seat_taken", "message": "Ten fotel został właśnie zajęty." } }`}</Kod>
        <div className="dok__tabela-przewijana" tabIndex={0} role="region" aria-label="Tabela (przewijana)">
          <table className="dok__tabela">
            <thead>
              <tr>
                <th scope="col">Status</th>
                <th scope="col">error.code</th>
                <th scope="col">Kiedy</th>
              </tr>
            </thead>
            <tbody>
              {BLEDY.map(([status, kod, opis]) => (
                <tr key={kod}>
                  <td>{status}</td>
                  <td>
                    <code>{kod}</code>
                  </td>
                  <td>{opis}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <h3 className="dok__h3">Czasy i kwoty</h3>
        <ul className="dok__lista">
          <li>
            <code>expiresAt</code>, <code>createdAt</code>: milisekundy od 1970 (epoch ms, UTC). <code>startsAt</code> wydarzenia: ISO 8601.
          </li>
          <li>
            Kwoty (<code>price</code>, <code>amount</code>) w groszach: <code>3200</code> to 32 zł.
          </li>
          <li>Rezerwacja trzyma miejsce do <code>expiresAt</code> (w trybie testowym ok. 2 minut), potem miejsce wraca do puli.</li>
        </ul>
      </Sekcja>

      <Sekcja id="endpointy" tytul="2. Endpointy API">
        <p>
          Przykłady zakładają <code>KLUCZ</code> w zmiennej środowiskowej: <code>export KLUCZ=kp_test_…</code>.
        </p>

        <Endpoint metoda="GET" sciezka="/api/partner/v1/events">
          <p>
            Repertuar: to samo co publiczne <code>GET /api/events</code>. Liczba wolnych miejsc ma najwyżej 5 s opóźnienia. Odpowiedź ma
            słaby <code>ETag</code>: z nagłówkiem <code>If-None-Match</code> dostaniesz <code>304</code> bez treści, gdy nic się nie zmieniło.
          </p>
          <Kod jezyk="bash">{`curl -H "Authorization: Bearer $KLUCZ" ${api}/events`}</Kod>
          <Kod jezyk="json">{`[
  { "id": "metropolis-2026-11-06", "movie": "Metropolis", "startsAt": "2026-11-06T18:30:00.000Z", "hall": "Sala 1",
    "rowsCount": 8, "seatsPerRow": 10, "price": 3200, "totalSeats": 80, "freeSeats": 78 }
]`}</Kod>
        </Endpoint>

        <Endpoint metoda="GET" sciezka="/api/partner/v1/events/:id">
          <p>
            Sala: to samo co publiczne <code>GET /api/events/:id</code>. <code>takenSeats</code> to zajęte miejsca (kupione albo z ważną
            rezerwacją), <code>soldOut</code> mówi, czy wolnych nie ma wcale. Miejsca mają postać rząd + numer: <code>A1</code>…
            <code>H10</code>. Nieznane wydarzenie: <code>404</code>.
          </p>
          <Kod jezyk="json">{`{ "event": { "id": "metropolis-2026-11-06", "movie": "Metropolis", "startsAt": "2026-11-06T18:30:00.000Z",
             "hall": "Sala 1", "rowsCount": 8, "seatsPerRow": 10, "price": 3200 },
  "takenSeats": ["D5", "F7"], "soldOut": false }`}</Kod>
        </Endpoint>

        <Endpoint metoda="POST" sciezka="/api/partner/v1/reservations">
          <p>
            Rezerwuje miejsce dla Twojego klienta. Ciało: <code>{`{ eventId, seatId, customerName, email }`}</code> (imię 2–80 znaków,
            poprawny e-mail). Odpowiedź <code>201</code>: <code>{`{ reservationId, expiresAt }`}</code>. Wyścig o to samo miejsce wygrywa
            dokładnie jedna rezerwacja, pozostałe dostają <code>409 seat_taken</code>.
          </p>
          <Kod jezyk="bash">{`curl -X POST ${api}/reservations \\
  -H "Authorization: Bearer $KLUCZ" -H "Content-Type: application/json" \\
  -H "Idempotency-Key: zamowienie-12345" \\
  -d '{"eventId":"metropolis-2026-11-06","seatId":"F7","customerName":"Jan Kowalski","email":"jan@example.com"}'`}</Kod>
          <Kod jezyk="json">{`{ "reservationId": "8c0b9a3e-5f1d-4c2a-9e7b-2d4f6a8b1c3e", "expiresAt": 1796136120000 }`}</Kod>
          <p>
            <strong>Idempotency-Key</strong> (opcjonalny, zalecany; 8–128 znaków <code>A-Z a-z 0-9 _ . : -</code>) działa jak w API
            Stripe&apos;a: ponowienie z tym samym kluczem i tymi samymi danymi zwraca tę samą odpowiedź (ten sam <code>reservationId</code>
            i <code>expiresAt</code>, nagłówek <code>Idempotent-Replayed: true</code>), także gdy żądania przyjdą równolegle i także po
            wygaśnięciu rezerwacji. Ten sam klucz z innymi danymi to <code>422 idempotency_key_reused</code>. Klucze są osobne dla
            każdego partnera. Bez klucza identyczne żądanie (to samo miejsce, imię i e-mail) w czasie ważności rezerwacji też oddaje
            tę samą rezerwację.
          </p>
          <p>
            Odmowy: <code>400</code> złe pola, <code>404</code> nie ma wydarzenia albo miejsca, <code>409</code> miejsce zajęte,
            <code> 422</code> klucz idempotencji z innymi danymi, <code>429</code> limit.
          </p>
        </Endpoint>

        <Endpoint metoda="POST" sciezka="/api/partner/v1/reservations/:id/confirm">
          <p>
            Sprzedaż przez Ciebie, bez płatności u nas (rozliczamy się raz w miesiącu). Odpowiedź <code>200</code>:{" "}
            <code>{`{ code }`}</code>, czyli kod biletu dla klienta. Ponowienie zwraca ten sam kod. Po <code>expiresAt</code>:{" "}
            <code>410 reservation_expired</code> i miejsce nie jest sprzedane. Rezerwacji założonej przez asystenta AI (MCP) nie
            potwierdzasz: płaci za nią użytkownik (<code>402 payment_required</code>).
          </p>
          <Kod jezyk="bash">{`curl -X POST -H "Authorization: Bearer $KLUCZ" ${api}/reservations/$ID/confirm`}</Kod>
          <Kod jezyk="json">{`{ "code": "7K2M-QX9D" }`}</Kod>
        </Endpoint>

        <Endpoint metoda="GET" sciezka="/api/partner/v1/reservations/:id">
          <p>
            Stan rezerwacji: <code>{`{ status, expiresAt, code? }`}</code>. <code>status</code> jak w etapie II: <code>held</code> (czeka
            do <code>expiresAt</code>), <code>paid</code> (sprzedana: przez Ciebie albo opłacona przez użytkownika; wtedy jest{" "}
            <code>code</code>), <code>expired</code> (wygasła bez sprzedaży). Widzisz tylko rezerwacje założone swoim kluczem (API i MCP);
            każda inna to <code>404</code>.
          </p>
          <Kod jezyk="json">{`{ "status": "paid", "expiresAt": 1796136120000, "code": "7K2M-QX9D" }`}</Kod>
        </Endpoint>

        <Endpoint metoda="GET" sciezka="/api/partner/v1/reservations">
          <p>
            Twoje rezerwacje od najnowszej (także założone przez asystenta AI), stronicowane: <code>?limit=</code> (1–{MAX_LIMIT_LISTY},
            domyślnie {DOMYSLNY_LIMIT_LISTY}) i <code>?cursor=</code> z <code>nextCursor</code> poprzedniej strony (<code>null</code> = koniec).
          </p>
          <Kod jezyk="json">{`{ "data": [ { "reservationId": "8c0b…", "eventId": "metropolis-2026-11-06", "seatId": "F7", "status": "paid",
             "expiresAt": 1796136120000, "createdAt": 1796136000000, "amount": 3200, "channel": "api", "code": "7K2M-QX9D" } ],
  "nextCursor": null }`}</Kod>
        </Endpoint>

        <Endpoint metoda="POST" sciezka="/api/partner/v1/webhooks">
          <p>
            Adres, na który wysyłamy zdarzenia o Twoich rezerwacjach. Ciało <code>{`{ url }`}</code> (tylko <code>https://</code>, bez
            loginu i hasła w adresie). Odpowiedź <code>201</code>: <code>{`{ webhookId, secret }`}</code>. Sekret pokazujemy przy
            rejestracji: zapisz go, służy do sprawdzania podpisu. Ten sam aktywny adres drugi raz: <code>200</code> z tym samym{" "}
            <code>webhookId</code> i sekretem. Najwyżej {MAX_WEBHOOKOW_NA_PARTNERA} aktywnych adresów; każde zdarzenie idzie na każdy z nich.
          </p>
          <Kod jezyk="bash">{`curl -X POST ${api}/webhooks -H "Authorization: Bearer $KLUCZ" -H "Content-Type: application/json" \\
  -d '{"url":"https://webhook.site/twoj-adres"}'`}</Kod>
          <Kod jezyk="json">{`{ "webhookId": "wh_0f6c2b8e-…", "secret": "whsec_…" }`}</Kod>
        </Endpoint>

        <Endpoint metoda="DELETE" sciezka="/api/partner/v1/webhooks/:id">
          <p>
            Wyłącza wysyłanie na ten adres od razu, także zdarzeń, które czekały na ponowienie. Odpowiedź <code>200</code>:{" "}
            <code>{`{ webhookId, status: "disabled" }`}</code> (ponowne wyłączenie też 200). Cudzy albo nieistniejący adres: <code>404</code>.
          </p>
        </Endpoint>
      </Sekcja>

      <Sekcja id="zdarzenia" tytul="3. Powiadomienia o rezerwacjach">
        <p>
          Zdarzenia dotyczą rezerwacji założonych Twoim kluczem, w API i przez MCP, i idą na adresy aktywne w chwili zdarzenia. Wysyłamy
          je jako <code>POST</code> z ciałem JSON:
        </p>
        <div className="dok__tabela-przewijana" tabIndex={0} role="region" aria-label="Tabela (przewijana)">
          <table className="dok__tabela">
            <thead>
              <tr>
                <th scope="col">type</th>
                <th scope="col">Kiedy</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>
                  <code>ticket.purchased</code>
                </td>
                <td>
                  Bilet sprzedany: potwierdziłeś sprzedaż (<code>…/confirm</code>) albo użytkownik zapłacił za miejsce zarezerwowane przez
                  asystenta AI. W <code>data</code> jest <code>code</code> biletu.
                </td>
              </tr>
              <tr>
                <td>
                  <code>reservation.expired</code>
                </td>
                <td>
                  Rezerwacja wygasła bez sprzedaży: kilka sekund po <code>expiresAt</code> (gdy użytkownik był w trakcie płatności, po
                  sprawdzeniu, że nie zdążył zapłacić).
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <Kod jezyk="json">{`{
  "id": "evt_3f9a1c0b7d2e4f6a8b0c1d2e",
  "type": "ticket.purchased",
  "createdAt": 1796136060000,
  "data": {
    "reservationId": "8c0b9a3e-5f1d-4c2a-9e7b-2d4f6a8b1c3e",
    "eventId": "metropolis-2026-11-06",
    "seatId": "F7",
    "status": "paid",
    "expiresAt": 1796136120000,
    "amount": 3200,
    "channel": "api",
    "code": "7K2M-QX9D"
  }
}`}</Kod>
        <p>
          <code>data.status</code> to <code>paid</code> albo <code>expired</code>; <code>data.channel</code> mówi, skąd była rezerwacja:{" "}
          <code>api</code> albo <code>mcp</code> (asystent AI). Nagłówki: <code>Content-Type: application/json</code>,{" "}
          <code>X-Timestamp</code> (sekundy od 1970), <code>X-Signature</code> (podpis), <code>X-Event-Id</code>, <code>X-Event-Type</code>,{" "}
          <code>X-Webhook-Id</code>.
        </p>
        <h3 className="dok__h3">Dostarczanie</h3>
        <ul className="dok__lista">
          <li>
            Odpowiedz <code>2xx</code> w ciągu {timeoutS} s, gdy przyjmiesz zdarzenie. Treść odpowiedzi nie ma znaczenia; przekierowań nie
            śledzimy.
          </li>
          <li>
            Każda inna odpowiedź albo brak odpowiedzi to ponowienie po 1, 2, 4, 8, 16, 32 i 60 minutach (najwyżej 8 prób w ciągu ok. 2 godzin).
          </li>
          <li>
            Gwarantujemy dostarczenie co najmniej raz: to samo zdarzenie może przyjść drugi raz z tym samym <code>id</code>. Zapamiętuj{" "}
            <code>id</code> i ignoruj powtórki. Kolejność zdarzeń nie jest gwarantowana: porównuj <code>createdAt</code>.
          </li>
        </ul>
      </Sekcja>

      <Sekcja id="podpis" tytul="4. Sprawdzanie podpisu">
        <p>
          <code>X-Signature</code> to HMAC-SHA256 z tekstu <code>{"`${X-Timestamp}.${ciało}`"}</code> zapisany szesnastkowo (małe litery).
          Kluczem HMAC jest cały sekret z rejestracji adresu, razem z przedrostkiem <code>whsec_</code>, jako tekst UTF-8. Tak samo Stripe
          podpisuje swoje zdarzenia. Licz podpis z surowego ciała (bajtów, które przyszły), a nie z ponownie zserializowanego JSON-a, i
          odrzucaj zdarzenia ze starym <code>X-Timestamp</code> (np. starsze niż 5 minut), żeby nikt nie mógł ich odtworzyć.
        </p>
        <Kod jezyk="javascript">{`// Node.js (Express): surowe ciało, porównanie w stałym czasie.
import crypto from "node:crypto";
import express from "express";

const SEKRET = process.env.KINO_WEBHOOK_SECRET; // whsec_… z POST /api/partner/v1/webhooks
const app = express();

app.post("/kino", express.raw({ type: "application/json" }), (req, res) => {
  const timestamp = req.get("X-Timestamp") ?? "";
  const podpis = req.get("X-Signature") ?? "";
  const oczekiwany = crypto.createHmac("sha256", SEKRET).update(\`\${timestamp}.\${req.body}\`).digest("hex");
  const zgodny = podpis.length === oczekiwany.length &&
    crypto.timingSafeEqual(Buffer.from(podpis), Buffer.from(oczekiwany));
  const swiezy = Math.abs(Date.now() / 1000 - Number(timestamp)) < 300;
  if (!zgodny || !swiezy) return res.status(400).send("zły podpis");
  const zdarzenie = JSON.parse(req.body.toString("utf8"));
  // … zapisz zdarzenie.id, żeby zignorować powtórkę …
  res.sendStatus(204);
});`}</Kod>
        <Kod jezyk="python">{`# Python (Flask)
import hashlib, hmac, os, time
from flask import Flask, request

SEKRET = os.environ["KINO_WEBHOOK_SECRET"].encode()
app = Flask(__name__)

@app.post("/kino")
def kino():
    timestamp = request.headers.get("X-Timestamp", "")
    oczekiwany = hmac.new(SEKRET, f"{timestamp}.".encode() + request.get_data(), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(oczekiwany, request.headers.get("X-Signature", "")):
        return "zły podpis", 400
    if abs(time.time() - int(timestamp or 0)) > 300:
        return "stare zdarzenie", 400
    zdarzenie = request.get_json()
    return "", 204`}</Kod>
        <p>
          Do testów wystarczy <a href="https://webhook.site" rel="noreferrer">webhook.site</a>: zarejestruj jego adres i zobaczysz każde
          zdarzenie z nagłówkami.
        </p>
      </Sekcja>

      <Sekcja id="mcp" tytul="5. Serwer MCP dla asystentów AI">
        <p>
          Asystent AI (np. Claude) łączy się z serwerem MCP pod <code>{base}/api/mcp</code> (transport Streamable HTTP, bez sesji) z tym
          samym kluczem w nagłówku <code>Authorization: Bearer &lt;klucz&gt;</code>. Żądania MCP liczą się do tego samego limitu{" "}
          {LIMIT_ZAPYTAN_PARTNERA}/min. Użytkownik pisze „znajdź mi wolne miejsce na piątek”, asystent szuka seansu, pokazuje miejsca,
          rezerwuje i podaje link do płatności. <strong>Asystent nie może zapłacić</strong>: płaci użytkownik pod{" "}
          <code>paymentUrl</code>, a Ty dostajesz wtedy <code>ticket.purchased</code>.
        </p>
        <div className="dok__tabela-przewijana" tabIndex={0} role="region" aria-label="Tabela (przewijana)">
          <table className="dok__tabela">
            <thead>
              <tr>
                <th scope="col">Narzędzie</th>
                <th scope="col">Wejście</th>
                <th scope="col">Wynik</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>
                  <code>search_events</code>
                </td>
                <td>
                  <code>date?</code> (RRRR-MM-DD, czas polski), <code>query?</code> (fragment tytułu), <code>onlyAvailable?</code> (domyślnie
                  true)
                </td>
                <td>
                  <code>today</code>, <code>events[]</code>: <code>eventId</code>, <code>movie</code>, <code>startsAt</code>,{" "}
                  <code>startsAtLocal</code>, <code>hall</code>, <code>price</code>, <code>freeSeats</code>
                </td>
              </tr>
              <tr>
                <td>
                  <code>get_seats</code>
                </td>
                <td>
                  <code>eventId</code>
                </td>
                <td>
                  <code>freeSeats[]</code>, <code>freeByRow</code>, <code>soldOut</code>, <code>price</code>
                </td>
              </tr>
              <tr>
                <td>
                  <code>reserve_seat</code>
                </td>
                <td>
                  <code>eventId</code>, <code>seatId</code>, <code>customerName</code>, <code>email</code>
                </td>
                <td>
                  <code>reservationId</code>, <code>expiresAt</code>, <code>paymentUrl</code> (oraz <code>expiresAtLocal</code>,{" "}
                  <code>amount</code>)
                </td>
              </tr>
              <tr>
                <td>
                  <code>get_reservation</code>
                </td>
                <td>
                  <code>reservationId</code>
                </td>
                <td>
                  <code>status</code> (held, paid, expired), <code>expiresAt</code>, <code>code?</code>, <code>paymentUrl?</code>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <p>
          Wyniki mają tekst dla modelu i <code>structuredContent</code> z tymi samymi danymi. Odmowa (np. zajęte miejsce) to wynik z{" "}
          <code>isError: true</code> i <code>{`{ "error": { "code", "message" } }`}</code>, z tymi samymi kodami co w API.
        </p>
        <h3 className="dok__h3">Jak podłączyć</h3>
        <ul className="dok__lista">
          <li>
            <strong>MCP Inspector</strong>: <code>npx @modelcontextprotocol/inspector</code>, transport <em>Streamable HTTP</em>, URL{" "}
            <code>{base}/api/mcp</code>, w <em>Authentication</em> nagłówek <code>Authorization</code> z wartością{" "}
            <code>Bearer &lt;klucz&gt;</code>.
          </li>
          <li>
            <strong>Claude Code</strong>:
            <Kod jezyk="bash">{`claude mcp add --transport http kino-pas ${base}/api/mcp --header "Authorization: Bearer $KLUCZ"`}</Kod>
          </li>
          <li>
            <strong>Claude (connector)</strong>: dodaj własny connector z adresem <code>{base}/api/mcp</code> i nagłówkiem{" "}
            <code>Authorization</code>. Klient, który nie umie wysłać nagłówka, może połączyć się przez{" "}
            <code>npx mcp-remote {base}/api/mcp --header &quot;Authorization: Bearer $KLUCZ&quot;</code>.
          </li>
        </ul>
      </Sekcja>

      <Sekcja id="pomiar" tytul="6. Czas odpowiedzi (Server-Timing)">
        <p>
          Każda odpowiedź API i MCP ma nagłówek <code>Server-Timing</code> z czasem etapów po naszej stronie, np.{" "}
          <code>auth;dur=0;desc=&quot;cache&quot;, limit;dur=6, db;dur=9, total;dur=17</code> (milisekundy): sprawdzenie klucza, limit,
          baza danych i całość. Widać go w DevTools (Network → Timing). Gdy coś działa wolno, podaj nam te wartości: od razu widać, który
          etap jest wąskim gardłem.
        </p>
      </Sekcja>
    </div>
  );
}
