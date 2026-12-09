// Browser production-parity witness: verifies that the production bundle renders zero
// environment pills, banners, meta flags, non-production copy, or test-identity controls at both
// desktop (1440x900) and mobile (375x812) viewports, and produces byte-identical frames across
// dev and prod telemetry environment configurations.
import { test as base, expect } from "@playwright/test";

import { startSameOriginProduction } from "./stack.mjs";

const VIEWPORTS = [
  { name: "desktop", width: 1440, height: 900 },
  { name: "mobile", width: 375, height: 812 },
];

const FORBIDDEN_COPY =
  /\b(uat|acceptance environment|user acceptance testing|test site|use invented details|demo environment|demo mode|demo banner|demo site|staging environment|staging banner|non-production environment|not for production|test identity)\b/i;
const FORBIDDEN_MARKER =
  /(^|[^a-z0-9_])(uat|dev|staging|sandbox|non-?prod|test)[-_](pill|banner|badge|ribbon|watermark|strip|identity)([^a-z0-9_]|$)/i;
const FORBIDDEN_META = /(dev|uat|staging|env)[-_]?(banner|pill|badge|mode|name|marker)/i;
const FORBIDDEN_CONFIG_KEY = /(env|environment|banner|pill|uat|staging|mode)/i;

function findEnvironmentViolations(snapshot) {
  const findings = [];
  if (FORBIDDEN_COPY.test(snapshot.title)) {
    findings.push(`title:${snapshot.title}`);
  }
  if (FORBIDDEN_COPY.test(snapshot.text)) {
    findings.push("copy:forbidden-text");
  }
  for (const meta of snapshot.metas) {
    if (FORBIDDEN_META.test(meta.name) || FORBIDDEN_COPY.test(meta.content)) {
      findings.push(`meta:${meta.name}`);
    }
  }
  for (const marker of snapshot.markers) {
    if (FORBIDDEN_MARKER.test(marker)) {
      findings.push(`marker:${marker}`);
    }
  }
  for (const key of snapshot.configKeys) {
    if (FORBIDDEN_CONFIG_KEY.test(key)) {
      findings.push(`config:${key}`);
    }
  }
  return findings;
}

async function collectSnapshot(page, configKeys) {
  const dom = await page.evaluate(() => {
    const metas = [...document.querySelectorAll("meta")].map((element) => ({
      name: element.getAttribute("name") ?? "",
      content: element.getAttribute("content") ?? "",
    }));
    const markers = [];
    for (const element of document.querySelectorAll("*")) {
      for (const attr of ["data-testid", "id", "class", "aria-label"]) {
        const value = element.getAttribute(attr);
        if (value) markers.push(value);
      }
    }
    return {
      title: document.title,
      text: document.body.innerText,
      metas,
      markers,
    };
  });
  return { ...dom, configKeys };
}

const test = base.extend({
  stacks: [
    async ({}, use) => {
      const dev = await startSameOriginProduction({
        clientId: "prod-parity-check",
        otelEnvironment: "dev",
      });
      let prod;
      try {
        prod = await startSameOriginProduction({
          clientId: "prod-parity-check",
          otelEnvironment: "prod",
        });
        await use({ dev, prod });
      } finally {
        if (prod) await prod.stop();
        await dev.stop();
      }
    },
    { scope: "worker" },
  ],
});

test("dev and prod configs render identical frames with zero environment markers at 1440x900 and 375x812", async ({
  browser,
  stacks,
}) => {
  for (const viewport of VIEWPORTS) {
    const devContext = await browser.newContext({ viewport });
    const prodContext = await browser.newContext({ viewport });
    try {
      const devPage = await devContext.newPage();
      const prodPage = await prodContext.newPage();

      await devPage.goto(stacks.dev.origin + "/");
      await prodPage.goto(stacks.prod.origin + "/");
      await expect(devPage.getByTestId("sign-in")).toBeVisible();
      await expect(prodPage.getByTestId("sign-in")).toBeVisible();

      const devConfig = await (
        await devPage.request.get(stacks.dev.origin + "/config.json")
      ).json();
      const prodConfig = await (
        await prodPage.request.get(stacks.prod.origin + "/config.json")
      ).json();

      const devSnap = await collectSnapshot(devPage, Object.keys(devConfig));
      const prodSnap = await collectSnapshot(prodPage, Object.keys(prodConfig));

      expect(findEnvironmentViolations(devSnap)).toEqual([]);
      expect(findEnvironmentViolations(prodSnap)).toEqual([]);
      expect(devSnap.title).toBe("Notes");
      expect(devSnap.title).toBe(prodSnap.title);
      expect(devSnap.text).toBe(prodSnap.text);
      expect(devSnap.metas).toEqual(prodSnap.metas);
      expect(devSnap.markers).toEqual(prodSnap.markers);

      const devPng = await devPage.screenshot({ fullPage: true });
      const prodPng = await prodPage.screenshot({ fullPage: true });
      expect(Buffer.compare(devPng, prodPng)).toBe(0);
    } finally {
      await prodContext.close();
      await devContext.close();
    }
  }
});

test("parity inspector rejects planted UAT pill, dev banner, and environment meta marker", async ({
  browser,
  stacks,
}) => {
  const context = await browser.newContext({ viewport: VIEWPORTS[0] });
  try {
    const page = await context.newPage();
    await page.goto(stacks.dev.origin + "/");
    await expect(page.getByTestId("sign-in")).toBeVisible();
    const config = await (await page.request.get(stacks.dev.origin + "/config.json")).json();
    const configKeys = Object.keys(config);

    // Clean control first.
    expect(findEnvironmentViolations(await collectSnapshot(page, configKeys))).toEqual([]);

    // Plant forbidden pill, banner, non-production copy, and environment meta tag.
    await page.evaluate(() => {
      const meta = document.createElement("meta");
      meta.setAttribute("name", "APP_DEV_BANNER");
      meta.setAttribute("content", "true");
      document.head.appendChild(meta);

      const pill = document.createElement("aside");
      pill.className = "uat-pill";
      pill.textContent = "Acceptance environment";
      document.body.prepend(pill);

      const banner = document.createElement("div");
      banner.setAttribute("data-testid", "dev-banner");
      banner.textContent = "Test site - Use invented details";
      document.body.prepend(banner);
    });

    const violations = findEnvironmentViolations(await collectSnapshot(page, configKeys));
    expect(violations).toContain("copy:forbidden-text");
    expect(violations).toContain("meta:APP_DEV_BANNER");
    expect(violations).toContain("marker:uat-pill");
    expect(violations).toContain("marker:dev-banner");
  } finally {
    await context.close();
  }
});
