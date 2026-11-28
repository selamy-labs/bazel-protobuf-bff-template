// Story #65 / Task #66 acceptance witness: owner reopen, second-identity privacy refusal,
// owner gRPC wire assertions, Playwright + CLI proof, and video/GIF/Bright Ratio artifacts.
import { spawn, spawnSync } from "node:child_process";
import { cp, copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import http2 from "node:http2";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

import { chromium, expect, test } from "@playwright/test";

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

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

function requiredEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`missing required environment variable ${name}`);
  return value;
}

function contentTypeFor(filePath) {
  return MIME_TYPES[path.extname(filePath)] ?? "application/octet-stream";
}

function assertNoSecretExposure(label, text) {
  for (const secret of SECRET_STRINGS) {
    if (text.includes(secret)) {
      throw new Error(`privacy leak in ${label}: found secret fragment ${JSON.stringify(secret)}`);
    }
  }
}

async function freePort() {
  const probe = createServer();
  await new Promise((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", resolve);
  });
  const port = probe.address().port;
  await new Promise((resolve, reject) =>
    probe.close((error) => (error ? reject(error) : resolve())),
  );
  return port;
}

async function startStaticWebServer(distDir, getBffUrl) {
  const port = await freePort();
  const root = await mkdtemp(path.join(process.env.TEST_TMPDIR ?? tmpdir(), "privacy-web-"));
  await cp(path.resolve(distDir), root, { recursive: true, dereference: true });

  const server = http.createServer(async (req, res) => {
    const reqPath = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (reqPath === "/config.json") {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ bffUrl: getBffUrl() }));
      return;
    }
    const cleanRel = path.posix
      .normalize(reqPath === "/" ? "/index.html" : reqPath)
      .replace(/^\/+/, "");
    const targetPath = path.resolve(root, cleanRel);
    const relative = path.relative(root, targetPath);
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    try {
      const body = await readFile(targetPath);
      res.writeHead(200, { "content-type": contentTypeFor(targetPath) });
      res.end(body);
    } catch {
      res.writeHead(404);
      res.end("not found");
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  return {
    origin: `http://127.0.0.1:${port}`,
    async close() {
      await new Promise((resolve) => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    },
  };
}

function normalizeListenUrl(rawAddr) {
  if (rawAddr.startsWith("0.0.0.0:")) return `http://127.0.0.1:${rawAddr.slice("0.0.0.0:".length)}`;
  if (rawAddr.startsWith("[::]:")) return `http://127.0.0.1:${rawAddr.slice("[::]:".length)}`;
  return `http://${rawAddr}`;
}

async function waitForReadyLine(child, errors) {
  const lines = createInterface({ input: child.stdout });
  let timer;
  try {
    return await new Promise((resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error(`privacy bff startup timed out: ${errors.text}`)),
        15000,
      );
      lines.once("line", (line) => {
        try {
          resolve(JSON.parse(line));
        } catch (error) {
          reject(error);
        }
      });
      child.once("error", reject);
      child.once("exit", (code) =>
        reject(new Error(`privacy bff exited early with ${code}: ${errors.text}`)),
      );
    });
  } finally {
    clearTimeout(timer);
    lines.close();
  }
}

async function stopChild(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once("exit", () => resolve(true)));
  child.kill("SIGTERM");
  if (await Promise.race([exited, delay(5000, false, { ref: false })])) return;
  child.kill("SIGKILL");
  await Promise.race([exited, delay(2000, false, { ref: false })]);
}

