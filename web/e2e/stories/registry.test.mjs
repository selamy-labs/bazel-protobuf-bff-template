// The story registry gate (specs/story-matrix.json): the real matrix against the real story sources, required
// tests and CI workflow passes statically, and each way a story can go missing, quiet or orphaned is refused,
// statically and at execution level.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { EVIDENCE, signEvidence } from "./harness-evidence.mjs";
import { browserWitnesses, checkExecution, checkMatrix, VIEWPORTS } from "./registry.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (name) => {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} is not set; run this through bazel test`);
  }
  return readFileSync(value, "utf8");
};

const matrix = JSON.parse(read("STORY_MATRIX"));
const requiredTests = new Set(
  read("REQUIRED_TESTS")
    .split("\n")
    .map((line) => line.trim().split(/\s+/)[0])
    .filter((label) => label && !label.startsWith("#")),
);
const ciWorkflow = read("CI_WORKFLOW");
const stories = Object.fromEntries(
  readdirSync(here)
    .filter((name) => name.endsWith(".spec.mjs"))
    .map((name) => [name, readFileSync(path.join(here, name), "utf8")]),
);
const context = { stories, requiredTests, ciWorkflow };
const clone = (value) => structuredClone(value);

// The run's evidence key, as the story config makes it, and what the harness signs with it.
const KEY = "a1".repeat(32);
const evidence = (record, key = KEY) => ({
  type: EVIDENCE,
  description: signEvidence(key, record),
});
function harnessEvidence(testId, project, { retry = 0, checkpoints = 2, key = KEY } = {}) {
  const records = [];
  for (let seq = 1; seq <= checkpoints; seq += 1) {
    records.push(
      evidence({ kind: "checkpoint", testId, project, retry, seq, label: `screen ${seq}` }, key),
    );
  }
  records.push(evidence({ kind: "closed", testId, project, retry, journeys: 1, checkpoints }, key));
  return records;
}

// A run in which every named story passed at both viewports through the harness, with checkpoints.
function passingRun(m = matrix) {
  return [...browserWitnesses(m)].flatMap((id) => {
    const [file, title] = id.split(" :: ");
    return VIEWPORTS.map((project) => {
      const testId = `${id} @ ${project}`;
      return {
        id: testId,
        file,
        suitePath: [],
        title,
        project,
        expectedStatus: "passed",
        annotations: [],
        results: [
          {
            retry: 0,
            status: "passed",
            duration: 1200,
            annotations: harnessEvidence(testId, project),
          },
        ],
      };
    });
  });
}

const expectProblem = (problems, pattern) =>
  assert.ok(
    problems.some((p) => pattern.test(p)),
    `expected a problem matching ${pattern}, got:\n${problems.join("\n")}`,
  );

test("the real matrix, stories, required tests and CI pass the static gate", () => {
  assert.deepEqual(checkMatrix(matrix, context), []);
  assert.ok(browserWitnesses(matrix).size >= 5);
  assert.deepEqual(matrix.viewports, ["desktop-1440x900", "mobile-375x812"]);
});

test("every story file is in the matrix and every active browser witness is a story", () => {
  assert.ok(Object.keys(stories).length >= 4, Object.keys(stories).join(", "));
  for (const layer of ["browser", "transport", "image", "nfr"]) {
    assert.ok(
      matrix.clauses.some((c) =>
        c.witnesses.some((w) => w.layer === layer && w.status === "active"),
      ),
      `no active ${layer} witness`,
    );
  }
  assert.ok(matrix.clauses.some((c) => c.witnesses.some((w) => w.status === "blocked")));
});

test("a complete passing run passes the execution gate", () => {
  assert.deepEqual(checkExecution(matrix, passingRun(), KEY), []);
});

test("execution: without the run's evidence key nothing passes", () => {
  expectProblem(checkExecution(matrix, passingRun(), undefined), /no evidence key/);
});

