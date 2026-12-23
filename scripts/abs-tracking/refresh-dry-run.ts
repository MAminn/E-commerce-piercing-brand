/**
 * What the first refresh pass would change — READ-ONLY dry run.
 *
 *   DATABASE_URL=… ABS_API_BASE_URL=https://… ABS_API_KEY=… \
 *     npx tsx scripts/abs-tracking/refresh-dry-run.ts [--i-know-this-is-not-local] [--bulk] [--history] [--max-pages 50]
 *
 *   --i-know-this-is-not-local   needed for any non-local DATABASE_URL (e.g. production)
 *   --bulk                       also ask POST /tracking/bulk for what the sweep did not return
 *                                (shows whether that endpoint's real response parses)
 *   --history                    also run the fresh-history rule (GET /tracking/:awb/history)
 *                                for up to 25 orders that would be marked Delivered
 *
 * Nothing is written anywhere except a redacted JSON report in
 * scripts/abs-tracking/out/ (git-ignored):
 *   - the Postgres session runs with default_transaction_read_only=on (any
 *     INSERT / UPDATE / DELETE fails with SQLSTATE 25006) and the script
 *     checks that before reading anything;
 *   - only SELECTs; no advisory lock, no abs_sync_run row;
 *   - ABS: the poller's read-only, allow-listed client.
 * Live settings (ABS_LIVE_REQUIRE_APPROVAL, ABS_LIVE_MAX_PER_TICK, …) are
 * read from the environment like the server does — set them as in Coolify for
 * an accurate "would be marked Delivered" answer. The key is never printed.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import * as schema from "#root/shared/database/drizzle/schema";
import type { DatabaseClient } from "#root/shared/database/drizzle/db";
import { readAbsTrackingConfig } from "#root/shared/config/abs-tracking";
import { createAbsClient } from "#root/backend/shipping-tracking/abs/client";
import { checkAbsTrackingReadiness } from "#root/backend/shipping-tracking/abs/readiness";
import { redact } from "#root/backend/shipping-tracking/abs/redact";
import { requireLocalDatabase } from "./local-db-guard";
import { formatDryRunSummary, readOnlyPool, runRefreshDryRun } from "./refresh-dry-run-core";

function argValue(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

async function main() {
  const argv = process.argv.slice(2);
  const url = requireLocalDatabase(argv);
  const config = readAbsTrackingConfig(process.env);
  if (!config.baseUrl || !config.apiKey) {
    console.error("ABS_API_BASE_URL (https) and ABS_API_KEY must be set.");
    process.exit(2);
  }
  const pool = readOnlyPool(url);
  try {
    const ro = await pool.query("SHOW default_transaction_read_only");
    if (ro.rows[0]?.default_transaction_read_only !== "on") {
      console.error("Refusing to run: the database session is not read-only.");
      process.exitCode = 2;
      return;
    }
    const db = drizzle(pool, { schema }) as unknown as DatabaseClient;
    const ready = await checkAbsTrackingReadiness(db);
    if (!ready.ready) {
      console.error(`abs_* tables missing (${ready.missing.join(", ")}).`);
      process.exitCode = 1;
      return;
    }
    const client = createAbsClient({ baseUrl: config.baseUrl, apiKey: config.apiKey, log: (m) => console.warn(m) });
    const maxPages = Number(argValue(argv, "--max-pages") ?? "50");
    const report = await runRefreshDryRun({
      db,
      source: client,
      config,
      maxPages: Number.isFinite(maxPages) && maxPages > 0 ? maxPages : 50,
      useBulk: argv.includes("--bulk"),
      checkHistory: argv.includes("--history"),
    });
    const outDir = path.resolve(argValue(argv, "--out-dir") ?? path.join(process.cwd(), "scripts/abs-tracking/out"));
    mkdirSync(outDir, { recursive: true });
    const file = path.join(outDir, `refresh-dry-run-${report.generatedAt.replace(/[:.]/g, "-")}.json`);
    writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    console.log(formatDryRunSummary(report));
    console.log(`\nPer-shipment report (order numbers, AWB last 4 only): ${path.relative(process.cwd(), file)}`);
  } finally {
    await pool.end();
  }
}

void main().catch((err) => {
  console.error(`refresh dry run failed: ${redact(err, [process.env.ABS_API_KEY], 300)}`);
  process.exit(1);
});
