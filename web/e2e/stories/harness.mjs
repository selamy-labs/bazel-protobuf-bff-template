// The shared harness for the interactive story suite (playwright.stories.config.mjs). A story drives the real page
// against a real server: the production bundle and server with the local issuer, or the development bundle and
// server with its in-process stores. Nothing here intercepts a request, routes a response or sets a credential:
// the page signs in, or types its identity, as a person would.
//
// Every page a story opens is observed from before its first navigation: console errors, uncaught page errors,
// every request's origin, failed requests and error responses. A story declares each failure it provokes, and
// checkpointScreen, called at every material state, fails on anything else. Each checkpoint runs as a step of the
// harness's own, drives the browser inside it, and is reported to the witness the gate reporter keeps in the runner
// process (witness.mjs); so is the journeys fixture's clean close, inside a teardown step of its own. The registry
// gate accepts a checkpoint only when the witness's record and the reporter's own view of that step agree. No key
// or signer exists in a worker, and story sources can reach none of this (story-source.mjs).
//
// When a story ends, its observation window closes before the final verdict: the fixture waits until no request
// is in flight and the pages have been quiet for QUIET_MS, closes every context, and only then checks everything
// the pages reported, so an error that arrives after the last checkpoint still fails the story.
import http from "node:http";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import { startStack } from "../stack.mjs";
import path from "node:path";

import { test as base, expect } from "@playwright/test";

import { continueAs, leaveForIssuer } from "../same-origin-journey.mjs";

/** The witness's socket (witness.mjs WITNESS_SOCKET); the gate reporter sets it before any worker starts. */
const WITNESS_SOCKET = "STORY_WITNESS_SOCKET";

/** The title of the harness's step for a checkpoint, as the gate reads it back from the reporter. */
const checkpointStep = (seq, where) => `story checkpoint ${seq}: ${where}`;
/** The title of the journeys fixture's teardown step. */
const TEARDOWN_STEP = "story teardown";

/** Reports one record to the witness and waits until the runner has it. */
function witness(record) {
  const socketPath = process.env[WITNESS_SOCKET];
  if (!socketPath) {
    throw new Error(
      `${WITNESS_SOCKET} is not set; run the stories through a config with the gate reporter`,
    );
  }
  const body = JSON.stringify(record);
  return new Promise((resolve, reject) => {
    const request = http.request(
      { socketPath, method: "POST", path: "/", headers: { "content-type": "application/json" } },
      (response) => {
        response.resume();
        response.on("end", () =>
          response.statusCode === 204
            ? resolve()
            : reject(new Error(`the witness refused a record: ${response.statusCode}`)),
        );
      },
    );
    request.on("error", reject);
    request.end(body);
  });
}

/** The smallest touch target a phone-sized viewport accepts, in CSS pixels (WCAG 2.5.5). */
const MIN_TAP_TARGET = 44;

/**
 * Wording a production screen must never show (Row 115): a page that names itself a demonstration, a mock, a
 * development or test build, or carries filler. The development bundle's declared test-identity control is the
 * one exception, and only where a journey declares it (devIdentityControl); the production journeys assert it is
 * absent.
 */
const NON_PRODUCTION_WORDING = [
  /\bdemo(nstration)?\b/i,
  /\btest identity\b/i,
  /\bdevelopment only\b/i,
  /\bnever deployed\b/i,
  /\bnot for production\b/i,
  /\bnon-?production\b/i,
  /\b(fake|mock|stub|dummy)\b/i,
  /\b(placeholder|lorem|ipsum)\b/i,
  /\b(staging|sandbox)\b/i,
  /\bTODO\b/,
];

const DEV_IDENTITY_CONTROL = '[data-testid="test-identity"]';
const INTERACTIVE =
  'a[href], button, input:not([type="hidden"]), select, textarea, [role="button"]';

/** How long the pages must stay quiet, after the story's body ends, before the fixture closes them. */
const QUIET_MS = 750;
/** How long the fixture waits for in-flight requests to finish before it calls the story stuck. */
const DRAIN_TIMEOUT_MS = 10000;

