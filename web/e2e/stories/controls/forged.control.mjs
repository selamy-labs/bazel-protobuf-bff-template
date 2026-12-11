// Control: a plain Playwright test, outside the harness, that claims a checkpoint by pushing the annotation the
// gate once trusted. Playwright passes it; the gate must not.
import { test } from "@playwright/test";

test("an un-instrumented test that forges a checkpoint", async () => {
  test.info().annotations.push({ type: "checkpoint", description: "forged" });
});