async function startPrivacyBff({ binPath, allowedOrigin, seedNotes, wireLogPath, ownerMetaPath }) {
  const errors = { text: "" };
  const child = spawn(
    path.resolve(binPath),
    [
      "--addr=127.0.0.1:0",
      `--allowed-origin=${allowedOrigin}`,
      `--wire-log=${wireLogPath}`,
      `--owner-meta=${ownerMetaPath}`,
      `--seed-json=${JSON.stringify(seedNotes)}`,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  child.stderr.on("data", (chunk) => {
    errors.text = (errors.text + chunk).slice(-65536);
  });

  const ready = await waitForReadyLine(child, errors);
  if (ready.event !== "ready" || !ready.addr) {
    await stopChild(child);
    throw new Error(`unexpected ready payload from privacy bff: ${JSON.stringify(ready)}`);
  }
  const ownerMeta = JSON.parse(await readFile(ownerMetaPath, "utf8"));
  return {
    bffUrl: normalizeListenUrl(ready.addr),
    ownerUrl: ownerMeta.ownerUrl,
    async stop() {
      await stopChild(child);
    },
  };
}

function runNotesCli(args) {
  const cliBin = path.resolve(requiredEnv("NOTES_CLI_BIN"));
  const result = spawnSync(cliBin, args, { encoding: "utf8", timeout: 15000 });
  if (result.error) throw result.error;
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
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
        authorization: `Bearer test-identity.${subject}`,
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

async function verifyForeignRefusals(page, bffUrl, ownerUrl, ownerNoteNames, workDir) {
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

  const absentCli = runNotesCli([
    "get",
    `--endpoint=${bffUrl}`,
    `--subject=${FOREIGN_SUBJECT}`,
    "--name=notes/absent-control-404",
    "--output=json",
  ]);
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
    const domHtml = await page.content();
    assertNoSecretExposure(`browser DOM for ${noteName}`, domHtml);
    await page.waitForTimeout(350);
    if (index < 2) {
      await page.screenshot({
        path: path.join(workDir, `0${index + 4}-bob-refused-${index + 1}.png`),
      });
    }
    browserRefusals.push({
      subject: FOREIGN_SUBJECT,
      noteName,
      httpStatus,
      alert: "Not found.",
    });

    const cliResult = runNotesCli([
      "get",
      `--endpoint=${bffUrl}`,
      `--subject=${FOREIGN_SUBJECT}`,
      `--name=${noteName}`,
      "--output=json",
    ]);
    expect(cliResult.status).toBe(1);
    expect(cliResult.stdout.trim()).toBe("");
    assertNoSecretExposure(`CLI stderr for ${noteName}`, cliResult.stderr);
    const parsedErr = JSON.parse(cliResult.stderr);
    expect(parsedErr).toEqual(absentCliErr);
    cliRefusals.push({
      subject: FOREIGN_SUBJECT,
      noteName,
      status: cliResult.status,
      error: parsedErr.error,
    });
  }

  return {
    listRefusals: {
      bffStatus: bffListProbe.status,
      ownerGrpcStatus: ownerListProbe.grpcStatus,
    },
    browserRefusals,
    cliRefusals,
  };
}

function buildMediaArtifacts(bffBin, webmPath, framesDir, gifPath) {
  const ffmpegBin = path.resolve(
    requiredEnv("PLAYWRIGHT_BROWSERS_PATH"),
    "ffmpeg-1013",
    "ffmpeg-linux",
  );
  const extract = spawnSync(
    ffmpegBin,
    ["-y", "-i", webmPath, "-vf", "scale=640:360", path.join(framesDir, "frame-%04d.png")],
    { encoding: "utf8", timeout: 30000 },
  );
  if (extract.error) throw extract.error;
  expect(extract.status, extract.stderr).toBe(0);

  const gifBuild = spawnSync(
    path.resolve(bffBin),
    [`--media-frames-dir=${framesDir}`, `--media-gif-out=${gifPath}`, "--media-delay-cs=8"],
    { encoding: "utf8", timeout: 30000 },
  );
  if (gifBuild.error) throw gifBuild.error;
  expect(gifBuild.status, gifBuild.stderr).toBe(0);
  const report = JSON.parse(gifBuild.stdout.trim());
  expect(report.frameCount).toBeGreaterThanOrEqual(20);
  expect(report.brightRatio).toBeGreaterThanOrEqual(0.005);
  return report;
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
    expect(ev.protocol).toBe("grpc");
    expect(ev.codec).toBe("proto");
    expect(ev.httpProto).toBe("HTTP/2.0");
    expect(ev.httpMethod).toBe("POST");
    expect(ev.contentType).toBe("application/grpc");
  }

  const ownerReads = rpcEvents.filter(
    (ev) =>
      ev.callerSubject === OWNER_SUBJECT &&
      ev.procedure === "/template.notes.v1.NoteService/GetNote" &&
      ev.grpcStatus === 0,
  );
  expect(ownerReads.length).toBeGreaterThanOrEqual(5);

  const foreignDenials = rpcEvents.filter(
    (ev) =>
      ev.callerSubject === FOREIGN_SUBJECT &&
      ownerNoteNames.includes(ev.noteName) &&
      ev.connectCode === "not_found" &&
      ev.grpcStatus === 5 &&
      ev.deniedForeignOwner === true,
  );
  expect(foreignDenials.length).toBeGreaterThanOrEqual(ownerNoteNames.length * 2);

  const listDenials = events.filter(
    (ev) =>
      ev.procedure === "/template.notes.v1.NoteService/ListNotes" &&
      ev.callerSubject === FOREIGN_SUBJECT &&
      ev.connectCode === "unimplemented" &&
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
  testInfo.setTimeout(60000);
  const bffBin = requiredEnv("PRIVACY_BFF_BIN");
  const webDist = requiredEnv("WEB_DIST");
  const workDir = await mkdtemp(
    path.join(process.env.TEST_TMPDIR ?? tmpdir(), "notes-privacy-e2e-"),
  );
  const wireLogPath = path.join(workDir, "wire-ledger.jsonl");
  const ownerMetaPath = path.join(workDir, "owner-meta.json");
  const videoTmpDir = path.join(workDir, "raw-video");
  const framesDir = path.join(workDir, "frames");
  await mkdir(videoTmpDir, { recursive: true });
  await mkdir(framesDir, { recursive: true });

  let bffRef = null;
  const staticWeb = await startStaticWebServer(webDist, () => bffRef.bffUrl);
  const bff = await startPrivacyBff({
    binPath: bffBin,
    allowedOrigin: staticWeb.origin,
    seedNotes: [SEEDED_OWNER_NOTE, SEEDED_FOREIGN_NOTE],
    wireLogPath,
    ownerMetaPath,
  });
  bffRef = bff;

  let browser;
  try {
    browser = await chromium.launch(browserLaunchOptions());
    const context = await browser.newContext({
      viewport: { width: 1280, height: 720 },
      recordVideo: { dir: videoTmpDir, size: { width: 1280, height: 720 } },
    });
    const page = await context.newPage();
    await page.goto(staticWeb.origin + "/");
    await expect(page.getByLabel("Test identity")).toBeVisible();

    const seededName = `notes/${SEEDED_OWNER_NOTE.id}`;
    expect(await openNoteInBrowser(page, OWNER_SUBJECT, seededName)).toBe(200);
    await expect(page.getByTestId("note-body")).toHaveText(SEEDED_OWNER_NOTE.body);
    await page.waitForTimeout(450);
    await page.screenshot({
      path: path.join(workDir, "01-ana-seeded-browser.png"),
    });

    const seededCli = runNotesCli([
      "get",
      `--endpoint=${bff.bffUrl}`,
      `--subject=${OWNER_SUBJECT}`,
      `--name=${seededName}`,
      "--output=json",
    ]);
    expect(seededCli.status).toBe(0);
    expect(JSON.parse(seededCli.stdout).body).toBe(SEEDED_OWNER_NOTE.body);

    const liveBrowserName = await createNoteInBrowser(
      page,
      OWNER_SUBJECT,
      LIVE_BROWSER_NOTE.title,
      LIVE_BROWSER_NOTE.body,
    );
    await page.waitForTimeout(450);
    await page.screenshot({
      path: path.join(workDir, "02-ana-live-browser-created.png"),
    });

    const liveCliGet = runNotesCli([
      "get",
      `--endpoint=${bff.bffUrl}`,
      `--subject=${OWNER_SUBJECT}`,
      `--name=${liveBrowserName}`,
      "--output=json",
    ]);
    expect(liveCliGet.status).toBe(0);
    expect(JSON.parse(liveCliGet.stdout).body).toBe(LIVE_BROWSER_NOTE.body);

    const cliCreated = runNotesCli([
      "create",
      `--endpoint=${bff.bffUrl}`,
      `--subject=${OWNER_SUBJECT}`,
      `--title=${LIVE_CLI_NOTE.title}`,
      `--body=${LIVE_CLI_NOTE.body}`,
      "--output=json",
    ]);
    expect(cliCreated.status).toBe(0);
    const liveCliName = JSON.parse(cliCreated.stdout).name;
    expect(await openNoteInBrowser(page, OWNER_SUBJECT, liveCliName)).toBe(200);
    await expect(page.getByTestId("note-body")).toHaveText(LIVE_CLI_NOTE.body);
    await page.waitForTimeout(400);
    await page.screenshot({
      path: path.join(workDir, "03-ana-cli-reopened-browser.png"),
    });

    const ownerNoteNames = [seededName, liveBrowserName, liveCliName];
    const ac2Proof = await verifyForeignRefusals(
      page,
      bff.bffUrl,
      bff.ownerUrl,
      ownerNoteNames,
      workDir,
    );

    expect(await openNoteInBrowser(page, OWNER_SUBJECT, seededName)).toBe(200);
    await expect(page.getByTestId("note-body")).toHaveText(SEEDED_OWNER_NOTE.body);
    await page.waitForTimeout(450);
    await page.screenshot({
      path: path.join(workDir, "06-ana-positive-control.png"),
    });

    const positiveControlCli = runNotesCli([
      "get",
      `--endpoint=${bff.bffUrl}`,
      `--subject=${OWNER_SUBJECT}`,
      `--name=${liveBrowserName}`,
      "--output=json",
    ]);
    expect(positiveControlCli.status).toBe(0);
    expect(JSON.parse(positiveControlCli.stdout).body).toBe(LIVE_BROWSER_NOTE.body);

    const video = page.video();
    await page.waitForTimeout(300);
    await context.close();
    const rawWebmPath = await video.path();
    const webmPath = path.join(workDir, "notes-privacy.webm");
    await copyFile(rawWebmPath, webmPath);

    await bff.stop();

    const gifPath = path.join(workDir, "notes-privacy.gif");
    const mediaReport = buildMediaArtifacts(bffBin, webmPath, framesDir, gifPath);
    expect((await stat(webmPath)).size).toBeGreaterThan(0);
    expect((await stat(gifPath)).size).toBeGreaterThan(0);

    const wireText = await readFile(wireLogPath, "utf8");
    const wireSummary = assertWireLedger(wireText, ownerNoteNames);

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
      media: {
        webm: "notes-privacy.webm",
        gif: "notes-privacy.gif",
        frameCount: mediaReport.frameCount,
        brightRatio: mediaReport.brightRatio,
        brightRatioFixed: mediaReport.brightRatioFixed,
      },
    };
    await writeFile(
      path.join(workDir, "notes-privacy-evidence.json"),
      JSON.stringify(evidencePayload, null, 2) + "\n",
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

    console.log(JSON.stringify(evidencePayload));
  } finally {
    if (browser) await browser.close();
    await bff.stop();
    await staticWeb.close();
    await rm(workDir, { recursive: true, force: true });
  }
});
