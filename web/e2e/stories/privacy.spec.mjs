// Story: two people, each signed in through the identity provider in a browser of their own, cannot read each
// other's notes (specs/story-matrix.json). The production bundle and server; the refusal is the server's.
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

extended(
  "a second account cannot open the first account's note, and the owner still can",
  async ({ journeys, stack }) => {
    const origins = [stack.origin, new URL(stack.bffUrl).origin, stack.issuer.origin];
    const owner = await journeys.open({ allowedOrigins: origins });
    await owner.goto(stack.origin);
    await checkpointScreen(owner, origins, "owner landing");
    await signIn(owner, stack, origins, "ana");
    await createNote(owner, "Bank details", "Account ends 4821");
    await expect(owner.getByRole("heading", { name: "Bank details" })).toBeVisible();
    const name = await owner.getByTestId("note-name").textContent();
    await checkpointScreen(owner, origins, "owner created");

    const other = await journeys.open({ allowedOrigins: origins });
    await other.goto(stack.origin);
    await expect(other.getByRole("status")).toHaveText("Not signed in.");
    await checkpointScreen(other, origins, "second account landing");
    await signIn(other, stack, origins, "bob");
    expectFailure(other, "GetNote", 404);
    const [response] = await Promise.all([
      other.waitForResponse((r) => r.url().endsWith("/GetNote")),
      openNote(other, name),
    ]);
    expect(response.status()).toBe(404);
    await expect(other.getByRole("alert")).toHaveText("Not found.");
    await expect(other.getByText("Account ends 4821")).toHaveCount(0);
    await checkpointScreen(other, origins, "second account refused");

    await openNote(owner, name);
    await expect(owner.getByTestId("note-body")).toHaveText("Account ends 4821");
    await checkpointScreen(owner, origins, "owner reopened");
  },
);
