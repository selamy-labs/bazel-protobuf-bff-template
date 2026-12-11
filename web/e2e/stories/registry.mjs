// The story registry's gate (specs/story-matrix.json). It is fail-closed and works in both directions: every
// active browser witness the matrix names must exist as a story and run, passing, at both viewports; every story
// that exists or runs must be named by the matrix. Every other witness must name a required test or a CI step,
// and every blocked one must say who owns it and where it is tracked.
//
// checkMatrix is the static half, over the matrix and the story sources; checkExecution is the execution half,
// over what the story run actually did. Each returns a list of problems; an empty list is a pass.

import { analyzeStory, analyzeStoryTree } from "./story-source.mjs";

/** The two viewports every story runs at, by project name. */
export const VIEWPORT_SIZES = {
  "desktop-1440x900": { width: 1440, height: 900 },
  "mobile-375x812": { width: 375, height: 812 },
};
export const VIEWPORTS = Object.keys(VIEWPORT_SIZES);
const SPECS = ["001", "004", "005", "009", "012", "013"];
const LAYERS = ["browser", "transport", "image", "nfr"];

const key = (file, title) => `${file} :: ${title}`;

const declaredTitles = (source) =>
  analyzeStory("story.spec.mjs", source).stories.map((story) => story.title);

/** The active browser witnesses, by "file :: title". */
export function browserWitnesses(matrix) {
  const keys = new Set();
  for (const clause of matrix.clauses ?? []) {
    for (const witness of clause.witnesses ?? []) {
      if (witness.layer === "browser" && witness.status === "active") {
        keys.add(key(witness.file, witness.title));
      }
    }
  }
  return keys;
}

const nonEmpty = (value) => typeof value === "string" && value.trim() !== "";

function checkBlocked(where, witness) {
  return ["owner", "target", "reason"]
    .filter((field) => !nonEmpty(witness[field]))
    .map((field) => `${where}: a blocked witness needs ${field}`);
}

function checkBrowserWitness(where, witness, context) {
  const source = context.stories[witness.file];
  if (source === undefined) {
    return [`${where}: no story file ${witness.file}`];
  }
  if (!declaredTitles(source).includes(witness.title)) {
    return [`${where}: ${witness.file} declares no story "${witness.title}"`];
  }
  return [];
}

function checkActive(where, witness, context) {
  if (witness.layer === "browser") {
    return checkBrowserWitness(where, witness, context);
  }
  if (witness.bazel !== undefined) {
    return context.requiredTests.has(witness.bazel)
      ? []
      : [`${where}: ${witness.bazel} is not in tools/checks/required_tests.txt`];
  }
  if (witness.ci_command !== undefined) {
    return context.ciWorkflow.includes(witness.ci_command)
      ? []
      : [`${where}: CI does not run ${witness.ci_command}`];
  }
  return [`${where}: an active witness names a story, a required Bazel test or a CI command`];
}

const statusChecks = { blocked: checkBlocked, active: checkActive };

function checkWitness(where, witness, context) {
  const problems = LAYERS.includes(witness.layer)
    ? []
    : [`${where}: layer ${JSON.stringify(witness.layer)} is not one of ${LAYERS}`];
  const check = Object.hasOwn(statusChecks, witness.status) ? statusChecks[witness.status] : null;
  if (check === null) {
    return [
      ...problems,
      `${where}: status ${JSON.stringify(witness.status)} is neither active nor blocked`,
    ];
  }
  return [...problems, ...check(where, witness, context)];
}

function checkClause(clause, ids, context) {
  const where = clause.id ?? "a clause without id";
  const problems = [];
  if (ids.has(clause.id)) {
    problems.push(`${where}: duplicate id`);
  }
  ids.add(clause.id);
  if (!SPECS.includes(clause.spec)) {
    problems.push(`${where}: spec ${clause.spec} is not one of ${SPECS}`);
  }
  for (const field of ["clause", "summary"].filter((f) => !nonEmpty(clause[f]))) {
    problems.push(`${where}: needs ${field}`);
  }
  const witnesses = clause.witnesses ?? [];
  if (witnesses.length === 0) {
    problems.push(`${where}: no witnesses`);
  }
  witnesses.forEach((witness, index) =>
    problems.push(...checkWitness(`${where} witness ${index}`, witness, context)),
  );
  return problems;
}

function checkStory(file, source, named, read) {
  const analysis = analyzeStory(file, source);
  const problems = analyzeStoryTree(file, read);
  const titles = new Set();
  for (const { title, fixtures } of analysis.stories) {
    if (titles.has(title)) problems.push(`${file}: declares "${title}" twice`);
    titles.add(title);
    if (!fixtures.includes("journeys"))
      problems.push(`${file}: "${title}" does not open its pages through the journeys fixture`);
    if (!named.has(key(file, title)))
      problems.push(`orphaned story: ${key(file, title)} is not in the matrix`);
  }
  return problems;
}

/**
 * The static half. context: { stories: { "<file>": source }, requiredTests: Set of labels, ciWorkflow: text }.
 */
export function checkMatrix(matrix, context) {
  const clauses = matrix.clauses ?? [];
  const problems = [];
  if (JSON.stringify(matrix.viewports) !== JSON.stringify(VIEWPORTS)) {
    problems.push(`viewports must be exactly ${VIEWPORTS.join(", ")}`);
  }
  const ids = new Set();
  for (const clause of clauses) {
    problems.push(...checkClause(clause, ids, context));
  }
  for (const spec of SPECS.filter((s) => !clauses.some((clause) => clause.spec === s))) {
    problems.push(`spec ${spec} has no clause`);
  }
  const named = browserWitnesses(matrix);
  for (const [file, source] of Object.entries(context.stories)) {
    problems.push(...checkStory(file, source, named, (name) => context.stories[name]));
  }
  return problems;
}

