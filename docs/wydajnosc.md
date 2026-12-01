# Wydajność etapu V: pomiar i indeksy

Etap V otwiera system dla partnerów, a partner liczy czas odpowiedzi w swoim kodzie. Zgodnie z S02E01 („najpierw zmierz”)
i S02E02 („sprawdzaj plan, nie zakładaj”) API partnera i serwer MCP zostały zmierzone, a każde gorące zapytanie ma
sprawdzony plan. Narzędzia zostają w repozytorium, żeby pomiar dało się powtórzyć w tych samych warunkach.

## Cel (performance budget), ustalony przed optymalizacją

| Co | Cel | Skąd |
|---|---|---|
| API partnera i MCP, czas po stronie serwera (`Server-Timing: total`) | p95 < 150 ms | nasz wybór: kilka podróży do D1 i Durable Objectu |
| Ten sam czas u klienta w Polsce (z siecią) | p95 < 300 ms | przykład ze slajdu 15 („Odpowiedź API (p95) < 300 ms”) |
| Zdarzenie `reservation.expired` | najpóźniej 30 s po `expiresAt` | jak terminy etapu IV (mail z ofertą) |

Percentyle, a nie średnia: p50 to typowe żądanie, p95 i p99 to te pechowe. Partner robi wiele żądań, więc ogon dotyczy
prawie każdej jego sesji (slajd 8).

## Narzędzia

| Narzędzie | Co mierzy |
|---|---|
| Nagłówek `Server-Timing` na każdej odpowiedzi API partnera i MCP (`src/lib/http/pomiar.ts`) | czas etapów po stronie serwera: `auth` (klucz), `limit` (limiter klucza), `kolejka` (lista oczekujących), `db`, `mcp`, `total`. Widać go w DevTools → Network → Timing. W Workerze zegar stoi podczas obliczeń, więc etap bez I/O pokazuje 0: liczy się czekanie na bazę, obiekt i sieć. |
| `npm run pomiar -- --base <adres> --klucz <ZMIENNA_Z_.env.partnerzy>` (`scripts/pomiar.mjs`) | N żądań na scenariusz, percentyle metodą najbliższej rangi (slajd 9) u klienta i dla każdego etapu z `Server-Timing`, z rozgrzewką (te same warunki przed i po) |
| `tests/integracyjne/plany-zapytan.test.ts` | `EXPLAIN QUERY PLAN` dla **każdego** zdania SQL, które aplikacja wykonuje w typowych scenariuszach (podsłuch `prepare`), i czerwony test przy pełnym skanie dużej tabeli albo sortowaniu w pamięci |
| `npm run pomiar:indeksy` (`scripts/pomiar-indeksow.mjs`) | slajdy 7–8 i 15 na naszym schemacie: lista rezerwacji partnera przy 200 000 wierszach w trzech wariantach indeksu, plus koszt indeksów przy zapisie |

## Pomiar API partnera: przed i po (staging na Cloudflare, 1 grudnia 2026)

Warunki: `kasa-kino-staging.jajcokgt.workers.dev` (Worker i D1 jak na produkcji, limit klucza podniesiony do pomiaru),
150 żądań na scenariusz, z Polski, po kolei. Liczby w milisekundach.

### Krok 1: stan wyjściowy (bez pamięci kluczy)

| Scenariusz | klient p50 / p95 / p99 | serwer `total` p50 / p95 | `auth` p50 | `limit` p50 | `kolejka` p50 | `db` p50 |
|---|---|---|---|---|---|---|
| GET /events | 95 / 127 / 496 | 46 / 56 | 10 | **36** | – | 0 (cache) |
| GET /events/:id | 109 / 130 / 157 | 54 / 66 | 9 | **36** | 8 | 0 |
| MCP `search_events` | 104 / 138 / 244 | 44 / 55 | 9 | **36** | – | 0 |
| POST /reservations | 148 / 171 / 180 | 85 / 100 | 8 | 35 | 8 | **36** |
| GET /reservations/:id | 102 / 120 / 126 | 50 / 59 | 8 | **33** | – | 8 |

