// The gate's controls (controls.test.mjs): the story suite's projects, harness and gate reporter, over control
// stories that must each meet a known verdict. No traces, screenshots or videos.
import path from "node:path";
import { fileURLToPath } from "node:url";

import { browserLaunchOptions } from "../../stack.mjs";
import { ensureGateKey } from "../harness-evidence.mjs";
import { VIEWPORT_SIZES } from "../registry.mjs";

ensureGateKey();

const here = path.dirname(fileURLToPath(import.meta.url));
const outputs = process.env.CONTROLS_OUTPUT_DIR ?? "test-results";

export default {
  forbidOnly: true,
  fullyParallel: true,
  outputDir: `${outputs}/controls`,
  reporter: [
    ["list"],
    ["json", { outputFile: `${outputs}/controls-report.json` }],
    [path.join(here, "..", "gate-reporter.mjs")],
  ],
  retries: 0,
  testDir: here,
  testMatch: "*.control.mjs",
  timeout: 30000,
  use: {
    browserName: "chromium",
    launchOptions: browserLaunchOptions(),
    screenshot: "off",
    trace: "off",
    video: "off",
  },
  projects: Object.entries(VIEWPORT_SIZES).map(([name, viewport]) => ({
    name,
    use: {
      viewport,
      deviceScaleFactor: name.startsWith("mobile") ? 2 : 1,
      isMobile: name.startsWith("mobile"),
      hasTouch: name.startsWith("mobile"),
    },
  })),
  workers: 2,
};
