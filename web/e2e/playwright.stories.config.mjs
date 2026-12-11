// The interactive story suite (specs/story-matrix.json): every story at a desktop and a phone viewport against
// real servers, no retries, a trace kept only for a failure, a JSON report, and the registry gate as a reporter.
// A passing run leaves no media. The run's evidence key is made here, in the runner, before any worker starts.
import path from "node:path";
import { fileURLToPath } from "node:url";

import { browserLaunchOptions } from "./stack.mjs";
import { ensureGateKey } from "./stories/harness-evidence.mjs";
import { VIEWPORT_SIZES } from "./stories/registry.mjs";

ensureGateKey();

const outputs = process.env.TEST_UNDECLARED_OUTPUTS_DIR ?? "test-results";
const here = path.dirname(fileURLToPath(import.meta.url));

export default {
  forbidOnly: true,
  fullyParallel: true,
  outputDir: `${outputs}/stories`,
  reporter: [
    ["list"],
    ["json", { outputFile: `${outputs}/stories-report.json` }],
    [path.join(here, "stories", "gate-reporter.mjs")],
  ],
  retries: 0,
  testDir: "stories",
  testMatch: "*.spec.mjs",
  timeout: 60000,
  use: {
    browserName: "chromium",
    launchOptions: browserLaunchOptions(),
    screenshot: "off",
    trace: "retain-on-failure",
    video: "off",
  },
  projects: [
    {
      name: "desktop-1440x900",
      use: {
        viewport: VIEWPORT_SIZES["desktop-1440x900"],
        deviceScaleFactor: 1,
        isMobile: false,
        hasTouch: false,
      },
    },
    {
      name: "mobile-375x812",
      use: {
        viewport: VIEWPORT_SIZES["mobile-375x812"],
        deviceScaleFactor: 2,
        isMobile: true,
        hasTouch: true,
      },
    },
  ],
  workers: 2,
};
