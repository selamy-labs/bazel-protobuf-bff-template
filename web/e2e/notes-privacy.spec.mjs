// Story #65 / Task #66 acceptance witness: owner reopen, second-identity privacy refusal,
// owner gRPC wire assertions, Playwright + CLI proof, and video/GIF/Bright Ratio artifacts.
import { randomBytes } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import http2 from "node:http2";
import { tmpdir } from "node:os";
import path from "node:path";

import { chromium, expect, test } from "@playwright/test";

import { serve } from "../serve/serve.mjs";
import { computeFrameMetrics, decodePngRgb, encodeAnimatedGif } from "./grpc-media.mjs";
import {
  allocateLoopbackAddr,
  extractWebmFrames,
  runNotesCli,
  startGrpcBffDev,
  startReadyProcess,
} from "./grpc-save-reopen.mjs";
import { browserLaunchOptions } from "./stack.mjs";

const OWNER_SUBJECT = "ana";
const FOREIGN_SUBJECT = "bob";
const SEEDED_OWNER_NOTE = {
  owner: OWNER_SUBJECT,
  id: "seed-privacy-1",
  title: "Ana seeded secret",
  body: "Confidential seeded note alpha-731 for ana only.",
};
const SEEDED_FOREIGN_NOTE = {
  owner: FOREIGN_SUBJECT,
  id: "bob-seed-1",
  title: "Bob own workspace note",
  body: "Benign workspace note owned by bob.",
};
const LIVE_BROWSER_NOTE = {
  title: "Ana live confidential title",
  body: "Secret live body bravo-942 for ana.",
};
const LIVE_CLI_NOTE = {
  title: "Ana CLI confidential note",
  body: "Confidential CLI body charlie-518 for ana.",
};
const SECRET_STRINGS = [
  SEEDED_OWNER_NOTE.title,
  SEEDED_OWNER_NOTE.body,
  LIVE_BROWSER_NOTE.title,
  LIVE_BROWSER_NOTE.body,
  LIVE_CLI_NOTE.title,
  LIVE_CLI_NOTE.body,
];

function requiredEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`missing required environment variable ${name}`);
  return value;
}

function assertNoSecretExposure(label, text) {
  for (const secret of SECRET_STRINGS) {
    if (text.includes(secret)) {
      throw new Error(`privacy leak in ${label}: found secret fragment ${JSON.stringify(secret)}`);
    }
  }
}

async function openNoteInBrowser(page, subject, noteName) {
  await page.getByLabel("Test identity").fill(subject);
  await page.getByLabel("Name").fill(noteName);
  const responsePromise = page.waitForResponse((res) => res.url().endsWith("/GetNote"));
  await page.getByRole("button", { name: "Open note" }).click();
  const response = await responsePromise;
  return response.status();
}

async function createNoteInBrowser(page, subject, title, body) {
  await page.getByLabel("Test identity").fill(subject);
  await page.getByLabel("Title").fill(title);
  await page.getByLabel("Body").fill(body);
  const responsePromise = page.waitForResponse((res) => res.url().endsWith("/CreateNote"));
  await page.getByRole("button", { name: "Create note" }).click();
  const response = await responsePromise;
  expect(response.status()).toBe(200);
  await expect(page.getByTestId("note-body")).toHaveText(body);
  const noteName = (await page.getByTestId("note-name").textContent())?.trim() ?? "";
  expect(noteName).toMatch(/^notes\/[a-z0-9-]+$/);
  return noteName;
}

