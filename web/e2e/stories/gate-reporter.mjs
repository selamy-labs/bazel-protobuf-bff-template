// The registry gate at execution level: a Playwright reporter that, when the story run ends, checks what ran
// against specs/story-matrix.json (registry.mjs checkExecution) and that a passing run left no media to upload.
// Any problem fails the run, whatever the tests themselves said. Each execution carries its full identity (file,
// the describe blocks around it, title, project) and the harness's signed evidence, which the gate verifies with
// the run's key. STORY_GATE_REPORT, when set, names a file the gate writes its verdict to, as JSON.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { startWitness } from "./witness.mjs";
import { analyzeStoryTree } from "./story-source.mjs";
import { checkExecution, MEDIA } from "./registry.mjs";

/** The describe blocks around a test, outermost first. */
function suitePath(test) {
  const titles = [];
  for (
    let suite = test.parent;
    suite !== undefined && suite.type === "describe";
    suite = suite.parent
  ) {
    titles.unshift(suite.title);
  }
  return titles;
}

function files(dir) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? files(full) : [full];
  });
}

function flatten(steps) {
  return steps.flatMap((step) => [
    {
      title: step.title,
      start: step.startTime.getTime(),
      end: step.startTime.getTime() + step.duration,
      error: !!step.error,
      browser: hasBrowser(step),
    },
    ...flatten(step.steps),
  ]);
}
function hasBrowser(step) {
  return step.category === "pw:api" || step.steps.some(hasBrowser);
}

export default class StoryGate {
  constructor() {
    this.witness = startWitness();
  }
  onBegin(config, suite) {
    this.config = config;
    this.suite = suite;
  }

  printsToStdio() {
    return false;
  }

  onEnd(result) {
    const matrixPath = process.env.STORY_MATRIX;
    if (!matrixPath) {
      console.error("story gate: STORY_MATRIX is not set; run this through bazel test");
      return { status: "failed" };
    }
    const matrix = JSON.parse(readFileSync(matrixPath, "utf8"));
    const tests = this.suite.allTests().map((test) => ({
      id: test.id,
      file: path.relative(test.parent.project().testDir, test.location.file),
      suitePath: suitePath(test),
      title: test.title,
      project: test.parent.project().name,
      expectedStatus: test.expectedStatus,
      annotations: test.annotations,
      results: test.results.map((r) => ({
        retry: r.retry,
        status: r.status,
        duration: r.duration,
        annotations: r.annotations,
        steps: flatten(r.steps),
      })),
    }));
    const problems = checkExecution(matrix, tests, this.witness.records());
    const checked = new Set();
    for (const test of this.suite.allTests()) {
      const dir = test.parent.project().testDir;
      const file = path.relative(dir, test.location.file);
      if (checked.has(file)) continue;
      checked.add(file);
      problems.push(
        ...analyzeStoryTree(file, (name) => {
          try {
            return readFileSync(path.join(dir, name), "utf8");
          } catch {
            return undefined;
          }
        }),
      );
    }
    this.witness.close();
    if (result.status === "passed") {
      const outputDirs = new Set(this.config.projects.map((project) => project.outputDir));
      for (const dir of outputDirs) {
        for (const file of files(dir).filter((f) => MEDIA.test(f))) {
          problems.push(`a passing run left media: ${file}`);
        }
      }
    }
    if (process.env.STORY_GATE_REPORT) {
      writeFileSync(process.env.STORY_GATE_REPORT, JSON.stringify({ problems, tests }, null, 2));
    }
    if (problems.length > 0) {
      console.error(`story gate: ${problems.length} problem(s)\n  ${problems.join("\n  ")}`);
      return { status: "failed" };
    }
    console.log(
      `story gate: ${tests.length} executions match the registry at ${matrix.viewports.join(", ")}`,
    );
    return undefined;
  }
}
