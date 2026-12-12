// The registry gate's execution-level controls (Row 135): a real Playwright run of the control stories through
// the real harness and gate reporter, judged from Playwright's JSON report and the gate's own verdict.
// - an honest story through the harness passes Playwright and the gate;
// - a plain test that pushes its own { type: "checkpoint" } annotation passes Playwright, and the gate refuses it;
// - a story whose page throws after its last checkpoint fails, because the fixture drains and closes the pages
//   before its final check.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { VIEWPORTS } from "../registry.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

const HONEST = ["honest.control.mjs", "an honest story through the harness"];
const FORGED = ["forged.control.mjs", "an un-instrumented test that forges a checkpoint"];
const SOCKET = ["socket-forgery.control.mjs", "a substituted fixture forges witness records"];
const BINDING = ["binding.control.mjs", "a story with a forbidden binding"];
const LATE = ["late-error.control.mjs", "a page error after the last checkpoint"];
const LATE_ERROR = "a late failure after the last checkpoint";

const id = ([file, title]) => `${file} :: ${title}`;

function run() {
  const out = mkdtempSync(
    path.join(process.env.TEST_TMPDIR ?? process.env.TMPDIR ?? "/tmp", "controls-"),
  );
  const matrixPath = path.join(out, "controls-matrix.json");
  writeFileSync(
    matrixPath,
    JSON.stringify({
      viewports: VIEWPORTS,
      clauses: [
        {
          id: "controls",
          witnesses: [HONEST, FORGED, SOCKET, LATE, BINDING].map(([file, title]) => ({
            layer: "browser",
            status: "active",
            file,
            title,
          })),
        },
      ],
    }),
  );
  const gatePath = path.join(out, "gate.json");
  const child = spawnSync(
    process.execPath,
    [
      require.resolve("@playwright/test/cli"),
      "test",
      "--config",
      path.join(here, "controls.config.mjs"),
    ],
    {
      cwd: process.cwd(),
      encoding: "utf8",
      env: {
        ...process.env,
        STORY_GATE_KEY: "",
        CONTROLS_OUTPUT_DIR: out,
        STORY_MATRIX: matrixPath,
        STORY_GATE_REPORT: gatePath,
      },
      timeout: 240000,
    },
  );
  const output = `${child.stdout}\n${child.stderr}`;
  const report = JSON.parse(readFileSync(path.join(out, "controls-report.json"), "utf8"));
  const gate = JSON.parse(readFileSync(gatePath, "utf8"));
  return { status: child.status, output, report, gate };
}

// Playwright's own verdict per "file :: title [project]", from its JSON report.
function playwrightResults(report) {
  const results = new Map();
  const walk = (suite) => {
    for (const spec of suite.specs ?? []) {
      for (const t of spec.tests) {
        const last = t.results.at(-1);
        results.set(`${spec.file} :: ${spec.title} [${t.projectName}]`, {
          status: last.status,
          errors: last.errors.map((e) => e.message ?? "").join("\n"),
        });
      }
    }
    for (const child of suite.suites ?? []) walk(child);
  };
  for (const suite of report.suites) walk(suite);
  return results;
}

const controls = run();
const playwright = playwrightResults(controls.report);
const gateProblems = (story) =>
  controls.gate.problems.filter((p) => p.startsWith(`${id(story)} [`));

test("the controls ran at both viewports and the gate failed the run", () => {
  assert.equal(playwright.size, 10, controls.output);
  assert.notEqual(controls.status, 0, controls.output);
  assert.match(controls.output, /story gate: \d+ problem\(s\)/);
});

test("an honest story through the harness passes Playwright and the gate", () => {
  for (const viewport of VIEWPORTS) {
    assert.equal(playwright.get(`${id(HONEST)} [${viewport}]`).status, "passed", controls.output);
  }
  assert.deepEqual(gateProblems(HONEST), []);
});

test("a plain test pushing its own checkpoint annotation passes Playwright and fails checkExecution", () => {
  for (const viewport of VIEWPORTS) {
    assert.equal(playwright.get(`${id(FORGED)} [${viewport}]`).status, "passed", controls.output);
    const problems = gateProblems(FORGED).filter((p) => p.includes(`[${viewport}]`));
    for (const pattern of [
      /forged or misplaced story evidence/,
      /empty: no checkpointScreen ran/,
      /did not run through the journeys fixture/,
    ]) {
      assert.ok(
        problems.some((p) => pattern.test(p)),
        `${pattern}\n${problems.join("\n")}`,
      );
    }
  }
});

test("a page error after the last checkpoint fails the story in the fixture's final check", () => {
  for (const viewport of VIEWPORTS) {
    const result = playwright.get(`${id(LATE)} [${viewport}]`);
    assert.equal(result.status, "failed", controls.output);
    assert.match(result.errors, /unexpected errors or origins at the end/);
    assert.ok(result.errors.includes(LATE_ERROR), result.errors);
    assert.ok(
      gateProblems(LATE).some((p) => p === `${id(LATE)} [${viewport}]: failed`),
      gateProblems(LATE).join("\n"),
    );
  }
});

test("fixture substitution and direct socket forgery fail both gates", () => {
  for (const viewport of VIEWPORTS) {
    assert.equal(playwright.get(`${id(SOCKET)} [${viewport}]`).status, "passed", controls.output);
    assert.ok(
      gateProblems(SOCKET).some(
        (p) => p.includes(`[${viewport}]`) && p.includes("forged or misplaced"),
      ),
      controls.output,
    );
  }
  assert.ok(
    controls.gate.problems.some(
      (p) => p.startsWith("socket-forgery.control.mjs:") && p.includes("imports"),
    ),
    controls.output,
  );
});

test("the gate rejects a story with a string literal constructor binding", () => {
  for (const viewport of VIEWPORTS) {
    assert.equal(playwright.get(`${id(BINDING)} [${viewport}]`).status, "passed", controls.output);
  }
  assert.ok(
    controls.gate.problems.some(
      (p) => p.startsWith("binding.control.mjs:") && p.includes("reads constructor"),
    ),
    controls.output,
  );
});