async function probeListNotesBff(bffUrl, subject) {
  const response = await fetch(`${bffUrl}/template.notes.v1.NoteService/ListNotes`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer test-identity.${subject}`,
    },
    body: "{}",
  });
  const bodyText = await response.text();
  assertNoSecretExposure("bff ListNotes response", bodyText);
  return { status: response.status, bodyText };
}

async function probeListNotesOwnerGrpc(ownerUrl, subject) {
  const client = http2.connect(ownerUrl);
  try {
    return await new Promise((resolve, reject) => {
      client.once("error", reject);
      const req = client.request({
        ":method": "POST",
        ":path": "/template.notes.v1.NoteService/ListNotes",
        "content-type": "application/grpc",
        "x-notes-owner": subject,
      });
      let respHeaders = {};
      let trailerHeaders = {};
      const chunks = [];
      req.on("response", (headers) => {
        respHeaders = headers;
      });
      req.on("trailers", (headers) => {
        trailerHeaders = headers;
      });
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("error", reject);
      req.on("end", () => {
        const bodyText = Buffer.concat(chunks).toString("utf8");
        assertNoSecretExposure("owner gRPC ListNotes response", bodyText);
        resolve({
          httpStatus: respHeaders[":status"],
          grpcStatus: trailerHeaders["grpc-status"] ?? respHeaders["grpc-status"] ?? "",
          contentType: respHeaders["content-type"] ?? "",
        });
      });
      req.end();
    });
  } finally {
    client.close();
  }
}

function cliGetNote(cliBin, bffUrl, subject, noteName) {
  return runNotesCli(
    cliBin,
    ["get", `--endpoint=${bffUrl}`, `--subject=${subject}`, `--name=${noteName}`, "--output=json"],
    bffUrl,
  );
}

async function verifyOwnerRoundTrips(page, cliBin, bffUrl, workDir) {
  const seededName = `notes/${SEEDED_OWNER_NOTE.id}`;
  expect(await openNoteInBrowser(page, OWNER_SUBJECT, seededName)).toBe(200);
  await expect(page.getByTestId("note-body")).toHaveText(SEEDED_OWNER_NOTE.body);
  await page.waitForTimeout(450);
  await page.screenshot({ path: path.join(workDir, "01-ana-seeded-browser.png") });

  const seededCli = cliGetNote(cliBin, bffUrl, OWNER_SUBJECT, seededName);
  expect(seededCli.status).toBe(0);
  expect(JSON.parse(seededCli.stdout).body).toBe(SEEDED_OWNER_NOTE.body);

  const liveBrowserName = await createNoteInBrowser(
    page,
    OWNER_SUBJECT,
    LIVE_BROWSER_NOTE.title,
    LIVE_BROWSER_NOTE.body,
  );
  await page.waitForTimeout(450);
  await page.screenshot({ path: path.join(workDir, "02-ana-live-browser-created.png") });

  const liveCliGet = cliGetNote(cliBin, bffUrl, OWNER_SUBJECT, liveBrowserName);
  expect(liveCliGet.status).toBe(0);
  expect(JSON.parse(liveCliGet.stdout).body).toBe(LIVE_BROWSER_NOTE.body);

  const cliCreated = runNotesCli(
    cliBin,
    [
      "create",
      `--endpoint=${bffUrl}`,
      `--subject=${OWNER_SUBJECT}`,
      `--title=${LIVE_CLI_NOTE.title}`,
      `--body=${LIVE_CLI_NOTE.body}`,
      "--output=json",
    ],
    bffUrl,
  );
  expect(cliCreated.status).toBe(0);
  const liveCliName = JSON.parse(cliCreated.stdout).name;
  expect(await openNoteInBrowser(page, OWNER_SUBJECT, liveCliName)).toBe(200);
  await expect(page.getByTestId("note-body")).toHaveText(LIVE_CLI_NOTE.body);
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(workDir, "03-ana-cli-reopened-browser.png") });

  return { seededName, liveBrowserName, liveCliName };
}

async function verifyForeignRefusals(page, cliBin, bffUrl, ownerUrl, ownerNoteNames, workDir) {
  await page.goto(page.url());
  await expect(page.getByLabel("Test identity")).toBeVisible();
  await expect(page.getByRole("button", { name: /list/i })).toHaveCount(0);

  const bffListProbe = await probeListNotesBff(bffUrl, FOREIGN_SUBJECT);
  expect(bffListProbe.status).toBeGreaterThanOrEqual(400);
  const ownerListProbe = await probeListNotesOwnerGrpc(ownerUrl, FOREIGN_SUBJECT);
  expect(ownerListProbe.httpStatus).toBe(200);
  expect(ownerListProbe.grpcStatus).toBe("12");
  expect(ownerListProbe.contentType).toContain("application/grpc");

  const bobOwnStatus = await openNoteInBrowser(
    page,
    FOREIGN_SUBJECT,
    `notes/${SEEDED_FOREIGN_NOTE.id}`,
  );
  expect(bobOwnStatus).toBe(200);
  await expect(page.getByTestId("note-body")).toHaveText(SEEDED_FOREIGN_NOTE.body);
  await page.waitForTimeout(350);

  const absentCli = cliGetNote(cliBin, bffUrl, FOREIGN_SUBJECT, "notes/absent-control-404");
  expect(absentCli.status).toBe(1);
  expect(absentCli.stdout.trim()).toBe("");
  const absentCliErr = JSON.parse(absentCli.stderr);
  expect(absentCliErr.error.code).toBe("not_found");

  const browserRefusals = [];
  const cliRefusals = [];
  const probes = [...ownerNoteNames, "notes/absent-control-404"];
  for (let index = 0; index < probes.length; index += 1) {
    const noteName = probes[index];
    const httpStatus = await openNoteInBrowser(page, FOREIGN_SUBJECT, noteName);
    expect(httpStatus).toBe(404);
    await expect(page.getByTestId("note")).toHaveCount(0);
    await expect(page.getByTestId("failure")).toHaveText("Not found.");
    await expect(page.getByRole("alert")).toHaveText("Not found.");
    assertNoSecretExposure(`browser DOM for ${noteName}`, await page.content());
    await page.waitForTimeout(350);
    if (index < 2) {
      await page.screenshot({
        path: path.join(workDir, `0${index + 4}-bob-refused-${index + 1}.png`),
      });
    }
    browserRefusals.push({ subject: FOREIGN_SUBJECT, noteName, httpStatus, alert: "Not found." });

    const cliResult = cliGetNote(cliBin, bffUrl, FOREIGN_SUBJECT, noteName);
    expect(cliResult.status).toBe(1);
    expect(cliResult.stdout.trim()).toBe("");
    assertNoSecretExposure(`CLI stderr for ${noteName}`, cliResult.stderr);
    const parsedErr = JSON.parse(cliResult.stderr);
    expect(parsedErr).toEqual(absentCliErr);
    cliRefusals.push({ subject: FOREIGN_SUBJECT, noteName, status: 1, error: parsedErr.error });
  }

  return {
    listRefusals: { bffStatus: bffListProbe.status, ownerGrpcStatus: ownerListProbe.grpcStatus },
    browserRefusals,
    cliRefusals,
  };
}

async function buildPrivacyMediaArtifacts(webmPath, framesDir, gifPath) {
  const extracted = await extractWebmFrames(webmPath, framesDir, 8);
  const decoded = extracted.buffers.map((buf) => decodePngRgb(buf));
  const metrics = computeFrameMetrics(decoded);
  expect(metrics.frames).toBeGreaterThanOrEqual(20);
  expect(metrics.brightRatioValue).toBeGreaterThanOrEqual(0.005);
  await writeFile(gifPath, encodeAnimatedGif(decoded, 480, 10));
  expect((await stat(webmPath)).size).toBeGreaterThan(0);
  expect((await stat(gifPath)).size).toBeGreaterThan(0);
  return {
    frameCount: metrics.frames,
    brightRatio: metrics.brightRatioValue,
    brightRatioFixed: metrics.brightRatio,
  };
}

async function exportArtifacts(sourceDir, fileNames, targetDirs) {
  for (const targetDir of targetDirs) {
    if (!targetDir) continue;
    await mkdir(targetDir, { recursive: true });
    for (const fileName of fileNames) {
      await copyFile(path.join(sourceDir, fileName), path.join(targetDir, fileName));
    }
  }
}

function assertWireLedger(rawLedgerText, ownerNoteNames) {
  assertNoSecretExposure("wire-ledger.jsonl", rawLedgerText);
  const events = rawLedgerText
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  expect(events.length).toBeGreaterThanOrEqual(10);

  const rpcEvents = events.filter(
    (ev) =>
      ev.procedure === "/template.notes.v1.NoteService/CreateNote" ||
      ev.procedure === "/template.notes.v1.NoteService/GetNote",
  );
  for (const ev of rpcEvents) {
    expect(ev.protocol).toBe("HTTP/2.0");
    expect(ev.contentType).toBe("application/grpc");
  }

  const ownerReads = rpcEvents.filter(
    (ev) =>
      ev.owner === OWNER_SUBJECT &&
      ev.procedure === "/template.notes.v1.NoteService/GetNote" &&
      ev.status === "ok" &&
      ev.grpcStatus === 0,
  );
  expect(ownerReads.length).toBeGreaterThanOrEqual(5);

  const foreignDenials = rpcEvents.filter(
    (ev) =>
      ev.owner === FOREIGN_SUBJECT &&
      ownerNoteNames.includes(ev.noteName) &&
      ev.status === "not_found" &&
      ev.grpcStatus === 5 &&
      ev.deniedForeignOwner === true,
  );
  expect(foreignDenials.length).toBeGreaterThanOrEqual(ownerNoteNames.length * 2);

  const listDenials = events.filter(
    (ev) =>
      ev.procedure === "/template.notes.v1.NoteService/ListNotes" &&
      ev.owner === FOREIGN_SUBJECT &&
      ev.status === "unimplemented" &&
      ev.grpcStatus === 12,
  );
  expect(listDenials.length).toBeGreaterThanOrEqual(1);
  return {
    totalEvents: events.length,
    ownerReads: ownerReads.length,
    foreignDenials: foreignDenials.length,
  };
}

test("owner reopens notes across browser and cli while second seeded identity gets typed refusal", async ({}, testInfo) => {
  expect(testInfo.timeout).toBeGreaterThanOrEqual(90000);
  const bffBin = requiredEnv("BFF_BIN");
  const grpcOwnerBin = requiredEnv("GRPC_OWNER_BIN");
  const cliBin = requiredEnv("NOTES_CLI_BIN");
  const webDist = requiredEnv("WEB_DIST");
  const workDir = await mkdtemp(
    path.join(process.env.TEST_TMPDIR ?? tmpdir(), "notes-privacy-e2e-"),
  );
  const stateDir = path.join(workDir, "owner-state");
  const wireLogPath = path.join(workDir, "wire-ledger.jsonl");
  const videoTmpDir = path.join(workDir, "raw-video");
  const framesDir = path.join(workDir, "frames");
  await mkdir(videoTmpDir, { recursive: true });
  await mkdir(framesDir, { recursive: true });

  let site;
  let owner;
  let bff;
  let browser;
  let context;
  try {
    const bffToken = randomBytes(16).toString("hex");
    site = await serve(webDist, 0, "/");
    owner = await startReadyProcess({
      binary: grpcOwnerBin,
      args: [
        `--addr=${await allocateLoopbackAddr()}`,
        `--state-dir=${stateDir}`,
        `--ledger-path=${wireLogPath}`,
        `--bff-token=${bffToken}`,
        `--seed-json=${JSON.stringify([SEEDED_OWNER_NOTE, SEEDED_FOREIGN_NOTE])}`,
      ],
      name: "fake-notes-grpc",
    });
    bff = await startGrpcBffDev({
      binary: bffBin,
      allowedOrigin: site.origin,
      grpcEndpoint: owner.ready.endpoint,
      grpcToken: bffToken,
    });
    site.setBffUrl(bff.bffUrl);

    browser = await chromium.launch(browserLaunchOptions());
    context = await browser.newContext({
      viewport: { width: 1280, height: 720 },
      recordVideo: { dir: videoTmpDir, size: { width: 1280, height: 720 } },
    });
    const page = await context.newPage();
    await page.goto(`${site.origin}/`);
    await expect(page.getByLabel("Test identity")).toBeVisible();

    const { seededName, liveBrowserName, liveCliName } = await verifyOwnerRoundTrips(
      page,
      cliBin,
      bff.bffUrl,
      workDir,
    );
    const ownerNoteNames = [seededName, liveBrowserName, liveCliName];
    const ac2Proof = await verifyForeignRefusals(
      page,
      cliBin,
      bff.bffUrl,
      owner.ready.endpoint,
      ownerNoteNames,
      workDir,
    );

    expect(await openNoteInBrowser(page, OWNER_SUBJECT, seededName)).toBe(200);
    await expect(page.getByTestId("note-body")).toHaveText(SEEDED_OWNER_NOTE.body);
    await page.waitForTimeout(450);
    await page.screenshot({ path: path.join(workDir, "06-ana-positive-control.png") });

    const positiveControlCli = cliGetNote(cliBin, bff.bffUrl, OWNER_SUBJECT, liveBrowserName);
    expect(positiveControlCli.status).toBe(0);
    expect(JSON.parse(positiveControlCli.stdout).body).toBe(LIVE_BROWSER_NOTE.body);

    const video = page.video();
    await page.waitForTimeout(300);
    await context.close();
    context = null;
    const webmPath = path.join(workDir, "notes-privacy.webm");
    await copyFile(await video.path(), webmPath);

    await bff.stop();
    await owner.stop();

    const mediaReport = await buildPrivacyMediaArtifacts(
      webmPath,
      framesDir,
      path.join(workDir, "notes-privacy.gif"),
    );
    const wireSummary = assertWireLedger(await readFile(wireLogPath, "utf8"), ownerNoteNames);
    const evidencePayload = {
      story: 65,
      task: 66,
      ownerSubject: OWNER_SUBJECT,
      foreignSubject: FOREIGN_SUBJECT,
      ac1: {
        seededOwnerNote: seededName,
        liveBrowserNote: liveBrowserName,
        liveCliNote: liveCliName,
        reopenedInBrowserAndCli: true,
      },
      ac2: ac2Proof,
      wire: wireSummary,
      media: { webm: "notes-privacy.webm", gif: "notes-privacy.gif", ...mediaReport },
    };
    await writeFile(
      path.join(workDir, "notes-privacy-evidence.json"),
      `${JSON.stringify(evidencePayload, null, 2)}\n`,
    );

    const artifactFiles = [
      "01-ana-seeded-browser.png",
      "02-ana-live-browser-created.png",
      "03-ana-cli-reopened-browser.png",
      "04-bob-refused-1.png",
      "05-bob-refused-2.png",
      "06-ana-positive-control.png",
      "notes-privacy.webm",
      "notes-privacy.gif",
      "wire-ledger.jsonl",
      "notes-privacy-evidence.json",
    ];
    const undeclaredDir = process.env.TEST_UNDECLARED_OUTPUTS_DIR
      ? path.join(process.env.TEST_UNDECLARED_OUTPUTS_DIR, "notes-privacy")
      : "";
    await exportArtifacts(workDir, artifactFiles, [testInfo.outputDir, undeclaredDir]);
  } finally {
    if (context) await context.close().catch(() => {});
    if (browser) await browser.close().catch(() => {});
    if (bff) await bff.stop();
    if (owner) await owner.stop();
    if (site) await site.close();
    await rm(workDir, { recursive: true, force: true });
  }
});
