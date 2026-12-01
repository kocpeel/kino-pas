# Kino Pas: kasa biletowa (etapy I–V)

Rezerwacja i płatność kartą przez Stripe Checkout (tryb testowy) za bilety na 3 seanse (2 sale, 8 × 10 foteli). Next.js 16 na Cloudflare Workers
przez adapter OpenNext, baza D1, ścisły rate limiting na Durable Object (plus binding Workers Rate Limiting), mapa sali na żywo
przez Durable Object + WebSocket (`worker.ts`), sprzątanie wygasłych rezerwacji przez osobny Worker z Cron Triggerem.

- Wdrożenie: https://kasa-kino.jajcokgt.workers.dev (Cron: Worker `kasa-kino-sprzatanie`: co minutę sprzątanie
  i kontrola zdrowia, raz na dobę retencja danych osobowych)
- Zdrowie: `GET /api/zdrowie`
- Kontrakt API: [docs/kontrakt-api.md](docs/kontrakt-api.md); dla partnerów (etap V: API z kluczem, powiadomienia, serwer MCP) strona `/docs`
- Wydajność (etap V: pomiar w percentylach, `Server-Timing`, plany zapytań i indeksy): [docs/wydajnosc.md](docs/wydajnosc.md)
- Kontrakt wewnętrzny etapu II (strony powrotu, zapis płatności, outbox, inbox): [docs/kontrakt-wewnetrzny.md](docs/kontrakt-wewnetrzny.md)
- Lista zagrożeń (Stripe jako cudzy system): [docs/zagrozenia.md](docs/zagrozenia.md)
- Decyzje projektowe (wyścigi, TTL, idempotencja, odporność, wycieki): [docs/decyzje.md](docs/decyzje.md)
- Treść zadania: [task1.txt](task1.txt)

## Szybki start (lokalnie)

Wymagania: Node.js 22+.

```bash
npm install
npm run db:migrate:local
npm run db:seed:local
npm run dev
```

Aplikacja: http://localhost:3000. `next dev` dostaje bindingi (D1, rate limit, vars) z `wrangler.jsonc`
przez `initOpenNextCloudflareForDev`. Lokalna baza leży w `.wrangler/state`.
`npm run dev` uruchamia dwa procesy: `next dev` i Worker sali (`workers/sala-dev`, port 8789) z Durable Objectem,
więc mapa na żywo (WebSocket) działa także lokalnie. Same `npm run dev:next` startuje tylko Next.js (mapa wtedy odpytuje).
Krótszy TTL do ręcznych testów i klucze Stripe'a: skopiuj `.dev.vars.example` do `.dev.vars` (poza gitem).

Płatność lokalnie (karty testowe: `4242 4242 4242 4242` udana, `4000 0000 0000 0002` odmowa,
`4000 0025 0000 3155` 3D Secure; data w przyszłości, dowolny CVC). Webhooki z sandboksu Stripe'a na localhost
przekazuje Stripe CLI, a jego sekret wpisz jako `STRIPE_WEBHOOK_SECRET`:

```bash
stripe listen --forward-to localhost:3000/api/webhooks/stripe
```

Bez Stripe CLI (dowolny `STRIPE_WEBHOOK_SECRET` w `.dev.vars`):

```bash
npm run stripe:nasluch
```

Podgląd zbudowanego Workera w prawdziwym runtime (workerd):

```bash
npm run preview
```

Cron lokalnie (ta sama lokalna baza; sprzątanie, outbox do Stripe'a i kontrola zdrowia; klucz Stripe'a w
`workers/sprzatanie/.dev.vars`), wywołanie: `curl "http://localhost:8787/__scheduled?cron=*+*+*+*+*"`:

```bash
npm run cron:dev
```

## Partnerzy (etap V)