Cel spełniony od początku, ale pomiar pokazał coś innego, niż zakładałem. Przy pisaniu kodu wydawało się, że kosztem będzie
sprawdzanie klucza w bazie przy każdym żądaniu (≈ 9 ms). Tymczasem **wąskim gardłem jest limiter klucza** (Durable Object):
≈ 35 ms z ≈ 45 ms serwera, czyli około trzech czwartych czasu w każdym scenariuszu (slajd 3: optymalizujesz to, co widzisz, a nie to,
co jest wolne). Przy zapisie dochodzi transakcja w D1 (≈ 36 ms).

### Krok 2: pamięć sprawdzonego klucza w izolacie (60 s) → zostaje

| Scenariusz | klient p50 / p95 / p99 | serwer `total` p50 / p95 | `auth` p50 | `limit` p50 |
|---|---|---|---|---|
| GET /events | 80 / 97 / 109 | 34 / 40 | **0** | 34 |
| GET /events/:id | 99 / 120 / 140 | 44 / 63 | **0** | 35 |
| MCP `search_events` | 92 / 119 / 135 | 35 / 42 | **0** | 35 |

`auth` znika (10 → 0 ms), a serwer w `GET /events` jest szybszy o ≈ 12 ms (46 → 34). Cena: wyłączenie klucza działa
najpóźniej po 60 s (`PARTNER_KEY_CACHE_SECONDS`), a zalew złych kluczy trafia do bazy najwyżej raz na 10 s na klucz.

### Krok 3: limiter bez czekania na trwały zapis (`allowUnconfirmed`) → cofnięty

Hipoteza: limiter jest wolny, bo odpowiedź obiektu czeka, aż zapis licznika zostanie trwale potwierdzony.

| Scenariusz | `limit` p50 / p95 przed | po |
|---|---|---|
| GET /events | 34 / 40 | 36 / 42 |
| GET /events/:id | 35 / 40 | 35 / 41 |
| MCP `search_events` | 35 / 42 | 35 / 43 |

Brak poprawy, więc zmiana jest cofnięta (slajd 14: „Nie ma? Cofnij zmianę”). Czas limitera to podróż do obiektu, a nie zapis.
Ścisły, wspólny dla całego świata limit musi mieć jedno miejsce, w którym liczy. Tańszy binding Workers Rate Limiting liczy
osobno w każdej lokalizacji i w przybliżeniu, więc nie dałby kontraktowego „60 na minutę”. Jesteśmy w budżecie (serwer p95
≤ 66 ms, klient p95 ≤ 130 ms przy celu 300 ms), więc na tym kończymy: cel ustalony przed optymalizacją mówi, kiedy przestać.

### Zdarzenia dla partnera

`reservation.expired` doszło **0,6 s** po `expiresAt` bez żadnego żądania do systemu: zrobił to alarm budzika outboxu (pomiar
na zbudowanym Workerze w workerd, z lokalnym odbiornikiem zdarzeń). `ticket.purchased` po `…/confirm` wychodzi w tym samym
przebiegu budzika, który budzi samo potwierdzenie.

## Indeksy (S02E02)

### Każde gorące zapytanie ma sprawdzony plan

`tests/integracyjne/plany-zapytan.test.ts` przechodzi przez sklep, płatność z punktami, listę oczekujących, partnera (klucz,
rezerwacja z Idempotency-Key, sprzedaż, lista, adres powiadomień), outbox (oba tory) i sprzątanie Crona, zapisuje każde zdanie
SQL (ponad 60 różnych) i dla każdego pyta D1 o plan. Wynik: wszystkie gorące zapytania idą przez `SEARCH … USING INDEX`.
Pełny skan albo sortowanie w pamięci zostało tylko tam, gdzie jest świadomie:

