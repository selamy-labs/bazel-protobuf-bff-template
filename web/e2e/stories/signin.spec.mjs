// Story: a visitor signs in through the identity provider and keeps a note (specs/story-matrix.json). The
// production bundle and the production server, its verifier pointed at a separate issuer behind a redirect; the
// signed-out visitor is refused by the server, in a context of its own.
import { startProductionStack } from "../stack.mjs";
import {
  checkpointScreen,
  createNote,
  expect,
  expectFailure,
  openNote,
  signIn,
  test,
} from "./harness.mjs";

const extended = test.extend({
  stack: async ({}, use) => {
    const stack = await startProductionStack("/");
    await use(stack);
    await stack.stop();
  },
});

const originsOf = (stack) => [stack.origin, new URL(stack.bffUrl).origin, stack.issuer.origin];

extended(
  "a signed-out visitor is refused by the server and told to sign in",
  async ({ journeys, stack }) => {
    const origins = originsOf(stack);
    const page = await journeys.open({ allowedOrigins: origins });
    await page.goto(stack.origin);
    await expect(page.getByRole("status")).toHaveText("Not signed in.");
    await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
    await checkpointScreen(page, origins, "signed out");
    expectFailure(page, "CreateNote", 401);
    const [response] = await Promise.all([
      page.waitForResponse((r) => r.url().endsWith("/CreateNote")),
      createNote(page, "Before signing in", "kept nowhere"),
    ]);
    expect(response.status()).toBe(401);
    expect(response.request().headers()["authorization"]).toBeUndefined();
    await expect(page.getByRole("alert")).toHaveText("Authentication is required.");
    await expect(page.getByRole("status")).toHaveText("Not signed in.");
    await expect(page.getByTestId("note")).toHaveCount(0);
    await checkpointScreen(page, origins, "refused while signed out");
  },
);

extended(
  "a visitor signs in through the identity provider, creates a note and opens it after a reload",
  async ({ journeys, stack }) => {
    const origins = originsOf(stack);
    const page = await journeys.open({ allowedOrigins: origins });
    await page.goto(stack.origin);
    await expect(page.getByRole("status")).toHaveText("Not signed in.");
    await checkpointScreen(page, origins, "landing");
    await signIn(page, stack, origins, "ana");
    const [response] = await Promise.all([
      page.waitForResponse((r) => r.url().endsWith("/CreateNote")),
      createNote(page, "Weekly plan", "Call the plumber on Tuesday"),
    ]);
    expect(response.status()).toBe(200);
    expect(response.request().headers()["authorization"]).toBe(
      `Bearer ${stack.issuer.issued.at(-1)}`,
    );
    await expect(page.getByRole("heading", { name: "Weekly plan" })).toBeVisible();
    const name = await page.getByTestId("note-name").textContent();
    expect(name).toMatch(/^notes\/[a-z0-9-]+$/);
    await checkpointScreen(page, origins, "note created");
    await page.reload();
    await expect(page.getByTestId("signed-in")).toHaveText("Signed in as ana");
    await expect(page.getByTestId("note")).toHaveCount(0);
    await checkpointScreen(page, origins, "reloaded");
    await openNote(page, name);
    await expect(page.getByRole("heading", { name: "Weekly plan" })).toBeVisible();
    await expect(page.getByTestId("note-body")).toHaveText("Call the plumber on Tuesday");
    await checkpointScreen(page, origins, "note opened");
  },
);