Klucz API partnera (np. `partner-a`, `partner-b` dla prowadzącego). Klucz trafia tylko do `.env.partnerzy` (poza gitem),
w bazie jest jego skrót SHA-256. Ponowne wywołanie podmienia klucz (stary przestaje działać najpóźniej po 60 s):

```bash
npm run partner:klucz -- partner-a "Partner A" --lokalnie   # albo --staging, --produkcja
```

Dokumentacja dla partnerów: `/docs`. Serwer MCP: `POST /api/mcp` z nagłówkiem `Authorization: Bearer <klucz>`, np. w Claude Code:
`claude mcp add --transport http kino-pas http://localhost:3000/api/mcp --header "Authorization: Bearer <klucz>"`.

Pomiar latencji API partnera w percentylach (p50/p95/p99, z rozbiciem na etapy z `Server-Timing`) i eksperyment z indeksami:

```bash
npm run pomiar -- --base https://kasa-kino-staging.jajcokgt.workers.dev --klucz PARTNER_A_KEY_STAGING --tempo 0
npm run pomiar:indeksy
```

## Testy

| Komenda | Co | Środowisko |
|---|---|---|
| `npm run test:unit` | domena, układ sali, walidacja, mapowanie błędów, odporność, statyczny test wycieków | Node |
| `npm run test:int` | W1–W6 (współbieżność), wygasanie, idempotencja, odporność, kontrakt, Cron, kanał na żywo (Durable Object + WebSocket), płatności: sesja, webhook, inbox, outbox, płatność po czasie, partnerzy i MCP (etap V: klucz, limit 60/min, idempotencja, sprzedaż, zdarzenia z podpisem), plany zapytań (EXPLAIN) | workerd + prawdziwy D1 (`@cloudflare/vitest-plugin`), Stripe bez sieci |
| `npm run test:ui` | komponenty: Fotel, MapaSali, Formularz, Licznik, strona powrotu, hooki (timery po odmontowaniu) | jsdom + Testing Library |
| `npm run test:e2e` | ścieżka A → B → C z płatnością, przerwana płatność, spóźniony webhook, płatność po czasie, wygaśnięcie (TTL 8 s), dwie sesje, odświeżanie, telefon, axe, klawiatura, repertuar po „Wstecz", mapa na żywo, `/docs`, API partnera, asystent AI (MCP) z płatnością użytkownika | Playwright + `npm run dev` (środowisko `e2e`) + sztuczny Stripe (`tests/e2e/sztuczny-stripe.mjs`), bez sekretów |
| `npm run test:e2e:push` | build produkcyjny: mapa na żywo bez odpytywania, Content-Security-Policy z nonce'em | Playwright + zbudowana aplikacja w workerd |
| `npm run test:obciazenie` | W1 (50 osób o jeden fotel), W2 (80 o różne), W3 (20 równoległych „Zapłać”), W4 (20 × ten sam webhook), W5 (płatność w wyścigu z nową rezerwacją), odczyty: niezmienniki pod prawdziwym opóźnieniem | Node + środowisko `staging` w Cloudflare (`BASE_URL=…`, `STRIPE_WEBHOOK_SECRET=…`) |
| `npm run typecheck`, `npm run lint:wycieki`, `npm run lint:sekrety` | TypeScript, stan na poziomie modułu, klucze Stripe'a i partnerów w repozytorium i plikach przeglądarki | Node |

`npm test` uruchamia testy jednostkowe, integracyjne i UI; CI (`.github/workflows/testy.yml`) robi to samo plus e2e
przy każdym pushu na `feature`/`main`. E2E potrzebuje przeglądarki:
`npx playwright install chromium` albo zainstalowany Chrome/Edge: `PW_CHANNEL=chrome npm run test:e2e`.

## Wdrożenie na Cloudflare

Jednorazowo:

