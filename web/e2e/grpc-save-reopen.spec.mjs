// Story #63 / Task #64 browser <-> Python CLI save/reopen proof across the shared Connect BFF and stateful fake Notes gRPC owner.
import path from "node:path";

import { expect, test } from "@playwright/test";

import { runStory63SaveReopenFlow } from "./grpc-save-reopen.mjs";

const required = (name) => {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} is not set; run this through bazel test`);
  }
  return value;
};

test("seeded user saves via browser, reads via CLI, sees unavailable during owner stop, and reopens after restart", async ({
  browser,
}) => {
  test.setTimeout(90000);
  const outRoot = process.env.TEST_UNDECLARED_OUTPUTS_DIR ?? "test-results";
  const evidence = await runStory63SaveReopenFlow({
    browser,
    outDir: path.join(outRoot, "grpc-save-reopen"),
    bffBin: required("BFF_BIN"),
    grpcOwnerBin: required("GRPC_OWNER_BIN"),
    notesCliBin: required("NOTES_CLI_BIN"),
    webDist: required("WEB_DIST"),
  });

  expect(evidence.subject).toBe("ana");
  expect(evidence.media.frames).toBeGreaterThanOrEqual(20);
  expect(Number(evidence.media.brightRatio)).toBeGreaterThanOrEqual(0.005);
  expect(evidence.media.gifBytes).toBeGreaterThan(0);
  expect(evidence.media.webmBytes).toBeGreaterThan(0);
});