test("static: skipped, fixme, focused and expected-to-fail stories are refused", () => {
  const [file, source] = Object.entries(stories)[0];
  for (const edit of [
    (s) => s.replace(/extended\(/, "extended.skip("),
    (s) => s.replace(/extended\(/, "extended.fixme("),
    (s) => s.replace(/extended\(/, "extended.only("),
    (s) => `${s}\nextended.fail(true);\n`,
    (s) => `${s}\ntest.describe.skip("x", () => {});\n`,
  ]) {
    const problems = checkMatrix(matrix, {
      ...context,
      stories: { ...stories, [file]: edit(source) },
    });
    expectProblem(problems, new RegExp(`^${file.replace(".", "\\.")}: `));
  }
});

test("static: a story the matrix does not name is orphaned", () => {
  const extra = 'extended("an unregistered story", async () => {});\n';
  const problems = checkMatrix(matrix, {
    ...context,
    stories: { ...stories, "extra.spec.mjs": extra },
  });
  expectProblem(problems, /orphaned story: extra\.spec\.mjs :: an unregistered story/);
});

test("static: a browser witness with no story behind it is refused", () => {
  const m = clone(matrix);
  m.clauses[0].witnesses.push({
    layer: "browser",
    status: "active",
    file: "signin.spec.mjs",
    title: "nope",
  });
  expectProblem(checkMatrix(m, context), /declares no story "nope"/);
  m.clauses[0].witnesses.push({
    layer: "browser",
    status: "active",
    file: "gone.spec.mjs",
    title: "x",
  });
  expectProblem(checkMatrix(m, context), /no story file gone\.spec\.mjs/);
});

test("static: other witnesses must be required tests or CI commands, and blocked ones need an owner", () => {
  const m = clone(matrix);
  m.clauses[0].witnesses.push({ layer: "transport", status: "active", bazel: "//not:required" });
  m.clauses[0].witnesses.push({
    layer: "image",
    status: "active",
    ci_command: "tools/checks/absent.sh",
  });
  m.clauses[0].witnesses.push({ layer: "nfr", status: "active" });
  m.clauses[0].witnesses.push({
    layer: "browser",
    status: "blocked",
    target: "T017",
    reason: "gate",
  });
  m.clauses[0].witnesses.push({ layer: "sideways", status: "pending", bazel: "//x" });
  const problems = checkMatrix(m, context);
  expectProblem(problems, /\/\/not:required is not in tools\/checks\/required_tests\.txt/);
  expectProblem(problems, /CI does not run tools\/checks\/absent\.sh/);
  expectProblem(problems, /an active witness names a story/);
  expectProblem(problems, /a blocked witness needs owner/);
  expectProblem(problems, /layer "sideways"/);
  expectProblem(problems, /status "pending"/);
});

test("static: every reconciled spec keeps a clause, and the viewports are exactly the two", () => {
  const m = clone(matrix);
  m.clauses = m.clauses.filter((c) => c.spec !== "009");
  m.viewports = ["desktop-1440x900"];
  const problems = checkMatrix(m, context);
  expectProblem(problems, /spec 009 has no clause/);
  expectProblem(problems, /viewports must be exactly/);
});

test("execution: a story unexecuted at either viewport is refused", () => {
  for (const viewport of VIEWPORTS) {
    const run = passingRun();
    run.splice(
      run.findIndex((t) => t.project === viewport),
      1,
    );
    expectProblem(checkExecution(matrix, run, KEY), new RegExp(`\\[${viewport}\\]: unexecuted`));
  }
});

test("execution: skipped, fixme, failed, retried and empty stories are refused", () => {
  const cases = [
    [
      (t) => ({
        ...t,
        expectedStatus: "skipped",
        results: [{ ...t.results[0], status: "skipped" }],
      }),
      /expected status skipped/,
    ],
    [(t) => ({ ...t, annotations: [{ type: "fixme" }] }), /annotated fixme/],
    [(t) => ({ ...t, results: [{ ...t.results[0], status: "failed" }] }), /: failed$/],
    [(t) => ({ ...t, results: [{ ...t.results[0], status: "failed" }, t.results[0]] }), /retried/],
    [
      (t) => ({ ...t, results: [{ ...t.results[0], annotations: [] }] }),
      /empty: no checkpointScreen ran/,
    ],
    [
      (t) => ({
        ...t,
        results: [
          { ...t.results[0], annotations: harnessEvidence(t.id, t.project, { checkpoints: 0 }) },
        ],
      }),
      /empty: no checkpointScreen ran/,
    ],
    [(t) => ({ ...t, results: [] }), /no result/],
  ];
  for (const [mutate, pattern] of cases) {
    const run = passingRun();
    run[0] = mutate(run[0]);
    expectProblem(checkExecution(matrix, run, KEY), pattern);
  }
});

test("execution: a story that ran but is not registered, or ran elsewhere, is refused", () => {
  const run = passingRun();
  run.push({ ...run[0], title: "an unregistered story" });
  run.push({ ...run[1], project: "tablet-768x1024" });
  const problems = checkExecution(matrix, run, KEY);
  expectProblem(problems, /orphaned execution: .* :: an unregistered story/);
  expectProblem(problems, /not a registry viewport/);
});

test("execution: an un-instrumented test that pushes its own checkpoint annotation is refused", () => {
  // What `test.info().annotations.push({ type: "checkpoint" })` in a plain Playwright test reports.
  const run = passingRun();
  run[0] = {
    ...run[0],
    results: [
      { ...run[0].results[0], annotations: [{ type: "checkpoint", description: "forged" }] },
    ],
  };
  const problems = checkExecution(matrix, run, KEY);
  const where = `${run[0].file} :: ${run[0].title} [${run[0].project}]`;
  expectProblem(problems, /a bare checkpoint annotation is not evidence/);
  expectProblem(problems, /empty: no checkpointScreen ran/);
  expectProblem(problems, /did not run through the journeys fixture/);
  assert.ok(
    problems.every((p) => p.startsWith(where)),
    problems.join("\n"),
  );
});

test("execution: evidence signed with another key, or for another test, viewport or attempt, is refused", () => {
  const forgeries = [
    (t) => harnessEvidence(t.id, t.project, { key: "b2".repeat(32) }),
    (t) => harnessEvidence("another test", t.project),
    (t) =>
      harnessEvidence(
        t.id,
        VIEWPORTS.find((v) => v !== t.project),
      ),
    (t) => harnessEvidence(t.id, t.project, { retry: 1 }),
    (t) => [
      ...harnessEvidence(t.id, t.project).slice(0, -1),
      { type: EVIDENCE, description: '{"kind":"closed","mac":"00"}' },
    ],
  ];
  for (const forge of forgeries) {
    const run = passingRun();
    run[0] = { ...run[0], results: [{ ...run[0].results[0], annotations: forge(run[0]) }] };
    const problems = checkExecution(matrix, run, KEY);
    expectProblem(problems, /forged or misplaced story evidence/);
  }
});

test("execution: a story that bypasses the journeys fixture, or whose fixture did not close clean, is refused", () => {
  const run = passingRun();
  run[0] = {
    ...run[0],
    results: [
      {
        ...run[0].results[0],
        annotations: harnessEvidence(run[0].id, run[0].project).slice(0, -1),
      },
    ],
  };
  expectProblem(checkExecution(matrix, run, KEY), /did not run through the journeys fixture/);
  const miscounted = passingRun();
  const [checkpoint, , closed] = harnessEvidence(miscounted[0].id, miscounted[0].project);
  miscounted[0] = {
    ...miscounted[0],
    results: [{ ...miscounted[0].results[0], annotations: [checkpoint, closed] }],
  };
  expectProblem(checkExecution(matrix, miscounted, KEY), /counted 2 checkpoints, the evidence 1/);
});

test("execution: a skipped duplicate and a passed duplicate of one story at one viewport fail together", () => {
  for (const order of [
    (skipped, passed) => [skipped, passed],
    (skipped, passed) => [passed, skipped],
  ]) {
    const run = passingRun();
    const passed = run[0];
    const skipped = {
      ...passed,
      id: `${passed.id} (repeat)`,
      expectedStatus: "skipped",
      annotations: [{ type: "skip" }],
      results: [{ retry: 0, status: "skipped", duration: 0, annotations: [] }],
    };
    run.splice(0, 1, ...order(skipped, passed));
    const problems = checkExecution(matrix, run, KEY);
    const where = `${passed.file} :: ${passed.title} [${passed.project}]`;
    expectProblem(problems, new RegExp(`duplicate execution: 2 records`));
    expectProblem(problems, /expected status skipped/);
    expectProblem(problems, /: skipped$/);
    assert.ok(
      problems.some((p) => p.startsWith(where)),
      problems.join("\n"),
    );
  }
});

test("execution: the same title under a describe block is another story, orphaned, not a pass", () => {
  const run = passingRun();
  run[0] = { ...run[0], suitePath: ["wrapper"] };
  const problems = checkExecution(matrix, run, KEY);
  expectProblem(problems, /orphaned execution: .* :: wrapper › /);
  expectProblem(problems, new RegExp(`\\[${run[0].project}\\]: unexecuted`));
});

test("static: a story that bypasses the harness or touches its own metadata is refused", () => {
  const [file, source] = Object.entries(stories)[0];
  const cases = [
    [
      (s) => s.replace("./harness.mjs", "./elsewhere.mjs"),
      /does not take its test from \.\/harness\.mjs/,
    ],
    [(s) => `import { test as t } from "@playwright/test";\n${s}`, /imports Playwright directly/],
    [(s) => `${s}\n// test.info().annotations.push({ type: "checkpoint" });\n`, /own metadata/],
    [(s) => `${s}\nconst k = process.env.STORY_GATE_KEY;\n`, /evidence key or signer/],
    [
      (s) => s.replace("async ({ journeys, ", "async ({ page, "),
      /does not open its pages through the journeys fixture/,
    ],
    [(s) => `${s}\nextended.describe("wrapper", () => {});\n`, /describe block/],
  ];
  for (const [edit, pattern] of cases) {
    const edited = edit(source);
    assert.notEqual(edited, source, `the edit for ${pattern} changed nothing`);
    expectProblem(
      checkMatrix(matrix, { ...context, stories: { ...stories, [file]: edited } }),
      pattern,
    );
  }
  const twice = source.replace(
    /\nextended\(\n\s*"([^"]+)"/,
    (whole, title) => `\nextended("${title}", async ({ journeys }) => {});${whole}`,
  );
  expectProblem(
    checkMatrix(matrix, { ...context, stories: { ...stories, [file]: twice } }),
    /declares ".*" twice/,
  );
});