1. Dane dostępowe: skopiuj `.env.cloudflare.example` do `.env.cloudflare` (poza gitem) i wpisz `CLOUDFLARE_API_TOKEN`
   oraz `CLOUDFLARE_ACCOUNT_ID`. Skrypty zdalne (`deploy`, `cron:deploy`, `db:*:remote`, `cf:whoami`) czytają go przez
   `scripts/cloudflare.mjs`. Bez tego pliku działa `npx wrangler login`. Nie wpisuj tokena do `.env`: Next.js/OpenNext
   wczytują ten plik do aplikacji.
2. Utwórz bazę: `npx wrangler d1 create kasa-kino-db` (albo w dashboardzie) i wpisz jej `database_id`
   w **obu** plikach: `wrangler.jsonc` i `workers/sprzatanie/wrangler.jsonc`.
3. Schemat i dane:

   ```bash
   npm run db:migrate:remote
   npm run db:seed:remote
   ```

Każde wdrożenie:

```bash
npm run deploy
npm run cron:deploy
```

Stripe (wyłącznie tryb testowy; klucz `sk_live_` wyłącza płatności). Sekrety są na serwerze, a nie w repozytorium:

1. Klucz w obu Workerach. Worker z Cronem wysyła zwroty i pilnuje sesji:

   ```bash
   node scripts/cloudflare.mjs wrangler secret put STRIPE_SECRET_KEY
   node scripts/cloudflare.mjs wrangler secret put STRIPE_SECRET_KEY --config workers/sprzatanie/wrangler.jsonc
   ```

