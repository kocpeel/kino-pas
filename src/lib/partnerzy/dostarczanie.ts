// Etap V, karta B: dostarczanie zdarzeń do partnerów, czyli osobny tor outboxu.
//
// Zdarzenia leżą w outboksie (powstają w transakcji ze skutkiem: db/zapytania-partnerow.ts), a tu jest ich wysyłka:
// claim → POST na adres partnera z podpisem → ack. 2xx = partner przyjął; cokolwiek innego (także timeout)
// = ponowienie z backoffem 1, 2, 4… 60 min, najwyżej 8 prób (ok. 2 h), potem DLQ i alert.
//
// 🧱 Grodzie (bulkhead): wysyłka do partnerów ma WŁASNY tor. Główny tor outboxu (zwroty, punkty, maile z listy
// oczekujących z terminem 30 s) jest szeregowy; gdyby czekał na wolne serwery partnerów (do 5 s każdy), awaria
// u partnera opóźniłaby nasze terminy. Tor partnerów bierze kilka zdarzeń naraz i wysyła je równolegle.

import type { Zegar } from "../czas";
import { MAX_PROB, opoznieniePonowienia } from "../domain/outbox";
import { podpiszZdarzenie } from "../domain/zdarzenia-partnera";
import { jobDoDlq, ponowJob, potwierdzJob, type JobOutboxu } from "../db/zapytania-outbox";
import { TASK_ZDARZENIE_PARTNERA, webhook, type ZdarzeniePartnera } from "../db/zapytania-partnerow";

export const TIMEOUT_DOSTARCZENIA_MS = 5000;
/** Tyle zdarzeń naraz bierze jeden przebieg toru partnerów. */
const ZDARZEN_NA_PRZEBIEG = 20;
const NIEWIDOCZNY_W_TRAKCIE_MS = 60_000;

const SQL_CLAIM_PARTII = `
UPDATE outbox
   SET visibleAt = ?2,
       totalTried = totalTried + 1
 WHERE id IN (SELECT id FROM outbox
               WHERE completedAt IS NULL AND hasError = 0 AND visibleAt <= ?1 AND task = ?3
               ORDER BY visibleAt
               LIMIT ?4)
RETURNING id, task, input, totalTried`;

export interface OpcjeDostarczania {
  zegar: Zegar;
  limit?: number;
  timeoutMs?: number;
  /** Testy: zamiast prawdziwego fetch. */
  wyslij?: typeof fetch;
}

export interface PodsumowanieDostarczania {
  dostarczone: number;
  pominiete: number;
  ponowione: number;
  doDlq: number;
}

class Odmowa extends Error {}

async function dostarcz(db: D1Database, job: JobOutboxu, o: OpcjeDostarczania): Promise<"dostarczone" | "pominiete"> {
  const { webhookId, event } = JSON.parse(job.input) as { webhookId?: string; event?: ZdarzeniePartnera };
  if (!webhookId || !event) return "pominiete";
  const w = await webhook(db, webhookId);
  // Adres wyłączony (DELETE) albo usunięty: zgodnie z kontraktem już na niego nie wysyłamy.
  if (!w || w.disabledAt !== null) return "pominiete";
  const cialo = JSON.stringify(event);
  const timestamp = String(Math.floor(o.zegar.teraz() / 1000));
  const odpowiedz = await (o.wyslij ?? fetch)(w.url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": "kasa-kino-webhooks/1.0",
      "X-Timestamp": timestamp,
      "X-Signature": await podpiszZdarzenie(w.secret, timestamp, cialo),
      "X-Event-Id": event.id,
      "X-Event-Type": event.type,
      "X-Webhook-Id": w.id,
    },
    body: cialo,
    // Przekierowanie to nie potwierdzenie: nie idziemy za nim (adres mógłby prowadzić gdzie indziej).
    redirect: "manual",
    signal: AbortSignal.timeout(o.timeoutMs ?? TIMEOUT_DOSTARCZENIA_MS),
  });
  // Treść odpowiedzi nas nie interesuje: liczy się tylko kod.
  await odpowiedz.body?.cancel().catch(() => undefined);
  if (odpowiedz.status < 200 || odpowiedz.status >= 300) throw new Odmowa(`Partner odpowiedział ${odpowiedz.status}`);
  return "dostarczone";
}

/**
 * Jeden przebieg toru partnerów: bierze do `limit` gotowych zdarzeń naraz (jedno zdanie, więc dwa przebiegi nie
 * wezmą tego samego) i wysyła je równolegle. Wywołują go budzik outboxu, Cron i żądanie (gdy budzika nie ma).
 */
export async function wyslijZdarzeniaPartnerow(db: D1Database, o: OpcjeDostarczania): Promise<PodsumowanieDostarczania> {
  const wynik: PodsumowanieDostarczania = { dostarczone: 0, pominiete: 0, ponowione: 0, doDlq: 0 };
  const teraz = o.zegar.teraz();
  const { results: joby } = await db
    .prepare(SQL_CLAIM_PARTII)
    .bind(teraz, teraz + NIEWIDOCZNY_W_TRAKCIE_MS, TASK_ZDARZENIE_PARTNERA, o.limit ?? ZDARZEN_NA_PRZEBIEG)
    .all<JobOutboxu>();
  await Promise.all(
    joby.map(async (job) => {
      try {
        const los = await dostarcz(db, job, o);
        await potwierdzJob(db, job.id, o.zegar.teraz());
        wynik[los]++;
      } catch (blad) {
        const opis = blad instanceof Error ? `${blad.name === "TimeoutError" ? "Timeout: " : ""}${blad.message}` : String(blad);
        if (job.totalTried >= MAX_PROB) {
          await jobDoDlq(db, job.id, opis);
          console.error(JSON.stringify({ alert: "kasa-kino", poziom: "zdarzenie-partnera-dlq", job: job.id, opis }));
          wynik.doDlq++;
        } else {
          await ponowJob(db, job.id, o.zegar.teraz() + opoznieniePonowienia(job.totalTried), opis);
          wynik.ponowione++;
        }
      }
    }),
  );
  return wynik;
}
