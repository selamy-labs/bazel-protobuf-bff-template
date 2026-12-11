// Story: when the store behind the server fails, the page says so and recovers (specs/story-matrix.json). The
// development bundle and server; the fault is injected behind the server by faults.Store, chosen by the subject,
// so the browser, the transport and the server's error mapping are all real.
import { startStack } from "../stack.mjs";
import { checkpointScreen, createNote, expect, expectFailure, test } from "./harness.mjs";

const extended = test.extend({
  stack: async ({}, use) => {
    const stack = await startStack("/");
    await use(stack);
    await stack.stop();
  },
});

async function identify(page, subject) {
  await page.getByLabel(/Test identity/).fill(subject);
}

extended(
  "an unavailable store and an internal store error are reported without detail, and the page recovers",
  async ({ journeys, stack }) => {
    const origins = [stack.origin, new URL(stack.bffUrl).origin];
    const page = await journeys.open({ allowedOrigins: origins, devIdentityControl: true });
    await page.goto(stack.origin);
    await checkpointScreen(page, origins, "landing");

    await identify(page, "fault-unavailable");
    expectFailure(page, "CreateNote", 503);
    await createNote(page, "Errands", "Pick up the parcel");
    await expect(page.getByRole("alert")).toHaveText("The service is unavailable. Try again.");
    await expect(page.getByTestId("note")).toHaveCount(0);
    await checkpointScreen(page, origins, "store unavailable");

    await identify(page, "fault-secret");
    expectFailure(page, "CreateNote", 500);
    await createNote(page, "Errands", "Pick up the parcel");
    await expect(page.getByRole("alert")).toHaveText(/^Something went wrong\. Reference: \S+$/);
    const reference = (await page.getByRole("alert").textContent()).split("Reference: ")[1];
    await expect(page.getByText("planted-internal-detail")).toHaveCount(0);
    expect(await page.content()).not.toContain("planted-internal-detail");
    expect(stack.log()).toContain("planted-internal-detail");
    expect(stack.log()).toContain(reference);
    await checkpointScreen(page, origins, "store error");

    await identify(page, "ana");
    await createNote(page, "Errands", "Pick up the parcel");
    await expect(page.getByRole("heading", { name: "Errands" })).toBeVisible();
    await expect(page.getByRole("alert")).toHaveCount(0);
    await checkpointScreen(page, origins, "recovered");
  },
);
