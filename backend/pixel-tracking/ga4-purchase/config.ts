import { eq } from "drizzle-orm";
import { pixelConfig } from "#root/shared/database/drizzle/schema";
import type { DatabaseClient } from "#root/shared/database/drizzle/db";
import {
  ga4ServerModeBlockers,
  noteGa4ServerReadiness,
  type Ga4ServerReadinessInput,
} from "#root/shared/config/ga4-purchase-owner";

/**
 * The GA4 row of pixel_config, as the server-owned Purchase needs it:
 * measurement id (`pixel_id`), Measurement Protocol API secret
 * (`access_token`) and the consent settings.
 *
 * Independent of `enable_server_side` on purpose: that toggle belongs to the
 * legacy every-event mirror (GA4_MP_MODE=legacy_all), which stays off.
 */
export interface Ga4ServerConfig {
  measurementId: string;
  apiSecret: string | null;
  enabled: boolean;
  consentRequired: boolean;
  consentCategory: string | null;
}

const CACHE_MS = 60_000;
let cache: { at: number; value: Ga4ServerConfig | null } | null = null;

export function clearGa4ServerConfigCache(): void {
  cache = null;
}

type Reader = Pick<DatabaseClient, "select">;

/** The readiness view of a config: never carries the secret itself. */
export function ga4ReadinessInput(config: Ga4ServerConfig | null): Ga4ServerReadinessInput | null {
  return config
    ? {
        enabled: config.enabled,
        measurementId: config.measurementId,
        apiSecretPresent: Boolean(config.apiSecret),
        consentRequired: config.consentRequired,
      }
    : null;
}

/**
 * Reads the GA4 row (cached 60 s). Every fresh read also records the
 * server-mode readiness snapshot (N1); a read that fails records
 * `ga4_config_check_failed` and rethrows.
 */
export async function loadGa4ServerConfig(db: Reader, now: number = Date.now()): Promise<Ga4ServerConfig | null> {
  if (cache && now - cache.at < CACHE_MS) return cache.value;
  let row:
    | { pixelId: string; accessToken: string | null; enabled: boolean; consentRequired: boolean; consentCategory: string | null }
    | undefined;
  try {
    [row] = await db
      .select({
        pixelId: pixelConfig.pixelId,
        accessToken: pixelConfig.accessToken,
        enabled: pixelConfig.enabled,
        consentRequired: pixelConfig.consentRequired,
        consentCategory: pixelConfig.consentCategory,
      })
      .from(pixelConfig)
      .where(eq(pixelConfig.platform, "google_ga4"))
      .limit(1);
  } catch (err) {
    noteGa4ServerReadiness(["ga4_config_check_failed"]);
    throw err;
  }
  const value: Ga4ServerConfig | null = row
    ? {
        measurementId: row.pixelId,
        apiSecret: row.accessToken?.trim() || null,
        enabled: row.enabled,
        consentRequired: row.consentRequired,
        consentCategory: row.consentCategory,
      }
    : null;
  cache = { at: now, value };
  noteGa4ServerReadiness(ga4ServerModeBlockers(ga4ReadinessInput(value)));
  return value;
}

/**
 * Fail-closed variant for decisions: a read that fails yields `null`, which
 * server mode treats as "cannot deliver" (→ shadow).
 */
export async function loadGa4ServerConfigOrNull(db: Reader): Promise<Ga4ServerConfig | null> {
  try {
    return await loadGa4ServerConfig(db);
  } catch {
    return null;
  }
}
