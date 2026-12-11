// Source/browser witness for spec009 T016/T017. Uses the production binary and built UI on
// one origin with the existing external signed local issuer. This is not a container witness.
import { test as base, expect } from "@playwright/test";

import { sameOriginJourney } from "./same-origin-journey.mjs";
import { startSameOriginProduction } from "./stack.mjs";

const test = base.extend({
  stack: [
    async ({}, use) => {
      const stack = await startSameOriginProduction({
        clientId: "single-origin-browser",
        otelEnvironment: "dev",
      });
      try {
        await use(stack);
      } finally {
        await stack.stop();
      }
    },
    { scope: "worker" },
  ],
  notes: async ({ page, stack }, use) => {
    await page.goto(stack.origin + "/");
    await expect(page.getByTestId("sign-in")).toBeVisible();
    await use(page);
  },
});

sameOriginJourney(test);

function nonSameOriginRequests(observed, origin) {
  return observed.filter((entry) => {
    try {
      return new URL(entry.url).origin !== origin;
    } catch {
      return true;
    }
  });
}

test("page requests zero non-same-origin resources across all resource types", async ({
  page,
  stack,
}) => {
  const observed = [];
  page.on("request", (req) => {
    observed.push({ url: req.url(), resourceType: req.resourceType() });
  });
  await page.goto(stack.origin + "/");
  await expect(page.getByTestId("sign-in")).toBeVisible();
  const rpcResponse = page.waitForResponse((reply) => reply.url().endsWith("/CreateNote"));
  await page.getByLabel("Title").fill("origin-gate-check");
  await page.getByRole("button", { name: "Create note" }).click();
  expect((await rpcResponse).status()).toBe(401);

  expect(observed.some((entry) => entry.resourceType === "document")).toBe(true);
  expect(observed.some((entry) => entry.resourceType === "script")).toBe(true);
  expect(observed.some((entry) => entry.url.endsWith("/CreateNote"))).toBe(true);
  expect(nonSameOriginRequests(observed, stack.origin)).toEqual([]);

  // Negative control: verify the monitor catches any planted off-origin subresource request.
  const planted = "https://external.example.invalid/planted.png";
  await page.route(planted, (route) => route.abort());
  await page.evaluate((src) => {
    const img = document.createElement("img");
    img.src = src;
    document.body.appendChild(img);
  }, planted);
  await expect.poll(() => nonSameOriginRequests(observed, stack.origin).length).toBeGreaterThan(0);
  expect(nonSameOriginRequests(observed, stack.origin)).toContainEqual({
    url: planted,
    resourceType: "image",
  });
});