const observed = new WeakMap(); // page -> its observation

function observe(page, { allowedOrigins, devIdentityControl = false }, story) {
  if (page.url() !== "about:blank") {
    throw new Error(
      `a story page must be observed before its first navigation, not at ${page.url()}`,
    );
  }
  const journey = {
    allowedOrigins: new Set(allowedOrigins),
    devIdentityControl,
    origins: new Set(),
    consoleErrors: [], // { text, url }
    pageErrors: [],
    failedRequests: [],
    errorResponses: [], // { method, url, status }
    expected: [], // { method, status, seen }
    checkpoints: 0,
    story, // the test's own record: its checkpoints, across every journey
    inFlight: new Set(),
    lastActivity: Date.now(),
  };
  const active = () => {
    journey.lastActivity = Date.now();
  };
  page.on("request", (request) => {
    journey.inFlight.add(request);
    active();
  });
  for (const event of ["requestfinished", "requestfailed"]) {
    page.on(event, (request) => {
      journey.inFlight.delete(request);
      active();
    });
  }
  page.on("console", (message) => {
    active();
    if (message.type() === "error") {
      journey.consoleErrors.push({ text: message.text(), url: message.location().url });
    }
  });
  page.on("pageerror", (error) => {
    active();
    journey.pageErrors.push(String(error));
  });
  page.on("request", (request) => journey.origins.add(new URL(request.url()).origin));
  page.on("requestfailed", (request) =>
    journey.failedRequests.push(
      `${request.method()} ${request.url()}: ${request.failure()?.errorText}`,
    ),
  );
  page.on("response", (response) => {
    if (response.status() >= 400) {
      journey.errorResponses.push({
        method: new URL(response.url()).pathname.split("/").at(-1),
        url: response.url(),
        status: response.status(),
      });
    }
  });
  observed.set(page, journey);
  return journey;
}

function journeyOf(page) {
  const journey = observed.get(page);
  if (journey === undefined) {
    throw new Error("this page is not a story page: open it through the journeys fixture");
  }
  return journey;
}

/**
 * Declares a failure the story provokes: an error response to the named RPC method with the status. A declared
 * failure that never happens fails the story when it ends, so a negative path cannot pass by not running.
 */
export function expectFailure(page, method, status) {
  journeyOf(page).expected.push({ method, status, seen: 0 });
}

/** What the journey has seen that nobody declared. */
function unexpected(journey) {
  const problems = [...journey.pageErrors.map((e) => `page error: ${e}`)];
  const declaredUrls = new Set();
  for (const response of journey.errorResponses) {
    const match = journey.expected.find(
      (e) => e.method === response.method && e.status === response.status,
    );
    if (match === undefined) {
      problems.push(`undeclared ${response.status} from ${response.url}`);
    } else {
      match.seen += 1;
      declaredUrls.add(response.url);
    }
  }
  // The browser reports each error response on the console; only a declared one is allowed.
  for (const message of journey.consoleErrors) {
    const declared =
      message.text.startsWith("Failed to load resource") && declaredUrls.has(message.url);
    if (!declared) {
      problems.push(`console error: ${message.text} (${message.url})`);
    }
  }
  problems.push(...journey.failedRequests.map((r) => `request failed: ${r}`));
  for (const origin of journey.origins) {
    if (!journey.allowedOrigins.has(origin)) {
      problems.push(`request to an origin outside the journey: ${origin}`);
    }
  }
  return problems;
}