2. Endpoint w panelu Stripe (tryb testowy): `https://<adres>/api/webhooks/stripe`, zdarzenia
   `checkout.session.completed`, `checkout.session.async_payment_succeeded` i `checkout.session.expired`
   (ostatnie niczego nie zmienia, ale bez płatności pokazuje w panelu Stripe'a, że dostarczanie działa). Jego sekret:

   ```bash
   node scripts/cloudflare.mjs wrangler secret put STRIPE_WEBHOOK_SECRET
   ```

3. Nauczyciel jako członek zespołu w panelu Stripe, z dostępem tylko do odczytu.

Etap III: punkty w Voucherify i mail przez Resend (wyłącznie tryby testowe). Bez tych sekretów płatność bez punktów
działa dalej, a punkty i maile czekają (503 albo job w outboksie).

1. Voucherify: konto (60 dni za darmo), projekt Sandbox, klucze z Project Settings → Application Keys. Kampanię
   lojalnościową zakłada `npm run voucherify:kampania` (wypisuje jej ID). Sekrety w obu Workerach:

   ```bash
   node scripts/cloudflare.mjs wrangler secret put VOUCHERIFY_APP_ID
   node scripts/cloudflare.mjs wrangler secret put VOUCHERIFY_SECRET_KEY
   node scripts/cloudflare.mjs wrangler secret put VOUCHERIFY_CAMPAIGN_ID
   ```

   (to samo z `--config workers/sprzatanie/wrangler.jsonc`; `VOUCHERIFY_API_URL`, gdy klaster nie jest europejski).
2. Resend: klucz API w Workerze z Cronem (wysyła maile) i webhook `https://<adres>/api/webhooks/resend` ze zdarzeniami
   `email.delivered`, `email.bounced`, `email.failed`. Webhook zakłada się w panelu Resend (Webhooks → Add Endpoint),
   bo klucz z prawem tylko do wysyłki nie zarządza webhookami; jego sekret (`whsec_…`) trafia do głównego Workera:

   ```bash
   node scripts/cloudflare.mjs wrangler secret put RESEND_API_KEY --config workers/sprzatanie/wrangler.jsonc
   node scripts/cloudflare.mjs wrangler secret put RESEND_WEBHOOK_SECRET
   ```

   Bez własnej domeny Resend dostarcza tylko na adres właściciela konta i na adresy testowe, np. `delivered+jan@resend.dev`.

Etap IV: lista oczekujących (`POST /api/events/:id/waitlist`, `GET`/`DELETE /api/waitlist/:id`, `soldOut` w szczegółach
wydarzenia, wydarzenie testowe `waitlist-test` z dwoma miejscami z migracji 0007). Mail z ofertą wychodzi od razu, więc
`RESEND_API_KEY` jest teraz także w głównym Workerze:

```bash
node scripts/cloudflare.mjs wrangler secret put RESEND_API_KEY
```

Joby outboxu w terminie (zwrot punktów po `expiresAt`, przesunięcie kolejki, mail z ofertą) wykonuje Durable Object
`BudzikOutboxu` (binding `BUDZIK`, migracja Durable Objectów `v3` w `wrangler.jsonc`); Cron co minutę zostaje siatką.

Tryb oceny etapu (`wrangler.jsonc`): TTL `"120"` (expiresAt ok. 2 min) i limit tylko zalewu z jednego IP (50 prób / 10 s),
bez limitów na e-mail (`docs/decyzje.md`, sekcja 12). Po ocenie: TTL `"900"` i limity docelowe z komentarzy w
`wrangler.jsonc`, potem ponowne wdrożenie.

Środowisko testów obciążeniowych (osobny Worker `kasa-kino-staging` i baza `kasa-kino-db-staging`, wpis `staging`
w `wrangler.jsonc`):

```bash
npm run staging:deploy
npm run staging:db
BASE_URL=https://kasa-kino-staging.jajcokgt.workers.dev STRIPE_WEBHOOK_SECRET=whsec_... npm run test:obciazenie
```

Alerty (opcjonalnie): Worker sprzątający co minutę sprawdza `/api/zdrowie`. Problemy zawsze trafiają do Workers Logs
(linia JSON z polem `alert`). Powiadomienia na Slack/Discord: utwórz webhook i zapisz jego adres jako sekret:

```bash
node scripts/cloudflare.mjs wrangler secret put ALERT_WEBHOOK_URL --config workers/sprzatanie/wrangler.jsonc
```

## Struktura

```
migrations/                   0001 schemat (events, seats, CHECK), 0002 indeks zajętych, 0003 sekret rezerwacji, 0004 stan alertów, 0005 płatności (cena, reservations, outbox, inbox)
seed/generuj-seed.ts          3 seanse × 80 foteli (→ seed/seed.sql)
src/app/                      strony (repertuar, mapa, formularz, licznik, bilet) i cienkie route handlery
src/components/               ui/, repertuar/, sala/, rezerwacja/, bilet/, uklad/
src/hooks/                    usePolling, useCountdown, useNaZywo (WebSocket)
src/lib/domain/               czysta logika: układ sali, walidacja, rezerwacja, płatność, worker outboxu, błędy
src/lib/platnosci/            jedyne miejsce ze Stripe'em (SDK, klucz testowy, bezpiecznik, podpis webhooka)
src/lib/db/                   zapytania D1 (jedyne miejsce z SQL) i bindingi
src/lib/http/                 wrapper tras, walidacja wejścia, odpowiedzi, odczyty z cache
src/lib/resilience/           timeout, rate limit (ścisły na Durable Object), load shedding, ograniczony cache
src/lib/push/                 Durable Object sali, trasa WebSocket, protokół kanału na żywo
worker.ts                     własny Worker: OpenNext + CSP z nonce'em + /api/events/:id/live + Durable Objecty
src/lib/klient/               fetch z timeoutem/retry/idempotencją, sessionStorage
workers/sprzatanie/           Worker z Cronami: sprzątanie, retencja, zdrowie i alerty (ta sama baza D1)
workers/sala-dev/             Worker sali tylko do `npm run dev` (nie wdrażany)
scripts/dev.mjs               `npm run dev`: Next.js + Worker sali obok siebie
scripts/stripe-nasluch.mjs    zamiennik `stripe listen` do pracy lokalnej
tests/                        jednostkowe/, integracyjne/, ui/, e2e/, e2e-push/, obciazenie/
```
