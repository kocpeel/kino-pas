// Pomiar etapów żądania (S02E01): „mierz każdy etap osobno, nie tylko całość”. Wynik idzie w nagłówku
// Server-Timing, który przeglądarka pokazuje w DevTools → Network → Timing, a skrypt pomiarowy
// (scripts/pomiar.mjs) zbiera z niego percentyle każdego etapu. Dzięki temu widać wąskie gardło,
// zanim cokolwiek się optymalizuje.
//
// Uwaga: w Workerze zegar stoi podczas obliczeń (ochrona przed Spectre) i rusza dopiero przy I/O, więc pomiar
// pokazuje czas czekania na bazę, Durable Object i sieć, a samą pracę CPU jako 0. Do tego służy ten pomiar:
// z etapów w Workerze to I/O decyduje o latencji.

export interface Etap {
  nazwa: string;
  ms: number;
  opis?: string | undefined;
}

const WZOR_NAZWY = /^[a-z][a-z0-9-]*$/;

export class Pomiar {
  private readonly etapy: Etap[] = [];
  private readonly start: number;

  constructor(private readonly zegar: () => number = () => performance.now()) {
    this.start = zegar();
  }

  /** Mierzy jeden etap (np. zapytanie do bazy). Czas liczy się także wtedy, gdy etap rzuci błąd. */
  async zmierz<T>(nazwa: string, praca: () => Promise<T>, opis?: string): Promise<T> {
    const t = this.zegar();
    try {
      return await praca();
    } finally {
      this.dodaj(nazwa, this.zegar() - t, opis);
    }
  }

  dodaj(nazwa: string, ms: number, opis?: string): void {
    if (!WZOR_NAZWY.test(nazwa)) throw new Error(`Niepoprawna nazwa etapu: ${nazwa}`);
    const istniejacy = this.etapy.find((e) => e.nazwa === nazwa);
    // Ten sam etap kilka razy (np. dwa zapytania do bazy) sumuje się.
    if (istniejacy) {
      istniejacy.ms += ms;
      if (opis) istniejacy.opis = opis;
    } else {
      this.etapy.push({ nazwa, ms, opis });
    }
  }

  /** Nagłówek Server-Timing: etapy w kolejności, na końcu `total`. */
  naglowek(): string {
    const wszystkie = [...this.etapy, { nazwa: "total", ms: this.zegar() - this.start, opis: undefined }];
    return wszystkie
      .map((e) => `${e.nazwa};dur=${Math.round(e.ms * 10) / 10}${e.opis ? `;desc="${e.opis.replace(/["\\]/g, "")}"` : ""}`)
      .join(", ");
  }
}

/** Kopia odpowiedzi z dopisanymi nagłówkami (nagłówki odpowiedzi z cudzego kodu bywają niezmienne). */
export function zNaglowkami(odpowiedz: Response, naglowki: Record<string, string>): Response {
  const kopia = new Response(odpowiedz.body, odpowiedz);
  for (const [nazwa, wartosc] of Object.entries(naglowki)) kopia.headers.set(nazwa, wartosc);
  return kopia;
}
