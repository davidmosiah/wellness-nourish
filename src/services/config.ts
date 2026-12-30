/// <reference types="node" />

import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { LOCAL_DIR_NAME } from "../constants.js";
import type { NourishConfig } from "../types.js";

function numberFromEnv(value: string | undefined, fallback: number, minimum = 1): number {
  if (value === undefined) {
    return fallback;
  }

  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed >= minimum ? parsed : fallback;
}

function nonEmptyEnv(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined;
}

export function getConfig(): NourishConfig {
  const local_dir = expandHome(process.env.NOURISH_LOCAL_DIR ?? join(homedir(), LOCAL_DIR_NAME));
  const usda_api_key = nonEmptyEnv(process.env.FDC_API_KEY) ?? nonEmptyEnv(process.env.USDA_FDC_API_KEY);
  mkdirSync(local_dir, { recursive: true });

  const config: NourishConfig = {
    local_dir,
    fixture_mode: process.env.NOURISH_FIXTURE_MODE === "1",
    off_enabled: process.env.NOURISH_OFF_ENABLED !== "0",
    cache_ttl_seconds: numberFromEnv(process.env.NOURISH_CACHE_TTL_SECONDS, 3600, 0),
    max_results: numberFromEnv(process.env.NOURISH_MAX_RESULTS, 20),
    provider_timeout_ms: numberFromEnv(process.env.NOURISH_PROVIDER_TIMEOUT_MS, 10000),
  };

  if (usda_api_key !== undefined) {
    config.usda_api_key = usda_api_key;
  }

  return config;
}

/**
 * Resolve the offline fixture directory.
 *
 * Defaults to the package-bundled `fixtures/` next to the installed package
 * root (not process.cwd()), so `NOURISH_FIXTURE_MODE=1 npx wellness-nourish
 * search banana` works after install. Override with NOURISH_FIXTURE_DIR.
 */
export function getFixtureDir(): string {
  const override = process.env.NOURISH_FIXTURE_DIR;
  if (override !== undefined && override.trim() !== "") {
    return isAbsolute(override) ? override : resolve(process.cwd(), override);
  }

  // dist/services/config.js or src/services/config.ts → package root is ../..
  const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  return join(packageRoot, "fixtures");
}

function expandHome(path: string): string {
  if (path === "~") {
    return homedir();
  }

  if (path.startsWith("~/")) {
    return join(homedir(), path.slice(2));
  }

  return path;
}