async function screenFacts(page, devIdentityControl) {
  return page.evaluate(
    ({ interactive, excluded, devIdentityControl }) => {
      const root = document.documentElement;
      const clone = document.body.cloneNode(true);
      const excludedText = [];
      if (devIdentityControl) {
        for (const element of clone.querySelectorAll(excluded)) {
          excludedText.push(element.textContent);
          element.remove();
        }
      }
      const targets = [];
      for (const element of document.querySelectorAll(interactive)) {
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        if (rect.width === 0 || rect.height === 0 || style.visibility === "hidden") {
          continue;
        }
        targets.push({
          name:
            element.getAttribute("name") ??
            element.textContent.trim() ??
            element.tagName.toLowerCase(),
          width: rect.width,
          height: rect.height,
        });
      }
      return {
        scrollWidth: root.scrollWidth,
        clientWidth: root.clientWidth,
        text: `${document.title}\n${clone.textContent}`,
        excludedText,
        targets,
      };
    },
    { interactive: INTERACTIVE, excluded: DEV_IDENTITY_CONTROL, devIdentityControl },
  );
}

/**
 * Checks the screen at a material state or after a navigation, and records the checkpoint for the registry gate:
 * the page and every request so far stay within the journey's origins; nothing undeclared went wrong; on the
 * page's own surface, nothing overflows the viewport's width, no production wording rule is broken, and at a
 * phone-sized viewport every control is at least MIN_TAP_TARGET square. The identity provider's page is another
 * party's surface (surface: "identity-provider"): its origin and errors are checked, its layout is not ours.
 */
export async function checkpointScreen(page, allowedOrigins, label, { surface = "app" } = {}) {
  const journey = journeyOf(page);
  const info = test.info();
  const where = `${label} @ ${info.project.name}`;
  const seq = journey.story.checkpoints + 1;
  await test.step(checkpointStep(seq, where), () =>
    checkScreen(page, journey, info, allowedOrigins, { seq, where, surface }),
  );
  await keepFrame(page, info, seq, label);
}

async function checkScreen(page, journey, info, allowedOrigins, { seq, where, surface }) {
  // Read from the browser itself, inside the step: the witness's record names the page the browser is on.
  const url = await page.evaluate(() => window.location.href);
  expect(new URL(url).origin, `${where}: the browser's own origin`).toBe(
    new URL(page.url()).origin,
  );
  for (const origin of allowedOrigins) {
    expect(
      journey.allowedOrigins.has(origin),
      `${where}: ${origin} is not one of the journey's origins`,
    ).toBe(true);
  }
  expect(allowedOrigins, `${where}: page origin`).toContain(new URL(page.url()).origin);
  expect(unexpected(journey), `${where}: unexpected errors or origins`).toEqual([]);
  if (surface === "app") {
    const facts = await screenFacts(page, journey.devIdentityControl);
    expect(facts.scrollWidth, `${where}: horizontal overflow`).toBeLessThanOrEqual(
      facts.clientWidth,
    );
    const wording = NON_PRODUCTION_WORDING.filter((pattern) => pattern.test(facts.text));
    expect(wording.map(String), `${where}: non-production wording`).toEqual([]);
    if (journey.devIdentityControl) {
      expect(facts.excludedText, `${where}: the one declared development control`).toHaveLength(1);
    } else {
      expect(await page.locator(DEV_IDENTITY_CONTROL).count(), `${where}: test identity`).toBe(0);
    }
    if (info.project.use.isMobile) {
      const small = facts.targets.filter(
        (t) => t.width < MIN_TAP_TARGET || t.height < MIN_TAP_TARGET,
      );
      expect(small, `${where}: tap targets under ${MIN_TAP_TARGET}px`).toEqual([]);
    }
  } else if (surface !== "identity-provider") {
    throw new Error(`unknown surface ${surface}`);
  }
  journey.checkpoints += 1;
  journey.story.checkpoints = seq;
  await witness({
    kind: "checkpoint",
    testId: info.testId,
    retry: info.retry,
    seq,
    label: where,
    url,
  });
}

const slug = (text) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 80);

/**
 * STORY_FRAMES_DIR, set only by hand for a local review (never in CI), keeps a full-page frame of every checkpoint
 * under <dir>/<story file>/<story title>/<viewport>/<nn>-<label>.png. Unset, nothing is captured.
 */
async function keepFrame(page, info, seq, label) {
  const frames = process.env.STORY_FRAMES_DIR;
  if (!frames) {
    return;
  }
  const story = path.basename(info.file, ".spec.mjs");
  const file = `${String(seq).padStart(2, "0")}-${slug(label)}.png`;
  await page.screenshot({
    path: path.join(frames, story, slug(info.title), info.project.name, file),
    fullPage: true,
  });
}

