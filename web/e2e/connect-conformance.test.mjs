import assert from "node:assert/strict";
import test from "node:test";

import { toFailure } from "../client/errors.js";
import { createNotesClient } from "../client/transport.js";
import { startStatefulNotesConnectFake } from "./connect-notes-fake.mjs";
import { startStack } from "./stack.mjs";

const origin = "http://127.0.0.1:4173";
const client = (url, subject) =>
  createNotesClient(url, () => (subject === null ? null : `Bearer test-identity.${subject}`), {
    deadlineMs: 2000,
  });

for (const [name, start] of [
  [
    "fake",
    async () => {
      const fake = await startStatefulNotesConnectFake({ allowedOrigin: origin });
      return { url: fake.url, stop: fake.close };
    },
  ],
  [
    "Go BFF",
    async () => {
      const stack = await startStack("/");
      return { url: stack.bffUrl, stop: stack.stop };
    },
  ],
]) {
  test(`${name}: shared Connect contract`, async (t) => {
    const server = await start();
    t.after(() => server.stop());
    const ana = client(server.url, "ana");
    const bob = client(server.url, "bob");
    const anonymous = client(server.url, null);
    const unavailable = client(server.url, "fault-unavailable");
    const { note } = await ana.createNote({ note: { title: "  Private  ", body: "owner only" } });
    assert.equal(note.title, "Private");
    const opened = await ana.getNote({ name: note.name });
    assert.equal(opened.note.body, "owner only");
    await assert.rejects(
      () => bob.getNote({ name: note.name }),
      (error) => toFailure(error).kind === "not_found",
    );
    await assert.rejects(
      () => ana.createNote({ note: { title: " ", body: "" } }),
      (error) => toFailure(error).kind === "fields",
    );
    await assert.rejects(
      () => anonymous.getNote({ name: note.name }),
      (error) => toFailure(error).kind === "unauthenticated",
    );
    await assert.rejects(
      () => unavailable.createNote({ note: { title: "outage", body: "" } }),
      (error) => toFailure(error).kind === "unavailable",
    );
  });
}
