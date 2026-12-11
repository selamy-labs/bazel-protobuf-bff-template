// Story: a note kept in the local store outlives a server restart (specs/story-matrix.json). The development
// bundle and server over --store=local; after the restart, a fresh browser must identify again before the server
// answers, and the owner reads the note back from it while another identity is refused.
import { mkdtemp } from "node:fs/promises";
import path from "node:path";

import { startStack } from "../stack.mjs";
import { checkpointScreen, createNote, expect, expectFailure, openNote, test } from "./harness.mjs";

const extended = test.extend({
  stack: async ({}, use) => {
    const dir = await mkdtemp(
      path.join(process.env.TEST_TMPDIR ?? process.env.TMPDIR ?? "/tmp", "store-"),
    );
    const stack = await startStack("/", { store: ["--store=local", `--data-dir=${dir}`] });
    await use(stack);
    await stack.stop();
  },
});

const originsOf = (stack) => [stack.origin, new URL(stack.bffUrl).origin];

async function identify(page, subject) {
  await page.getByLabel(/Test identity/).fill(subject);
}

extended(
  "a note survives a server restart and only its owner reads it back after identifying again",
  async ({ journeys, stack }) => {
    const before = originsOf(stack);
    const writer = await journeys.open({ allowedOrigins: before, devIdentityControl: true });
    await writer.goto(stack.origin);
    await identify(writer, "owner-one");
    await checkpointScreen(writer, before, "identified before restart");
    await createNote(writer, "Garden", "Plant the tulips in October");
    await expect(writer.getByRole("heading", { name: "Garden" })).toBeVisible();
    const name = await writer.getByTestId("note-name").textContent();
    await checkpointScreen(writer, before, "created before restart");
    await writer.context().close();

    await stack.restartServer();
    const after = originsOf(stack);
    expect(after[1]).not.toBe(before[1]);

    const reader = await journeys.open({ allowedOrigins: after, devIdentityControl: true });
    await reader.goto(stack.origin);
    await identify(reader, "");
    await checkpointScreen(reader, after, "fresh browser after restart");
    expectFailure(reader, "GetNote", 401);
    await openNote(reader, name);
    await expect(reader.getByRole("alert")).toHaveText("Authentication is required.");
    await checkpointScreen(reader, after, "refused before identifying");

    await identify(reader, "owner-two");
    expectFailure(reader, "GetNote", 404);
    await openNote(reader, name);
    await expect(reader.getByRole("alert")).toHaveText("Not found.");
    await checkpointScreen(reader, after, "another identity refused");

    await identify(reader, "owner-one");
    await openNote(reader, name);
    await expect(reader.getByRole("heading", { name: "Garden" })).toBeVisible();
    await expect(reader.getByTestId("note-body")).toHaveText("Plant the tulips in October");
    await checkpointScreen(reader, after, "owner read back after restart");
  },
);
