// Etap V: klucz API partnera (np. partner-a, partner-b dla prowadzącego).
//
//   node scripts/partner-klucz.mjs <partnerId> "<nazwa>" [--lokalnie | --staging | --produkcja]
//
// Losuje klucz (kp_test_ + 32 bajty base64url), zapisuje go w `.env.partnerzy` (poza gitem) jako
// PARTNER_<ID>_KEY_<ŚRODOWISKO>, a do bazy wybranego środowiska trafia tylko jego skrót SHA-256 (INSERT albo
// podmiana klucza istniejącego partnera, który przy okazji zostaje włączony). Klucza nie wypisuje na ekran:
// przekaż go partnerowi z pliku. Stary klucz przestaje działać od razu w bazie, a w izolatach najpóźniej po 60 s.

import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const PLIK = ".env.partnerzy";
const [partnerId, nazwa, flaga = "--lokalnie"] = process.argv.slice(2);
const SRODOWISKA = {
  "--lokalnie": { nazwa: "LOCAL", wrangler: ["--local"] },
  "--staging": { nazwa: "STAGING", wrangler: ["--remote", "--env", "staging"] },
  "--produkcja": { nazwa: "PROD", wrangler: ["--remote"] },
};

if (!partnerId || !/^[a-z0-9][a-z0-9-]{1,40}$/.test(partnerId) || !nazwa || !SRODOWISKA[flaga]) {
  console.error('Użycie: node scripts/partner-klucz.mjs <partnerId> "<nazwa>" [--lokalnie | --staging | --produkcja]');
  process.exit(2);
}
const srodowisko = SRODOWISKA[flaga];

const klucz = `kp_test_${randomBytes(32).toString("base64url")}`;
const skrot = createHash("sha256").update(klucz).digest("hex");
const teraz = Date.now();
const nazwaSql = nazwa.replace(/'/g, "''");
const sql =
  `INSERT INTO partners (id, name, keyHash, createdAt) VALUES ('${partnerId}', '${nazwaSql}', '${skrot}', ${teraz}) ` +
  `ON CONFLICT (id) DO UPDATE SET name = excluded.name, keyHash = excluded.keyHash, disabledAt = NULL`;

// Przez scripts/cloudflare.mjs: dane logowania z .env.cloudflare (lokalnie niepotrzebne) i cytowanie argumentów
// ze spacjami (SQL) także w powłoce Windows.
execFileSync("node", ["scripts/cloudflare.mjs", "npx", "wrangler", "d1", "execute", "DB", ...srodowisko.wrangler, "--command", sql], {
  stdio: ["ignore", "ignore", "inherit"],
});

const zmienna = `PARTNER_${partnerId.replace(/^partner-/, "").toUpperCase().replace(/-/g, "_")}_KEY_${srodowisko.nazwa}`;
const linie = existsSync(PLIK) ? readFileSync(PLIK, "utf8").split(/\r?\n/).filter((l) => l && !l.startsWith(`${zmienna}=`)) : [];
linie.push(`${zmienna}=${klucz}`);
writeFileSync(PLIK, `${linie.join("\n")}\n`);
console.log(`Partner ${partnerId} (${flaga.slice(2)}): klucz zapisany w ${PLIK} jako ${zmienna}, w bazie tylko jego skrót.`);
