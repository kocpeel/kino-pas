-- Etap V: partnerzy (API z kluczem, powiadomienia na ich adres, asystent AI przez MCP).
-- Indeksy tylko pod zapytania, które naprawdę wykonujemy (S02E02): każdy indeks spowalnia zapis, a `reservations`
-- i `outbox` to tabele głównie do zapisu. Plan każdego gorącego zapytania sprawdza test (EXPLAIN QUERY PLAN).

-- Partner = jeden klucz API. Sam klucz nie jest nigdzie zapisany: tylko jego skrót SHA-256 (jak hasło, ale klucz
-- ma 256 bitów losowości, więc wystarczy szybki skrót bez soli). UNIQUE daje indeks: klucz → partner w O(log n).
CREATE TABLE partners (
  id         TEXT PRIMARY KEY,               -- np. partner-a
  name       TEXT NOT NULL,
  keyHash    TEXT NOT NULL UNIQUE,           -- SHA-256 klucza, szesnastkowo
  createdAt  INTEGER NOT NULL,
  disabledAt INTEGER                         -- ustawione = klucz wyłączony
) WITHOUT ROWID;

-- Rezerwacja partnera. NULL w partnerId = rezerwacja sklepu (etapy I–IV), więc nic się dla nich nie zmienia.
-- channel: api = partner sprzedaje sam (POST …/confirm, bez Stripe'a, rozliczenie raz w miesiącu);
--          mcp = asystent AI rezerwuje, a płaci użytkownik linkiem do zwykłej płatności (Stripe).
-- Każda rezerwacja ma dokładnie jedną drogę sprzedaży, więc partner i Stripe nigdy nie sprzedadzą jej obaj.
ALTER TABLE reservations ADD COLUMN partnerId TEXT;
ALTER TABLE reservations ADD COLUMN channel TEXT CHECK (channel IN ('api', 'mcp'));
ALTER TABLE reservations ADD COLUMN confirmedAt INTEGER;          -- sprzedaż potwierdzona przez partnera
-- Idempotency-Key partnera (jak w API Stripe'a): ten sam klucz oddaje tę samą odpowiedź także po wygaśnięciu
-- rezerwacji. Klucz jest w przestrzeni partnera (partner/<id>/<klucz>), więc dwóch partnerów się nie zderzy.
ALTER TABLE reservations ADD COLUMN idemKey TEXT;
ALTER TABLE reservations ADD COLUMN requestHash TEXT;             -- SHA-256 danych pierwszego żądania z tym kluczem
CREATE UNIQUE INDEX reservations_idem_uq ON reservations (idemKey) WHERE idemKey IS NOT NULL;
-- Lista rezerwacji partnera od najnowszej (ESR: równość partnerId, potem sortowanie po createdAt). Klucz główny
-- (id) jest na końcu każdego indeksu tabeli WITHOUT ROWID, więc stronicowanie (createdAt, id) też idzie indeksem,
-- bez sortowania w pamięci. Częściowy: rezerwacje sklepu (większość) nie powiększają indeksu.
CREATE INDEX reservations_partner_idx ON reservations (partnerId, createdAt) WHERE partnerId IS NOT NULL;

-- Adresy, na które partner chce dostawać zdarzenia. Sekret służy do podpisu (HMAC), więc musi być czytelny dla nas.
CREATE TABLE partner_webhooks (
  id         TEXT PRIMARY KEY,               -- webhookId
  partnerId  TEXT NOT NULL REFERENCES partners (id),
  url        TEXT NOT NULL,
  secret     TEXT NOT NULL,
  createdAt  INTEGER NOT NULL,
  disabledAt INTEGER                         -- DELETE wyłącza wysyłanie; wiersz zostaje (historia dostarczeń)
) WITHOUT ROWID;
-- Aktywne adresy partnera: rozesłanie zdarzenia (w transakcji z biletem) i limit adresów na partnera.
CREATE INDEX partner_webhooks_aktywne_idx ON partner_webhooks (partnerId, url) WHERE disabledAt IS NULL;
