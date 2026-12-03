import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { GA4_CONSENT_MECHANISM_AVAILABLE } from "../ga4-purchase-owner";

/**
 * Gate 1 D4: GA4_CONSENT_MECHANISM_AVAILABLE must tell the truth. It blocks
 * server mode while the GA4 row requires consent, because no shopper can
 * grant consent unless a consent UI is actually mounted. This test ties the
 * constant to the source: a mounted <ConsentProvider> / <ConsentBanner>
 * outside their own definition files ⇔ the constant is true.
 */
const ROOTS = ["pages", "layouts", "frontend", "components", "lib"];
const DEFINITIONS = new Set([
  path.normalize("frontend/contexts/ConsentContext.tsx"),
  path.normalize("frontend/components/ConsentBanner.tsx"),
]);

function sourceFiles(dir: string, out: string[] = []): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of entries) {
    if (name === "node_modules" || name === "__tests__" || name.startsWith(".")) continue;
    const full = path.join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) sourceFiles(full, out);
    else if (/\.(tsx|ts|jsx|js)$/.test(name)) out.push(full);
  }
  return out;
}

describe("GA4 consent mechanism flag (D4)", () => {
  it("is true if and only if a consent UI is mounted somewhere in the app", () => {
    const mounts = ROOTS.flatMap((r) => sourceFiles(r))
      .filter((f) => !DEFINITIONS.has(path.normalize(f)))
      .filter((f) => /<\s*(ConsentProvider|ConsentBanner)\b/.test(readFileSync(f, "utf8")));
    expect(mounts.length > 0).toBe(GA4_CONSENT_MECHANISM_AVAILABLE);
  });

  it("is a code constant: no environment variable or database setting can enable it", () => {
    const src = readFileSync("shared/config/ga4-purchase-owner.ts", "utf8");
    expect(src).toMatch(/export const GA4_CONSENT_MECHANISM_AVAILABLE = (true|false);/);
    const decl = src.slice(src.indexOf("export const GA4_CONSENT_MECHANISM_AVAILABLE"));
    expect(decl.split("\n")[0]).not.toMatch(/process\.env|env\./);
  });
});
