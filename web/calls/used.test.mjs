// The planted cases of the used-calls analysis (@bff_template_quality//calls:used.mjs).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const planted = "web/calls/testdata/planted";
const analyzeIn = (cwd, entries) =>
  spawnSync(process.execPath, [path.resolve(process.env.USED), "tsconfig.json", ...entries], {
    cwd,
    encoding: "utf8",
  });
const analyze = (...entries) => analyzeIn(process.cwd(), entries);
const calls = ({ stdout }) => stdout.split("\n").flatMap((line) => line.split("\t")[0] || []);

test("a page's calls are found, directly and through a type it declares; a use in a test is not", () => {
  const result = analyze(`${planted}/main.ts`);
  assert.deepEqual(
    calls(result),
    [
      "/template.auth.v1.SignInService/GetSignInDiscovery",
      "/template.notes.v1.NoteService/CreateNote",
    ],
    result.stderr,
  );
});

test("the call only a test uses is found once the test is an entry point", () => {
  const result = analyze(`${planted}/main.ts`, `${planted}/main.test.ts`);
  assert.ok(calls(result).includes("/template.notes.v1.NoteService/GetNote"), result.stderr);
});

test("a client that does not type-check is refused", () => {
  const result = analyze(`${planted}/broken.ts`);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /does not type-check/);
});

test("no entry point is refused", () => {
  assert.equal(analyze().status, 2);
});

test("a local implementation sharing the real client's type does not prove a call", () => {
  // Arrange
  const entry = `${planted}/mixed.ts`;

  // Act
  const result = analyze(entry);

  // Assert
  assert.deepEqual(
    { status: result.status, calls: calls(result) },
    { status: 0, calls: [] },
    result.stderr,
  );
});

const copyRealFiles = (src, dst) => {
  if (statSync(src).isDirectory()) {
    mkdirSync(dst, { recursive: true });
    for (const entry of readdirSync(src)) {
      copyRealFiles(path.join(src, entry), path.join(dst, entry));
    }
    return;
  }
  writeFileSync(dst, readFileSync(src));
};

test("the production entry excludes a call planted in test identity", async (t) => {
  // Arrange
  const root = mkdtempSync(path.join(os.tmpdir(), "calls-program-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  mkdirSync(path.join(root, "web"));
  for (const input of ["tsconfig.json", "node_modules", "proto", "web/client"]) {
    symlinkSync(path.resolve(input), path.join(root, input));
  }
  copyRealFiles("web/app", path.join(root, "web/app"));
  const dev = "web/app/test-identity.tsx";
  const fixture = path.join(root, dev);
  appendFileSync(
    fixture,
    `
import { createNotesClient } from "../client/transport.js";
export const plantedCall = () => createNotesClient("", () => null, { deadlineMs: 2000 })
  .getNote({ name: "notes/dev" });
`,
  );

  for (const [name, entry, hasDevCall] of [
    ["production entry", process.env.PRODUCTION_ENTRY, false],
    ["development control", dev, true],
  ]) {
    await t.test(name, () => {
      // Act
      const { status, stdout, stderr } = analyzeIn(root, [entry]);

      // Assert
      assert.deepEqual(
        { status, hasDevCall: stdout.includes(dev) },
        { status: 0, hasDevCall },
        stderr,
      );
    });
  }
});
