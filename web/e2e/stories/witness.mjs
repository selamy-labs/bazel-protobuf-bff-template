// The checkpoint witness: a ledger the gate reporter keeps in the runner process, outside every Playwright worker.
// There is no key and nothing to sign. The harness reports each checkpoint it took, and its fixture's clean close,
// to this ledger over a Unix socket in a directory only this run can enter; the ledger stamps each record with the
// runner's own clock when it arrives. The gate (registry.mjs) accepts a record only when the reporter's own view of
// the test agrees: the harness's step for it ran in that test and attempt, drove the browser inside it, and was
// open when the record arrived. Only the gate reporter imports this module; story sources may not
// (story-source.mjs), and nothing in a worker can read the ledger.
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

/** The variable a worker finds the witness's socket in. Only the harness reads it. */
const WITNESS_SOCKET = "STORY_WITNESS_SOCKET";

const KINDS = new Set(["checkpoint", "closed"]);
const MAX_BODY = 16384;

function shortTempDir() {
  // A Unix socket path is at most ~107 bytes; a test's own temporary directory can be longer than that.
  const preferred = process.env.TEST_TMPDIR ?? os.tmpdir();
  const base = preferred.length < 60 ? preferred : "/tmp";
  return mkdtempSync(path.join(base, "witness-"));
}

function parse(body) {
  let record;
  try {
    record = JSON.parse(body);
  } catch {
    return null;
  }
  if (
    record === null ||
    typeof record !== "object" ||
    !KINDS.has(record.kind) ||
    typeof record.testId !== "string" ||
    !Number.isInteger(record.retry)
  ) {
    return null;
  }
  return record;
}

/**
 * Starts the witness in this (the runner's) process and tells the workers it starts afterwards where it is.
 * Returns { records(): the ledger so far, close() }. Each record is what the harness sent plus `at`, the runner's
 * time of arrival in milliseconds; a malformed report is kept as { kind: "malformed" } so it cannot vanish.
 */
export function startWitness() {
  const dir = shortTempDir();
  const socket = path.join(dir, "witness.sock");
  const ledger = [];
  const server = http.createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      body += chunk;
      if (body.length > MAX_BODY) {
        request.destroy();
      }
    });
    request.on("end", () => {
      const at = Date.now();
      const record = parse(body);
      ledger.push(record === null ? { kind: "malformed", at } : { ...record, at });
      response.writeHead(record === null ? 400 : 204);
      response.end();
    });
  });
  server.listen(socket);
  server.unref();
  process.env[WITNESS_SOCKET] = socket;
  return {
    records: () => ledger.map((record) => ({ ...record })),
    close: () => {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
