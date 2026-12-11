// Checkpoint evidence the story harness alone can produce. The story config makes one random key per run
// (ensureGateKey) before any worker starts, so the workers inherit it and the gate reporter in the runner reads
// the same one. The harness signs each record with it, bound to the test's id, its viewport and its attempt; the
// gate accepts only records that verify. A test that pushes its own "checkpoint" annotation, or copies a record
// from another test, proves nothing. Story sources may not name the key or this module (registry.mjs FORBIDDEN).
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/** The annotation type the harness writes its signed records under. */
export const EVIDENCE = "story-evidence";
const KEY_ENV = "STORY_GATE_KEY";

/** Called from a story config: makes the run's key once, in the runner, before any worker is started. */
export function ensureGateKey() {
  if (!process.env[KEY_ENV]) {
    process.env[KEY_ENV] = randomBytes(32).toString("hex");
  }
  return process.env[KEY_ENV];
}

/** The run's key, or undefined outside a story run. */
export function gateKey() {
  return process.env[KEY_ENV];
}

const FIELDS = ["kind", "testId", "project", "retry", "seq", "label", "journeys", "checkpoints"];

function mac(key, record) {
  const canonical = JSON.stringify(FIELDS.map((field) => record[field] ?? null));
  return createHmac("sha256", key).update(canonical).digest("hex");
}

/** A signed record, as the description of an EVIDENCE annotation. */
export function signEvidence(key, record) {
  if (!key) {
    throw new Error(`${KEY_ENV} is not set; run the stories through their config`);
  }
  return JSON.stringify({ ...record, mac: mac(key, record) });
}

/**
 * The record in description if the key signed it for this test, viewport and attempt; otherwise null.
 * expected: { testId, project, retry }.
 */
export function verifyEvidence(key, description, expected) {
  let record;
  try {
    record = JSON.parse(description ?? "");
  } catch {
    return null;
  }
  if (record === null || typeof record !== "object" || typeof record.mac !== "string") {
    return null;
  }
  const want = Buffer.from(mac(key, record), "hex");
  const got = Buffer.from(record.mac, "hex");
  if (got.length !== want.length || !timingSafeEqual(got, want)) {
    return null;
  }
  const bound = Object.entries(expected).every(([field, value]) => record[field] === value);
  return bound ? record : null;
}
