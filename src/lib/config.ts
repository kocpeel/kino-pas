// Konfiguracja z bindingów `vars` (wrangler.jsonc / .dev.vars). Brak wartości → domyślna,
// wartość niepoprawna → czytelny błąd zamiast cichego użycia domyślnej.

export interface Konfiguracja {
  ttlMs: number;
  /** 0 wyłącza limit aktywnych rezerwacji na e-mail. */
  limitAktywnychNaEmail: number;
  okresLimituS: number;
  /** Ścisłe limity prób rezerwacji w oknie `okresLimituS` (0 wyłącza). */
  limitProbNaIp: number;
  limitProbNaEmail: number;
  /**
   * Najwyżej tyle rezerwacji z jednego IP w czasie ważności rezerwacji (TTL), więc tyle foteli naraz
   * może trzymać jeden adres. 0 wyłącza.
   */
  limitRezerwacjiNaIpWTtl: number;
  cacheListyMs: number;
  timeoutBazyMs: number;
  maxOdczytow: number;
  maxZapisow: number;
  /** Opóźnienie D1, powyżej którego load shedding zmniejsza pule (0 wyłącza). */
  celOpoznieniaBazyMs: number;
  /** Budżet wywołań Voucherify na godzinę (sandbox przyjmuje 100) i jego część na odczyty salda. */
  wywolanVoucherifyNaGodzine: number;
  odczytowVoucherifyNaGodzine: number;
  /** Jak długo saldo punktów z pamięci podręcznej uchodzi za aktualne. */
  swiezoscSaldaMs: number;
  /** Ile odczytów salda (GET /api/loyalty) na minutę z jednego IP; potem 429 z Retry-After. 0 wyłącza. */
  limitOdczytowSaldaNaIp: number;
  /** Ile zapisów na listę oczekujących na minutę z jednego IP. 0 wyłącza. */
  limitZapisowNaListeNaIp: number;
  /** Ile odczytów i wypisań z listy (GET/DELETE /api/waitlist/:id) na minutę z jednego IP. 0 wyłącza. */
  limitOdczytowListyNaIp: number;
  /** Tyle czekamy na odpowiedź limitera; potem przepuszczamy żądanie (fail-open, poprawność trzyma baza). */
  timeoutLimiteraMs: number;
  /** Etap V: ile żądań na minutę może wysłać jeden klucz partnera (API i MCP razem). 0 wyłącza. */
  limitZapytanPartnera: number;
  /** Etap V: jak długo izolat pamięta sprawdzony klucz partnera (0 = każde żądanie pyta bazę; do pomiaru „przed”). */
  pamiecKluczyMs: number;
}

export class BladKonfiguracji extends Error {
  constructor(komunikat: string) {
    super(komunikat);
    this.name = "BladKonfiguracji";
  }
}

type Zmienne = Partial<Record<string, unknown>>;

function liczbaCalkowita(env: Zmienne, nazwa: string, domyslna: number, min: number, max: number): number {
  const surowa = env[nazwa];
  if (surowa === undefined || surowa === null || surowa === "") return domyslna;
  const tekst = String(surowa).trim();
  const wartosc = Number(tekst);
  if (!/^-?\d+$/.test(tekst) || !Number.isSafeInteger(wartosc) || wartosc < min || wartosc > max) {
    throw new BladKonfiguracji(`${nazwa} musi być liczbą całkowitą z zakresu ${min}–${max}, otrzymano "${tekst}".`);
  }
  return wartosc;
}

export const DOMYSLNY_TTL_S = 15 * 60;

/** Domyślnie 1 s na odpowiedź limitera: zawieszony obiekt nie może zawiesić rezerwacji. */
export const TIMEOUT_LIMITERA_MS = 1000;

/** Kontrakt etapu V: każdy klucz partnera ma limit 60 żądań na minutę. */
export const LIMIT_ZAPYTAN_PARTNERA = 60;

export function wczytajKonfiguracje(env: Zmienne): Konfiguracja {
  return {
    // Górna granica: sesja Stripe'a żyje najwyżej 24 h, a liczymy ją od expiresAt + 31 min.
    ttlMs: liczbaCalkowita(env, "RESERVATION_TTL_SECONDS", DOMYSLNY_TTL_S, 1, 23 * 60 * 60) * 1000,
    limitAktywnychNaEmail: liczbaCalkowita(env, "MAX_ACTIVE_RESERVATIONS_PER_EMAIL", 4, 0, 80),
    okresLimituS: liczbaCalkowita(env, "RATE_LIMIT_PERIOD_SECONDS", 60, 1, 3600),
    limitProbNaIp: liczbaCalkowita(env, "RESERVATION_ATTEMPTS_PER_IP", 10, 0, 10_000),
    limitProbNaEmail: liczbaCalkowita(env, "RESERVATION_ATTEMPTS_PER_EMAIL", 5, 0, 10_000),
    limitRezerwacjiNaIpWTtl: liczbaCalkowita(env, "RESERVATIONS_PER_IP_PER_TTL", 12, 0, 10_000),
    cacheListyMs: liczbaCalkowita(env, "EVENTS_CACHE_SECONDS", 5, 0, 3600) * 1000,
    timeoutBazyMs: liczbaCalkowita(env, "DB_TIMEOUT_MS", 3000, 50, 30_000),
    maxOdczytow: liczbaCalkowita(env, "LOAD_SHED_MAX_READS", 64, 1, 10_000),
    maxZapisow: liczbaCalkowita(env, "LOAD_SHED_MAX_WRITES", 32, 1, 10_000),
    celOpoznieniaBazyMs: liczbaCalkowita(env, "LOAD_SHED_DB_LATENCY_TARGET_MS", 800, 0, 30_000),
    wywolanVoucherifyNaGodzine: liczbaCalkowita(env, "VOUCHERIFY_CALLS_PER_HOUR", 90, 1, 1_000_000),
    odczytowVoucherifyNaGodzine: liczbaCalkowita(env, "VOUCHERIFY_READS_PER_HOUR", 40, 0, 1_000_000),
    swiezoscSaldaMs: liczbaCalkowita(env, "LOYALTY_CACHE_SECONDS", 30, 0, 86_400) * 1000,
    limitOdczytowSaldaNaIp: liczbaCalkowita(env, "LOYALTY_READS_PER_IP_PER_MINUTE", 60, 0, 100_000),
    limitZapisowNaListeNaIp: liczbaCalkowita(env, "WAITLIST_JOINS_PER_IP_PER_MINUTE", 20, 0, 100_000),
    limitOdczytowListyNaIp: liczbaCalkowita(env, "WAITLIST_READS_PER_IP_PER_MINUTE", 120, 0, 100_000),
    timeoutLimiteraMs: liczbaCalkowita(env, "RATE_LIMITER_TIMEOUT_MS", TIMEOUT_LIMITERA_MS, 50, 30_000),
    limitZapytanPartnera: liczbaCalkowita(env, "PARTNER_REQUESTS_PER_MINUTE", LIMIT_ZAPYTAN_PARTNERA, 0, 1_000_000),
    pamiecKluczyMs: liczbaCalkowita(env, "PARTNER_KEY_CACHE_SECONDS", 60, 0, 3600) * 1000,
  };
}
