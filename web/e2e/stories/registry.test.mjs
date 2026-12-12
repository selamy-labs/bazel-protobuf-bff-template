// The story registry gate (specs/story-matrix.json): the real matrix against the real story sources, required
// tests and CI workflow passes statically, and each way a story can go missing, quiet or orphaned is refused,
// statically and at execution level.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { analyzeStory } from "./story-source.mjs";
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

const KEY = [];
function harnessEvidence(testId, project, { retry = 0, checkpoints = 2 } = {}) {
  return Array.from({ length: checkpoints }, (_, index) => ({
    kind: "checkpoint",
    testId,
    retry,
    seq: index + 1,
    label: `screen ${index + 1}`,
    url: "http://example.test",
    at: 5,
  })).concat([{ kind: "closed", testId, retry, journeys: 1, checkpoints, at: 5 }]);
}
// A run in which every named story passed at both viewports through the harness, with checkpoints.
function passingRun(m = matrix) {
  KEY.length = 0;
  const run = [...browserWitnesses(m)].flatMap((id) => {
    const [file, title] = id.split(" :: ");
    return VIEWPORTS.map((project) => {
      const testId = `${id} @ ${project}`;
      KEY.push(...harnessEvidence(testId, project));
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
            annotations: [],
            steps: [
              ...[1, 2].map((n) => ({
                title: `story checkpoint ${n}: screen ${n}`,
                start: 0,
                end: 10,
                browser: true,
              })),
              { title: "story teardown", start: 0, end: 10 },
            ],
          },
        ],
      };
    });
  });
  return run;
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
  expectProblem(checkExecution(matrix, passingRun(), undefined), /no witness ledger/);
});

test("static: skipped, fixme, focused and expected-to-fail stories are refused", () => {
  const [file, source] = Object.entries(stories)[0];
  for (const edit of [
    (s) => s.replace(/test\(/, "test.skip("),
    (s) => s.replace(/test\(/, "test.fixme("),
    (s) => s.replace(/test\(/, "test.only("),
    (s) => `${s}\ntest.fail(true);\n`,
    (s) => `${s}\ntest.describe.skip("x", () => {});\n`,
  ]) {
    const problems = checkMatrix(matrix, {
      ...context,
      stories: { ...stories, [file]: edit(source) },
    });
    expectProblem(problems, new RegExp(`^${file.replaceAll(".", "\\.")}:`));
  }
});

test("static: a story the matrix does not name is orphaned", () => {
  const extra =
    'import { test } from "./harness.mjs";\ntest("an unregistered story", async ({ journeys }) => {});\n';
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
    [(t) => ({ ...t, results: [] }), /no result/],
  ];
  for (const [mutate, pattern] of cases) {
    const run = passingRun();
    run[0] = mutate(run[0]);
    expectProblem(checkExecution(matrix, run, KEY), pattern);
  }
});

test("execution: a story without checkpoint records is refused", () => {
  for (const includeClose of [false, true]) {
    const run = passingRun();
    KEY.splice(0, KEY.length, ...KEY.filter((r) => r.testId !== run[0].id));
    if (includeClose) KEY.push(...harnessEvidence(run[0].id, run[0].project, { checkpoints: 0 }));
    expectProblem(checkExecution(matrix, run, KEY), /empty: no checkpointScreen ran/);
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
  const run = passingRun();
  KEY.splice(0, KEY.length, ...KEY.filter((r) => r.testId !== run[0].id));
  run[0].results[0].annotations = [{ type: "checkpoint", description: "forged" }];
  const problems = checkExecution(matrix, run, KEY);
  expectProblem(problems, /forged or misplaced story evidence/);
  expectProblem(problems, /empty: no checkpointScreen ran/);
  expectProblem(problems, /did not run through the journeys fixture/);
});

test("execution: evidence signed with another key, or for another test, viewport or attempt, is refused", () => {
  for (const mutate of [
    (r) => ({ ...r, testId: "another test" }),
    (r) => ({ ...r, testId: "another viewport" }),
    (r) => ({ ...r, retry: 1 }),
  ]) {
    const run = passingRun();
    for (let i = 0; i < KEY.length; i += 1) {
      if (KEY[i].testId === run[0].id) KEY[i] = mutate(KEY[i]);
    }
    expectProblem(checkExecution(matrix, run, KEY), /empty: no checkpointScreen ran/);
    expectProblem(checkExecution(matrix, run, KEY), /did not run through the journeys fixture/);
  }
});

test("static: forbidden and dynamic destructuring keys are refused", () => {
  for (const source of [
    "const { 'constructor': ctor } = () => {};",
    "const { [`constructor`]: ctor } = () => {};",
    "const { ['__proto__']: p } = {};",
    "const { [key]: p } = {};",
    "function f({ 'prototype': p }) {}",
    "const { nested: { ['constructor']: c } } = {};",
    "const x = { ['constructor']: 1 };",
    "let constructor; ({ constructor } = {});",
    "class X { [key]() {} }",
  ]) {
    assert.ok(
      analyzeStory("helper.mjs", source, { isStory: false }).problems.some((p) =>
        /reads (constructor|__proto__|prototype|a property by a computed name)/.test(p),
      ),
      source,
    );
  }
});

test("execution: forged or misplaced witness records are refused", () => {
  for (const mutate of [
    (r) => ({ ...r, seq: 4 }),
    (r) => ({ ...r, at: 20 }),
    (r) => ({ ...r, url: "" }),
  ]) {
    const run = passingRun();
    const index = KEY.findIndex((r) => r.testId === run[0].id && r.kind === "checkpoint");
    KEY[index] = mutate(KEY[index]);
    expectProblem(checkExecution(matrix, run, KEY), /forged or misplaced story evidence/);
  }
});

test("execution: a story that bypasses the journeys fixture, or whose fixture did not close clean, is refused", () => {
  const run = passingRun();
  const closed = KEY.findIndex((r) => r.testId === run[0].id && r.kind === "closed");
  KEY.splice(closed, 1);
  expectProblem(checkExecution(matrix, run, KEY), /did not run through the journeys fixture/);
  const miscounted = passingRun();
  const checkpoint = KEY.findIndex((r) => r.testId === miscounted[0].id && r.kind === "checkpoint");
  KEY.splice(checkpoint, 1);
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
    [(s) => `import { test as t } from "@playwright/test";\n${s}`, /imports @playwright\/test/],
    [(s) => `${s}\ntest.info().annotations.push({ type: "checkpoint" });\n`, /uses test.info/],
    [(s) => `${s}\nconst k = process.env.STORY_GATE_KEY;\n`, /reaches for process/],
    [
      (s) => s.replace(/async \(\{\s*journeys,?\s*\}\)/, "async ({ page })"),
      /does not open its pages through the journeys fixture/,
    ],
    [(s) => `${s}\ntest.describe("wrapper", () => {});\n`, /uses test.describe/],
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
    /\ntest\(\s*"([^"]+)"/,
    (whole, title) => `\ntest("${title}", async ({ journeys }) => {});${whole}`,
  );
  expectProblem(
    checkMatrix(matrix, { ...context, stories: { ...stories, [file]: twice } }),
    /declares ".*" twice/,
  );
});