| Zapytanie | Dlaczego bez indeksu |
|---|---|
| sprzątanie outboxu, historii rezerwacji i sag (Cron raz na dobę) | jeden przebieg na dobę jest tańszy niż indeks, który spowalniałby każdy zapis do tabel głównie do zapisu (slajd 12) |
| repertuar (`SCAN events` + sortowanie) | kilka wierszy, wynik w cache izolatu przez 5 s |
| wolne miejsca dla kolejki (sortowanie) | najwyżej 80 wierszy jednej sali, wybranych indeksem po `eventId` |
| retencja danych osobowych | raz na dobę, skan dotyczy małej tabeli `events` |

### Nowe indeksy etapu V (migracja 0008)

| Indeks | Zapytanie | Reguła |
|---|---|---|
| `partners.keyHash` UNIQUE | klucz z nagłówka → partner | unikalny = poprawność (jeden partner na klucz) i O(log n) przy okazji (slajd 13) |
| `reservations_partner_idx (partnerId, createdAt) WHERE partnerId IS NOT NULL` | lista rezerwacji partnera od najnowszej, stronicowana | ESR: równość `partnerId`, potem sortowanie `createdAt` (klucz główny `id` jest na końcu indeksu tabeli WITHOUT ROWID, więc kursor `(createdAt, id)` też idzie indeksem); częściowy, bo rezerwacje sklepu go nie potrzebują |
| `reservations_idem_uq (idemKey) WHERE idemKey IS NOT NULL` UNIQUE | powtórka żądania z Idempotency-Key | unikalny = jeden wynik na klucz (jak w S01) |
| `partner_webhooks_aktywne_idx (partnerId, url) WHERE disabledAt IS NULL` | rozesłanie zdarzenia, limit i duplikat adresu | prefiks `partnerId` dla rozesłania, całość dla „ten sam adres” |

Świadomie **bez** indeksu: `outbox.task` (szereg partnerów i główny tor filtrują gotowe joby po `task`, ale gotowych jobów jest
zawsze mało, a outbox to tabela głównie do zapisu) i wyszukiwanie po tytule w MCP (`search_events`): „zawiera” bez wielkości
liter nie skorzysta z B-tree (slajd 14), więc filtruje repertuar, który i tak jest w pamięci (zero zapytań do D1).

### Przed i po na dużej tabeli (`npm run pomiar:indeksy`)

Lista rezerwacji partnera (`GET /api/partner/v1/reservations`, pierwsza strona po 20) przy 200 000 wierszach `reservations`,
50 partnerach (1000 rezerwacji na partnera), 300 prób na wariant, SQLite w pamięci (ten sam silnik co D1, bez sieci):

| Wariant | Plan | Czytane wiersze | p50 | p95 | p99 |
|---|---|---|---|---|---|
| bez indeksu | `SCAN r` + `USE TEMP B-TREE FOR ORDER BY` | 200 000 | 7,376 ms | 8,111 ms | 8,420 ms |
| indeks `(partnerId)` | `SEARCH … (partnerId=?)` + `USE TEMP B-TREE` | 1 000 | 0,628 ms | 1,004 ms | 1,828 ms |
| indeks złożony `(partnerId, createdAt)` | `SEARCH … (partnerId=?)`, bez sortowania | **20** | **0,043 ms** | **0,052 ms** | **0,112 ms** |

Jak na slajdach 7–8: indeks po samym `partnerId` zawęża, ale baza sortuje w pamięci wszystkie rezerwacje partnera; indeks
złożony oddaje je już w kolejności, więc czyta dokładnie 20 z 20 (≈ 170× szybciej niż bez indeksu na p50).

Koszt przy zapisie (slajd 11), 20 000 nowych rezerwacji w jednej transakcji: bez dodatkowych indeksów 132 ms, z naszym
częściowym indeksem złożonym 137 ms (+4%), z trzema indeksami „na zapas” 180 ms (+36%). Dlatego tylko indeksy pod zapytania,
które naprawdę wykonujemy.
