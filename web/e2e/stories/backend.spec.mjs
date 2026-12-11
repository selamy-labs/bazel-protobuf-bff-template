// Story: the server keeps notes in the backend behind it (specs/story-matrix.json). The development bundle, served
// on its own origin; the development server on another, over --store=grpc; and behind it, on a loopback port the
// browser never reaches, the stateful Notes gRPC owner. The browser talks only to the server; the server talks to
// the backend over TCP with a caller token only it holds. When the backend goes away the page says the service is
// unavailable; when it comes back on the same port over the same state, the note is there.
import { startStack } from "../stack.mjs";
import { checkpointScreen, createNote, expect, expectFailure, openNote, test } from "./harness.mjs";

const extended = test.extend({
  stack: async ({}, use) => {
    const stack = await startStack("/", { backend: "grpc" });
    await use(stack);
    await stack.stop();
  },
});

const CREATE = "/template.notes.v1.NoteService/CreateNote";
const GET = "/template.notes.v1.NoteService/GetNote";

async function identify(page, subject) {
  await page.getByLabel(/Test identity/).fill(subject);
}

extended(
  "a note is kept by the backend behind the server, an outage is reported, and the note is back with the backend",
  async ({ journeys, stack }) => {
    const origins = [stack.origin, new URL(stack.bffUrl).origin];
    expect(origins).not.toContain(`http://${stack.backendAddr}`);
    const page = await journeys.open({ allowedOrigins: origins, devIdentityControl: true });
    await page.goto(stack.origin);
    await identify(page, "owner-one");
    await checkpointScreen(page, origins, "identified");

    await createNote(page, "Pantry", "Lentils, rice and oats");
    await expect(page.getByRole("heading", { name: "Pantry" })).toBeVisible();
    const name = await page.getByTestId("note-name").textContent();
    await checkpointScreen(page, origins, "created through the backend");

    await page.reload();
    await identify(page, "owner-one");
    await openNote(page, name);
    await expect(page.getByTestId("note-body")).toHaveText("Lentils, rice and oats");
    await checkpointScreen(page, origins, "read back from the backend");

    await stack.stopBackend();
    expectFailure(page, "GetNote", 503);
    await openNote(page, name);
    await expect(page.getByRole("alert")).toHaveText("The service is unavailable. Try again.");
    await checkpointScreen(page, origins, "backend unavailable");

    await stack.restartBackend();
    await openNote(page, name);
    await expect(page.getByRole("heading", { name: "Pantry" })).toBeVisible();
    await expect(page.getByRole("alert")).toHaveCount(0);
    await checkpointScreen(page, origins, "backend back");

    // The backend's own ledger: the server, not the browser, made every call, over HTTP/2 gRPC, as the owner.
    const calls = await stack.backendCalls();
    const answered = calls.filter((c) => c.status === "ok");
    expect(answered.map((c) => c.procedure)).toEqual([CREATE, GET, GET]);
    for (const call of answered) {
      expect(call.protocol).toBe("HTTP/2.0");
      expect(call.contentType).toMatch(/^application\/grpc/);
      expect(call.owner).toBe("owner-one");
      expect(call.noteName).toBe(name);
    }
  },
);
