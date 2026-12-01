// Etap V: czyste funkcje kart A–C i pomiaru, bez bazy.

import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { BladDomenowy } from "../../src/lib/domain/bledy";
import { nowySekretWebhooka, podpiszZdarzenie } from "../../src/lib/domain/zdarzenia-partnera";
import { Pomiar } from "../../src/lib/http/pomiar";
import { odpowiedzBleduPartnera } from "../../src/lib/http/trasy-partnera";
import { kluczZNaglowka, nowyKlucz, PREFIKS_KLUCZA, skrotKlucza } from "../../src/lib/partnerzy/klucze";
import { dzienLokalny } from "../../src/lib/partnerzy/mcp";
import { walidujAdres } from "../../src/lib/partnerzy/webhooki";
import { ocenProbe } from "../../src/lib/resilience/limit-zapytan";

const zadanie = (authorization?: string) => new Request("https://kasa.test/", authorization ? { headers: { authorization } } : {});

describe("klucz partnera", () => {
  it("nowy klucz: prefiks i 256 bitów w base64url; w bazie skrót SHA-256 (64 znaki szesnastkowo)", async () => {
    const klucz = nowyKlucz();
    expect(klucz.startsWith(PREFIKS_KLUCZA)).toBe(true);
    expect(klucz.slice(PREFIKS_KLUCZA.length)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(nowyKlucz()).not.toBe(klucz);
    expect(await skrotKlucza(klucz)).toMatch(/^[0-9a-f]{64}$/);
  });

  it.each([
    ["Bearer kp_test_abcdefghijklmnop", "kp_test_abcdefghijklmnop"],
    ["bearer kp_test_abcdefghijklmnop", "kp_test_abcdefghijklmnop"],
    ["Bearer   kp_test_abcdefghijklmnop  ", "kp_test_abcdefghijklmnop"],
    ["Basic kp_test_abcdefghijklmnop", null],
    ["Bearer", null],
    ["Bearer krotki", null],
    ["Bearer dwa slowa_kp_test_abcdef", null],
    [undefined, null],
  ])("Authorization %j → %j", (naglowek, oczekiwany) => {
    expect(kluczZNaglowka(zadanie(naglowek))).toBe(oczekiwany);
  });
});

describe("limit 60/min: ile zostało (X-RateLimit-Remaining)", () => {
  const reguly = [{ limit: 60, oknoS: 60 }];

  it("pierwsza próba zostawia 59, sześćdziesiąta 0, sześćdziesiąta pierwsza jest odrzucona z czasem do zwolnienia", () => {
    let trafienia: number[] = [];
    const wyniki = [];
    for (let i = 0; i < 61; i++) {
      const ocena = ocenProbe(trafienia, reguly, 1_000_000 + i * 100);
      trafienia = ocena.trafienia;
      wyniki.push(ocena);
    }
    expect(wyniki[0]).toMatchObject({ dozwolone: true, pozostalo: 59 });
    expect(wyniki[59]).toMatchObject({ dozwolone: true, pozostalo: 0 });
    expect(wyniki[60]).toMatchObject({ dozwolone: false, pozostalo: 0 });
    // Najstarsze trafienie (t = 1 000 000) wypada z okna po 60 s.
    expect(wyniki[60]?.ponowZaMs).toBe(60_000 - 6000);
  });

  it("okno przesuwne: po 60 s od najstarszego trafienia znów wolno", () => {
    let trafienia: number[] = [];
    for (let i = 0; i < 60; i++) trafienia = ocenProbe(trafienia, reguly, i).trafienia;
    expect(ocenProbe(trafienia, reguly, 59_999).dozwolone).toBe(false);
    // W chwili 60 001 z okna wypadły trafienia z t = 0 i t = 1: w oknie 58, po tej próbie zostaje 1.
    expect(ocenProbe(trafienia, reguly, 60_001)).toMatchObject({ dozwolone: true, pozostalo: 1 });
  });
});

describe("podpis zdarzenia (X-Signature)", () => {
  it("to HMAC-SHA256 z „X-Timestamp.ciało” szesnastkowo, kluczem jest cały sekret: tak jak w przykładzie z /docs", async () => {
    const sekret = nowySekretWebhooka();
    expect(sekret).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
    const cialo = JSON.stringify({ id: "evt_1", type: "ticket.purchased", createdAt: 1, data: { code: "AB12-CD34" } });
    const zDokumentacji = createHmac("sha256", sekret).update(`1796136060.${cialo}`).digest("hex");
    expect(await podpiszZdarzenie(sekret, "1796136060", cialo)).toBe(zDokumentacji);
    expect(await podpiszZdarzenie(sekret, "1796136061", cialo)).not.toBe(zDokumentacji);
  });
});

describe("adres powiadomień", () => {
  const sklep = "https://kasa-kino.example";

  it.each([
    ["https://partner.example/hook", "https://partner.example/hook"],
    ["  https://webhook.site/abc#fragment  ", "https://webhook.site/abc"],
  ])("przyjmuje %j", (url, wynik) => {
    expect(walidujAdres(url, sklep)).toBe(wynik);
  });

  it.each([
    ["http://partner.example/hook"],
    ["ftp://partner.example/"],
    ["https://login:haslo@partner.example/"],
    ["https://kasa-kino.example/api/reservations"],
    ["nie adres"],
    [""],
    [42],
    [`https://partner.example/${"a".repeat(2100)}`],
  ])("odrzuca %j (400 z polem url)", (url) => {
    try {
      walidujAdres(url, sklep);
      expect.unreachable();
    } catch (blad) {
      expect(blad).toBeInstanceOf(BladDomenowy);
      expect((blad as BladDomenowy).szczegoly).toHaveProperty("url");
    }
  });

  it("http tylko do localhost, i tylko gdy sklep sam działa lokalnie (testy, npm run dev)", () => {
    expect(walidujAdres("http://localhost:8799/hook", "http://localhost:3000")).toBe("http://localhost:8799/hook");
    expect(() => walidujAdres("http://localhost:8799/hook", sklep)).toThrow(BladDomenowy);
  });
});

describe("odpowiedź błędu partnera", () => {
  it("{ error: { code, message } } z kontraktu, 401 z WWW-Authenticate, 429 z Retry-After", async () => {
    const nieautoryzowany = odpowiedzBleduPartnera(new BladDomenowy("NIEAUTORYZOWANY"));
    expect(nieautoryzowany.status).toBe(401);
    expect(nieautoryzowany.headers.get("www-authenticate")).toMatch(/^Bearer realm=/);
    expect(await nieautoryzowany.json()).toEqual({ error: { code: "unauthorized", message: expect.any(String) } });
    const limit = odpowiedzBleduPartnera(new BladDomenowy("LIMIT_ZAPYTAN", { ponowZaS: 12 }));
    expect(limit.status).toBe(429);
    expect(limit.headers.get("retry-after")).toBe("12");
    const pola = odpowiedzBleduPartnera(new BladDomenowy("NIEPOPRAWNE_DANE", { szczegoly: { email: "zły" } }));
    expect(await pola.json()).toEqual({ error: { code: "invalid_input", message: expect.any(String), details: { email: "zły" } } });
    const awaria = odpowiedzBleduPartnera(new Error("boom"));
    expect(awaria.status).toBe(500);
    expect(await awaria.json()).toEqual({ error: { code: "internal_error", message: expect.any(String) } });
  });
});

describe("pomiar etapów (Server-Timing)", () => {
  it("etapy w kolejności, ten sam etap się sumuje, na końcu total; ASCII", async () => {
    let t = 0;
    const pomiar = new Pomiar(() => t);
    await pomiar.zmierz("auth", async () => {
      t += 2;
    }, "db");
    await pomiar.zmierz("db", async () => {
      t += 5;
    });
    await pomiar.zmierz("db", async () => {
      t += 3;
    });
    t += 1;
    expect(pomiar.naglowek()).toBe('auth;dur=2;desc="db", db;dur=8, total;dur=11');
  });

  it("czas etapu liczy się także, gdy etap rzuci błąd", async () => {
    let t = 0;
    const pomiar = new Pomiar(() => t);
    await expect(
      pomiar.zmierz("db", async () => {
        t += 4;
        throw new Error("awaria");
      }),
    ).rejects.toThrow("awaria");
    expect(pomiar.naglowek()).toBe("db;dur=4, total;dur=4");
  });
});

describe("search_events: dzień w czasie polskim", () => {
  it.each([
    ["2026-11-06T18:30:00.000Z", "2026-11-06"],
    ["2026-11-06T23:30:00.000Z", "2026-11-07"],
    ["2026-07-03T22:15:00.000Z", "2026-07-04"],
  ])("%s → %s", (iso, dzien) => {
    expect(dzienLokalny(iso)).toBe(dzien);
  });
});