/** Where a record of what ran says a story lives: its file, the describe blocks around it, and its title. */
function storyId(file, suitePath, title) {
  return key(file, [...(suitePath ?? []), title].join(" › "));
}

// One execution of one story at one viewport. Two records with the same identity are a duplicate.
const executionId = (test) => `${storyId(test.file, test.suitePath, test.title)} [${test.project}]`;

function annotationsOf(test, result) {
  // Runtime annotations reach the reporter on the result and, in some Playwright versions, on the test too.
  const seen = new Set();
  return [...(test.annotations ?? []), ...(result?.annotations ?? [])].filter((a) => {
    const id = `${a.type}\u0000${a.description ?? ""}`;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

function resultProblems(where, results) {
  const last = results.at(-1);
  const problems = [];
  if (last === undefined) {
    problems.push(`${where}: no result`);
  } else if (last.status !== "passed") {
    problems.push(`${where}: ${last.status}`);
  }
  if (results.length > 1) {
    problems.push(`${where}: retried; the suite allows no retries`);
  }
  return problems;
}

function evidenceProblems(where, test, result, ledger) {
  const problems = [];
  if (annotationsOf(test, result).some((a) => ["checkpoint", "story-evidence"].includes(a.type))) {
    problems.push(`${where}: forged or misplaced story evidence`);
  }
  const records = ledger.filter((r) => r.testId === test.id && r.retry === (result.retry ?? 0));
  const checkpoints = records.filter((r) => r.kind === "checkpoint");
  const closed = records.filter((r) => r.kind === "closed");
  const steps = result.steps ?? [];
  for (const [index, record] of checkpoints.entries()) {
    const step = steps.find(
      (s) =>
        s.title === `story checkpoint ${index + 1}: ${record.label}` &&
        s.start <= record.at &&
        record.at <= s.end &&
        s.browser &&
        !s.error,
    );
    if (record.seq !== index + 1 || !step || !record.url)
      problems.push(`${where}: forged or misplaced story evidence`);
  }
  if (!checkpoints.length) problems.push(`${where}: empty: no checkpointScreen ran`);
  if (
    closed.length !== 1 ||
    !steps.some(
      (s) =>
        s.title === "story teardown" &&
        s.start <= closed[0]?.at &&
        closed[0]?.at <= s.end &&
        !s.error,
    )
  ) {
    problems.push(
      `${where}: did not run through the journeys fixture, or its teardown did not finish clean`,
    );
  } else if (closed[0].checkpoints !== checkpoints.length || closed[0].journeys < 1) {
    problems.push(
      `${where}: the journeys fixture counted ${closed[0].checkpoints} checkpoints, the evidence ${checkpoints.length}`,
    );
  }
  return problems;
}

// What is wrong with one execution record of one registered story at one viewport.
function executionProblems(where, test, ledger) {
  const results = test.results ?? [];
  const problems = [];
  if (test.expectedStatus !== "passed") {
    problems.push(`${where}: expected status ${test.expectedStatus}`);
  }
  const annotations = [test, ...results].flatMap((t) => t.annotations ?? []);
  for (const type of ["skip", "fixme", "fail", "slow"].filter((t) =>
    annotations.some((a) => a.type === t),
  )) {
    problems.push(`${where}: annotated ${type}`);
  }
  problems.push(...resultProblems(where, results));
  const last = results.at(-1);
  if (last !== undefined) {
    problems.push(...evidenceProblems(where, test, last, ledger));
  }
  return problems;
}

/**
 * The execution half. tests: what ran, one entry per test and project:
 * { id, file, suitePath: [describe titles], title, project, expectedStatus, annotations: [{type, description}],
 *   results: [{retry, status, duration, annotations}] }.
 * ledger: records received by the runner's witness during this run.
 * Every record is checked on its own: two records of one story at one viewport are a duplicate, and neither
 * hides the other.
 */
export function checkExecution(matrix, tests, ledger) {
  const problems = [];
  if (!Array.isArray(ledger)) return ["the run has no witness ledger"];
  if (ledger.some((r) => r.kind === "malformed")) problems.push("malformed witness record");
  const named = browserWitnesses(matrix);
  const ran = new Map(); // execution id -> [records]
  for (const test of tests) {
    const id = storyId(test.file, test.suitePath, test.title);
    if (!VIEWPORTS.includes(test.project)) {
      problems.push(`${id}: ran in project ${test.project}, which is not a registry viewport`);
    }
    if (!named.has(id)) {
      problems.push(`orphaned execution: ${id} [${test.project}] is not in the matrix`);
    }
    const records = ran.get(executionId(test)) ?? [];
    records.push(test);
    ran.set(executionId(test), records);
  }
  for (const [where, records] of ran) {
    if (records.length > 1) {
      problems.push(
        `${where}: duplicate execution: ${records.length} records of one story at one viewport`,
      );
    }
    records.forEach((record, index) =>
      problems.push(
        ...executionProblems(records.length > 1 ? `${where} #${index + 1}` : where, record, ledger),
      ),
    );
  }
  for (const id of named) {
    for (const viewport of VIEWPORTS) {
      const where = `${id} [${viewport}]`;
      if (!ran.has(where)) {
        problems.push(`${where}: unexecuted`);
      }
    }
  }
  return problems;
}

/** Media a passing run must not leave behind (no traces, screenshots or videos to upload). */
export const MEDIA = /\.(png|jpe?g|webm|mp4|gif|zip)$/i;
