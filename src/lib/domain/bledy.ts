// Błędy domenowe i ich jedyne mapowanie na kody HTTP.

export type RodzajBledu =
  | "NIEPOPRAWNE_DANE"
  | "ZA_DUZE_ZADANIE"
  | "NIE_ZNALEZIONO"
  | "ZAJETE"
  | "WYGASLA"
  | "JUZ_OPLACONA"
  | "PLATNOSC_WYMAGANA"
  | "ZLY_PODPIS"
  | "PLATNOSCI_NIEDOSTEPNE"
  | "ZA_MALO_PUNKTOW"
  | "PUNKTY_ZABLOKOWANE"
  | "PUNKTY_NIEDOSTEPNE"
  | "PUNKTY_ZAJETE"
  | "NIE_WYPRZEDANE"
  | "LISTA_ZAKONCZONA"
  | "KLUCZ_UZYTY"
  | "NIEAUTORYZOWANY"
  | "SPRZEDAZ_PARTNERA"
  | "LIMIT_WEBHOOKOW"
  | "LIMIT_ZAPYTAN"
  | "LIMIT_REZERWACJI"
  | "PRZECIAZENIE"
  | "NIEDOSTEPNE";

interface OpisBledu {
  status: number;
  /** Stały, maszynowy kod w odpowiedzi API (`error`). */
  kod: string;
  /** Domyślny komunikat dla człowieka (`message`). */
  komunikat: string;
}

export const OPISY_BLEDOW: Record<RodzajBledu, OpisBledu> = {
  NIEPOPRAWNE_DANE: { status: 400, kod: "invalid_input", komunikat: "Niepoprawne dane żądania." },
  ZA_DUZE_ZADANIE: { status: 413, kod: "payload_too_large", komunikat: "Żądanie jest za duże." },
  NIE_ZNALEZIONO: { status: 404, kod: "not_found", komunikat: "Nie znaleziono." },
  ZAJETE: { status: 409, kod: "seat_taken", komunikat: "Ten fotel został właśnie zajęty." },
  WYGASLA: {
    status: 410,
    kod: "reservation_expired",
    komunikat: "Rezerwacja wygasła, fotel wrócił do puli.",
  },
  JUZ_OPLACONA: {
    status: 409,
    kod: "reservation_already_paid",
    komunikat: "Ta rezerwacja jest już opłacona, bilet czeka.",
  },
  PLATNOSC_WYMAGANA: {
    status: 402,
    kod: "payment_required",
    komunikat: "Bilet dostaniesz po opłaceniu rezerwacji.",
  },
  ZLY_PODPIS: {
    status: 400,
    kod: "invalid_signature",
    komunikat: "Niepoprawny podpis zdarzenia.",
  },
  PLATNOSCI_NIEDOSTEPNE: {
    status: 503,
    kod: "payments_unavailable",
    komunikat: "Płatności są chwilowo niedostępne. Twoja rezerwacja jest bezpieczna, spróbuj za chwilę.",
  },
  ZA_MALO_PUNKTOW: {
    status: 422,
    kod: "not_enough_points",
    komunikat: "Masz za mało punktów.",
  },
  PUNKTY_ZABLOKOWANE: {
    status: 409,
    kod: "points_locked",
    komunikat: "Płatność tej rezerwacji jest już przygotowana z inną liczbą punktów.",
  },
  PUNKTY_NIEDOSTEPNE: {
    status: 503,
    kod: "points_unavailable",
    komunikat: "Punkty są chwilowo niedostępne. Możesz zapłacić bez punktów albo spróbować za chwilę.",
  },
  PUNKTY_ZAJETE: {
    status: 409,
    kod: "points_busy",
    komunikat: "Trwa inna operacja na Twoich punktach (np. druga płatność). Spróbuj za chwilę.",
  },
  NIE_WYPRZEDANE: {
    status: 409,
    kod: "not_sold_out",
    komunikat: "To wydarzenie nie jest wyprzedane: wybierz wolne miejsce i zarezerwuj je.",
  },
  LISTA_ZAKONCZONA: {
    status: 409,
    kod: "waitlist_done",
    komunikat: "Masz już bilet z listy oczekujących, więc nie ma z czego się wypisać.",
  },
  KLUCZ_UZYTY: {
    status: 422,
    kod: "idempotency_key_reused",
    komunikat: "Ten klucz idempotencji został już użyty z innymi danymi.",
  },
  NIEAUTORYZOWANY: {
    status: 401,
    kod: "unauthorized",
    komunikat: "Brak albo niepoprawny klucz API. Wyślij nagłówek Authorization: Bearer <klucz>.",
  },
  SPRZEDAZ_PARTNERA: {
    status: 409,
    kod: "partner_sale",
    komunikat: "Tę rezerwację sprzedaje partner: nie płaci się za nią w naszym sklepie.",
  },
  LIMIT_WEBHOOKOW: {
    status: 409,
    kod: "too_many_webhooks",
    komunikat: "Masz już najwięcej aktywnych adresów powiadomień. Usuń któryś (DELETE /api/partner/v1/webhooks/:id).",
  },
  LIMIT_ZAPYTAN: {
    status: 429,
    kod: "rate_limited",
    komunikat: "Za dużo prób w krótkim czasie. Odczekaj chwilę i spróbuj ponownie.",
  },
  LIMIT_REZERWACJI: {
    status: 429,
    kod: "too_many_active_reservations",
    komunikat: "Masz już maksymalną liczbę aktywnych rezerwacji. Kup bilety albo poczekaj, aż wygasną.",
  },
  PRZECIAZENIE: {
    status: 503,
    kod: "overloaded",
    komunikat: "System jest przeciążony, spróbuj za chwilę.",
  },
  NIEDOSTEPNE: {
    status: 503,
    kod: "unavailable",
    komunikat: "Rezerwacje są chwilowo niedostępne. Spróbuj za chwilę.",
  },
};

export interface OpcjeBledu {
  komunikat?: string;
  /** Sekundy do podania w nagłówku Retry-After. */
  ponowZaS?: number;
  /** Szczegóły dla klienta, np. błędy pól formularza. */
  szczegoly?: Record<string, string>;
  przyczyna?: unknown;
}

export class BladDomenowy extends Error {
  readonly rodzaj: RodzajBledu;
  readonly ponowZaS: number | undefined;
  readonly szczegoly: Record<string, string> | undefined;

  constructor(rodzaj: RodzajBledu, opcje: OpcjeBledu = {}) {
    super(opcje.komunikat ?? OPISY_BLEDOW[rodzaj].komunikat, { cause: opcje.przyczyna });
    this.name = "BladDomenowy";
    this.rodzaj = rodzaj;
    this.ponowZaS = opcje.ponowZaS;
    this.szczegoly = opcje.szczegoly;
  }

  get status(): number {
    return OPISY_BLEDOW[this.rodzaj].status;
  }

  get kod(): string {
    return OPISY_BLEDOW[this.rodzaj].kod;
  }
}

export function czyBladDomenowy(blad: unknown): blad is BladDomenowy {
  return blad instanceof BladDomenowy;
}

export function statusHttp(rodzaj: RodzajBledu): number {
  return OPISY_BLEDOW[rodzaj].status;
}