function contextOptions(project) {
  const { viewport, isMobile, hasTouch, deviceScaleFactor } = project.use;
  return { viewport, isMobile, hasTouch, deviceScaleFactor };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Waits until the page has nothing in flight and has been quiet for QUIET_MS since the later of its last activity
 * and the call, so a late response, console error or page error lands inside the observation window.
 */
async function drain(page, journey) {
  const since = Date.now();
  const deadline = since + DRAIN_TIMEOUT_MS;
  while (Date.now() < deadline && !page.isClosed()) {
    const quietFor = Date.now() - Math.max(journey.lastActivity, since);
    if (journey.inFlight.size === 0 && quietFor >= QUIET_MS) {
      return [];
    }
    await sleep(50);
  }
  if (page.isClosed()) {
    return [];
  }
  return [...journey.inFlight].map((r) => `still in flight at the end: ${r.method()} ${r.url()}`);
}

/**
 * The story test. journeys.open(options) returns a new page in its own browser context (its own cookies and
 * storage, at the project's viewport), observed before its first navigation. When the test ends, every page is
 * drained and every context closed; then every journey must have reached a checkpoint, seen every failure it
 * declared, and nothing it did not. Only then does the fixture report to the witness that the story closed clean.
 */
export const test = base.extend({
  journeys: async ({ browser }, use, testInfo) => {
    const opened = [];
    const story = { checkpoints: 0 };
    await use(
      Object.freeze({
        open: async (options) => {
          const context = await browser.newContext(contextOptions(testInfo.project));
          const page = await context.newPage();
          const journey = observe(page, options, story);
          opened.push({ context, page, journey });
          return page;
        },
      }),
    );
    await test.step(TEARDOWN_STEP, () => closeJourneys(opened, story, testInfo));
  },
});

async function closeJourneys(opened, story, testInfo) {
  const stuck = [];
  try {
    for (const { page, journey } of opened) {
      stuck.push(...(await drain(page, journey)));
    }
  } finally {
    for (const { context } of opened) {
      await context.close();
    }
  }
  // The window is closed: nothing below can be raced by a page.
  expect(stuck, "requests that never finished").toEqual([]);
  for (const { journey } of opened) {
    expect(unexpected(journey), "unexpected errors or origins at the end").toEqual([]);
    expect(journey.checkpoints, "a journey with no checkpoint").toBeGreaterThan(0);
    const unseen = journey.expected.filter((e) => e.seen === 0);
    expect(unseen, "declared failures that never happened").toEqual([]);
  }
  expect(opened.length, "a story with no journey").toBeGreaterThan(0);
  await witness({
    kind: "closed",
    testId: testInfo.testId,
    retry: testInfo.retry,
    journeys: opened.length,
    checkpoints: story.checkpoints,
  });
}

export { expect };

/** The page's controls, as a person finds them. */
export async function createNote(page, title, body = "") {
  await page.getByLabel("Title").fill(title);
  await page.getByLabel("Body").fill(body);
  await page.getByRole("button", { name: "Create note" }).click();
}

export async function openNote(page, name) {
  await page.getByLabel("Name").fill(name);
  await page.getByRole("button", { name: "Open note" }).click();
}

/** Through the identity provider's page and back, checking each screen on the way. */
export async function signIn(page, stack, origins, subject) {
  await leaveForIssuer(page, stack);
  await checkpointScreen(page, origins, `identity provider for ${subject}`, {
    surface: "identity-provider",
  });
  await continueAs(page, stack, subject);
  await checkpointScreen(page, origins, `signed in as ${subject}`);
}

export async function startPersistentStack() {
  const dir = await mkdtemp(path.join(process.env.TEST_TMPDIR ?? os.tmpdir(), "store-"));
  return startStack("/", { store: ["--store=local", `--data-dir=${dir}`] });
}
