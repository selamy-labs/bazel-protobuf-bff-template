// Stateful fake Notes gRPC owner E2E harness, CLI runner, and Story #63 save/reopen workflow (#63).
// Strictly testonly tooling; never imported or executed by production builds.
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { expect } from "@playwright/test";

import { serve } from "../serve/serve.mjs";
import { computeFrameMetrics, decodePngRgb, encodeAnimatedGif } from "./grpc-media.mjs";
import { browserLaunchOptions } from "./stack.mjs";
import { assertPinnedFfmpegAvailable } from "./video-evidence.mjs";

const MIN_VIDEO_FRAMES = 20;
const MIN_BRIGHT_RATIO = 0.005;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export async function allocateLoopbackAddr() {
  const srv = net.createServer();
  await new Promise((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", resolve);
  });
  const addr = srv.address();
  await new Promise((resolve) => srv.close(resolve));
  return `127.0.0.1:${addr.port}`;
}

export async function waitPortClosed(addr, timeoutMs) {
  const [host, portStr] = addr.split(":");
  const port = Number(portStr);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const open = await new Promise((resolve) => {
      const sock = net.createConnection({ host, port });
      sock.once("connect", () => {
        sock.destroy();
        resolve(true);
      });
      sock.once("error", () => resolve(false));
    });
    if (!open) {
      return;
    }
    await sleep(25);
  }
  throw new Error(`grpc-save-reopen: timed out waiting for ${addr} to close`);
}

function readReadyLine(child, errors, name) {
  return new Promise((resolve, reject) => {
    let buffer = "";
    const cleanup = () => {
      child.off("exit", onExit);
      child.off("error", onError);
      child.stdout.off("data", onData);
    };
    const onExit = (code) => {
      cleanup();
      reject(new Error(`${name} exited early (${code}): ${errors.text}`));
    };
    const onError = (err) => {
      cleanup();
      reject(new Error(`${name} failed to start: ${err.message}`));
    };
    const onData = (chunk) => {
      buffer += chunk;
      const idx = buffer.indexOf("\n");
      if (idx !== -1) {
        cleanup();
        resolve(JSON.parse(buffer.slice(0, idx)));
      }
    };
    child.once("exit", onExit);
    child.once("error", onError);
    child.stdout.on("data", onData);
  });
}

export async function startReadyProcess({ binary, args, env, name }) {
  const errors = { text: "" };
  const child = spawn(path.resolve(binary), args, {
    stdio: ["ignore", "pipe", "pipe"],
    env: env ?? process.env,
  });
  child.stderr.on("data", (chunk) => {
    errors.text += chunk;
  });
  const ready = await readReadyLine(child, errors, name);
  let stopping;
  return {
    ready,
    log: () => errors.text,
    stop: () => {
      if (stopping) return stopping;
      if (child.exitCode !== null || child.signalCode !== null) {
        return Promise.resolve();
      }
      stopping = new Promise((resolve) => {
        const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
        child.kill("SIGTERM");
      });
      return stopping;
    },
  };
}

export async function startFakeGrpcOwner({ binary, addr, stateDir, ledgerPath, bffToken }) {
  const args = [`--addr=${addr}`, `--state-dir=${stateDir}`];
  if (ledgerPath) {
    args.push(`--ledger-path=${ledgerPath}`);
  }
  if (bffToken) args.push(`--bff-token=${bffToken}`);
  const proc = await startReadyProcess({ binary, args, name: "fake-notes-grpc" });
  return {
    addr: proc.ready.addr,
    endpoint: proc.ready.endpoint,
    stop: proc.stop,
    log: proc.log,
    fetchRequests: async () => {
      const resp = await fetch(`${proc.ready.endpoint}/_fake/requests`);
      if (!resp.ok) {
        throw new Error(`fake-notes-grpc /_fake/requests returned ${resp.status}`);
      }
      return resp.json();
    },
  };
}

export async function startGrpcBffDev({ binary, allowedOrigin, grpcEndpoint, grpcToken, env }) {
  const proc = await startReadyProcess({
    binary,
    args: [
      "--addr=127.0.0.1:0",
      `--allowed-origin=${allowedOrigin}`,
      "--store=grpc",
      `--grpc-endpoint=${grpcEndpoint}`,
      ...(grpcToken ? [`--grpc-token=${grpcToken}`] : []),
    ],
    env,
    name: "bff-dev",
  });
  return {
    bffUrl: `http://${proc.ready.addr}`,
    stop: proc.stop,
    log: proc.log,
  };
}

export function runNotesCli(binary, args, bffOrigin) {
  const env = { ...process.env };
  if (bffOrigin !== undefined) {
    env.NOTES_BFF_ORIGIN = bffOrigin;
  }
  const result = spawnSync(path.resolve(binary), args, {
    encoding: "utf8",
    env,
    timeout: 15000,
  });
  if (result.error) {
    throw result.error;
  }
  return {
    command: ["notes_cli", ...args].join(" "),
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

export async function extractWebmFrames(webmPath, framesDir, fps = 8) {
  const { ffmpegPath } = await assertPinnedFfmpegAvailable();
  await mkdir(framesDir, { recursive: true });
  const pattern = path.join(framesDir, "frame-%04d.png");
  const proc = spawnSync(
    ffmpegPath,
    ["-v", "error", "-y", "-i", webmPath, "-r", String(fps), "-vf", "scale=640:-2", pattern],
    { encoding: "utf8", timeout: 30000 },
  );
  if (proc.error) {
    throw proc.error;
  }
  if (proc.status !== 0) {
    throw new Error(`ffmpeg-linux failed (${proc.status}): ${proc.stderr}`);
  }
  const names = (await readdir(framesDir)).filter((name) => name.endsWith(".png")).sort();
  const paths = names.map((name) => path.join(framesDir, name));
  const buffers = await Promise.all(paths.map((filePath) => readFile(filePath)));
  return { paths, buffers };
}

function escapeHtml(text) {
  return String(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

async function createBrowserNoteAs(page, origin, subject, title, body) {
  await page.goto(origin);
  await page.getByLabel("Test identity").fill(subject);
  await page.getByLabel("Title").fill(title);
  await page.getByLabel("Body").fill(body);
  await page.getByRole("button", { name: "Create note" }).click();
  await expect(page.getByRole("heading", { name: title })).toBeVisible();
  const noteName = (await page.getByTestId("note-name").textContent()).trim();
  expect(noteName).toMatch(/^notes\/[a-z0-9-]+$/);
  return noteName;
}

async function openBrowserNote(page, noteName) {
  await page.getByLabel("Name").fill(noteName);
  await page.getByRole("button", { name: "Open note" }).click();
}

function verifyCliReadsNote(cliBin, bffUrl, subject, noteName, wantTitle, wantBody) {
  const res = runNotesCli(
    cliBin,
    ["get", `--endpoint=${bffUrl}`, `--subject=${subject}`, `--name=${noteName}`, "--output=json"],
    bffUrl,
  );
  expect(res.status, res.stderr).toBe(0);
  const parsed = JSON.parse(res.stdout);
  expect(parsed.name).toBe(noteName);
  expect(parsed.title).toBe(wantTitle);
  expect(parsed.body).toBe(wantBody);
  return { ...res, parsed };
}

function verifyCliUnavailable(cliBin, bffUrl, subject, noteName) {
  const textRes = runNotesCli(
    cliBin,
    ["get", `--endpoint=${bffUrl}`, `--subject=${subject}`, `--name=${noteName}`, "--output=text"],
    bffUrl,
  );
  expect(textRes.status).toBe(1);
  expect(textRes.stderr).toContain("[unavailable]");

  const jsonRes = runNotesCli(
    cliBin,
    ["get", `--endpoint=${bffUrl}`, `--subject=${subject}`, `--name=${noteName}`, "--output=json"],
    bffUrl,
  );
  expect(jsonRes.status).toBe(1);
  expect(JSON.parse(jsonRes.stderr).error.code).toBe("unavailable");
  return { textRes, jsonRes };
}

function verifyCliDirectOwnerRefused(cliBin, bffUrl, ownerEndpoint, noteName) {
  for (const args of [
    ["create", `--endpoint=${ownerEndpoint}`, "--subject=ana", "--title=Direct", "--output=json"],
    ["get", `--endpoint=${ownerEndpoint}`, "--subject=ana", `--name=${noteName}`, "--output=json"],
  ]) {
    const blockedByBinding = runNotesCli(cliBin, args, bffUrl);
    expect(blockedByBinding.status).toBe(2);
    expect(blockedByBinding.stderr).toContain("configured BFF origin");

    const res = runNotesCli(cliBin, args, ownerEndpoint);
    expect(res.status).toBe(1);
    expect(["permission_denied", "unauthenticated"]).toContain(JSON.parse(res.stderr).error.code);
  }
}

async function renderTerminalProofCard(page, summary) {
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Story 63 CLI &amp; gRPC Owner Proof</title>
<style>body{font-family:monospace;background:#f8fafc;color:#0f172a;margin:24px}
.card{background:#fff;border:1px solid #cbd5e1;border-radius:8px;padding:16px;margin-bottom:14px}
h1{font-size:20px;margin:0 0 12px}pre{white-space:pre-wrap;word-break:break-word;margin:0}</style></head>
<body><h1>Seeded User: ${escapeHtml(summary.subject)} · Owner gRPC Proof (${escapeHtml(summary.noteName)})</h1>
<div class="card"><strong>AC1 CLI Get:</strong><pre>${escapeHtml(summary.ac1Cli.stdout.trim())}</pre></div>
<div class="card"><strong>AC2 Interrupted CLI:</strong><pre>${escapeHtml(summary.ac2UnavailableCli.textRes.stderr.trim())}</pre></div>
<div class="card"><strong>AC2 Restarted CLI:</strong><pre>${escapeHtml(summary.ac2RecoveredCli.stdout.trim())}</pre></div>
<div class="card"><strong>Fake Notes gRPC Wire Ledger:</strong><pre>${escapeHtml(JSON.stringify(summary.ownerSummary, null, 2))}</pre></div>
</body></html>`;
  await page.setContent(html);
  await page.getByRole("heading", { name: /Seeded User: ana/ }).waitFor();
}

function assertOwnerGrpcSummary(ownerSummary, noteName) {
  expect(ownerSummary.totalCalls).toBeGreaterThanOrEqual(4);
  expect(ownerSummary.procedures["/template.notes.v1.NoteService/CreateNote"]).toBe(1);
  expect(ownerSummary.procedures["/template.notes.v1.NoteService/GetNote"]).toBeGreaterThanOrEqual(
    3,
  );
  expect(ownerSummary.httpProtos).toEqual(["HTTP/2.0"]);
  expect(ownerSummary.contentTypes).toEqual(["application/grpc"]);
  expect(ownerSummary.owners).toEqual(["ana"]);
  const createCall = ownerSummary.requests.find(
    (entry) => entry.procedure === "/template.notes.v1.NoteService/CreateNote",
  );
  expect(createCall?.noteName).toBe(noteName);
  expect(createCall?.status).toBe("ok");
}

async function recordMediaOutputs(rawWebmPath, outDir) {
  const webmOut = path.join(outDir, "grpc-save-reopen.webm");
  await copyFile(rawWebmPath, webmOut);
  const framesDir = path.join(outDir, "frames");
  const extracted = await extractWebmFrames(webmOut, framesDir, 8);
  const decoded = extracted.buffers.map((buf) => decodePngRgb(buf));
  const metrics = computeFrameMetrics(decoded);
  expect(metrics.frames).toBeGreaterThanOrEqual(MIN_VIDEO_FRAMES);
  expect(metrics.brightRatioValue).toBeGreaterThanOrEqual(MIN_BRIGHT_RATIO);

  const gifBytes = encodeAnimatedGif(decoded, 480, 12);
  const gifOut = path.join(outDir, "grpc-save-reopen.gif");
  await writeFile(gifOut, gifBytes);
  const webmBytes = await readFile(webmOut);
  return {
    webm: path.basename(webmOut),
    webmBytes: webmBytes.length,
    webmSha256: sha256Hex(webmBytes),
    gif: path.basename(gifOut),
    gifBytes: gifBytes.length,
    gifSha256: sha256Hex(gifBytes),
    frames: metrics.frames,
    frameFiles: extracted.paths.map((p) => path.relative(outDir, p)),
    brightRatio: metrics.brightRatio,
    sampleDifferences: metrics.sampleDifferences,
  };
}

async function cleanupStory63Resources({ context, bff, owner, site, workDir }) {
  if (context) await context.close().catch(() => {});
  if (bff) await bff.stop();
  if (owner) await owner.stop();
  if (site) await site.close();
  await rm(workDir, { recursive: true, force: true });
}

export async function runStory63SaveReopenFlow({
  browser,
  outDir,
  bffBin,
  grpcOwnerBin,
  notesCliBin,
  webDist,
  revision = null,
  ownerAddr = null,
  sitePort = 0,
}) {
  await mkdir(outDir, { recursive: true });
  const workDir = await mkdtemp(path.join(process.env.TEST_TMPDIR ?? os.tmpdir(), "grpc-63-"));
  const stateDir = path.join(workDir, "owner-state");
  const ledgerPath = path.join(workDir, "grpc-requests.jsonl");
  const title = "Story 63 gRPC round-trip";
  const body = "Saved in Chromium and reopened via CLI across stateful fake Notes gRPC owner.";
  const bffToken = randomBytes(16).toString("hex");
  let site;
  let owner;
  let bff;
  let context;
  try {
    const resolvedOwnerAddr = ownerAddr ?? (await allocateLoopbackAddr());
    site = await serve(webDist, sitePort, "/");
    owner = await startFakeGrpcOwner({
      binary: grpcOwnerBin,
      addr: resolvedOwnerAddr,
      stateDir,
      ledgerPath,
      bffToken,
    });
    bff = await startGrpcBffDev({
      binary: bffBin,
      allowedOrigin: site.origin,
      grpcEndpoint: owner.endpoint,
      grpcToken: bffToken,
    });
    site.setBffUrl(bff.bffUrl);

    context = await browser.newContext({
      viewport: { width: 1280, height: 720 },
      recordVideo: { dir: path.join(workDir, "raw-video"), size: { width: 1280, height: 720 } },
    });
    const page = await context.newPage();
    const video = page.video();
    const noteName = await createBrowserNoteAs(page, site.origin, "ana", title, body);
    await page.waitForTimeout(450);
    await page.screenshot({ path: path.join(outDir, "01-browser-create.png") });
    const ac1Cli = verifyCliReadsNote(notesCliBin, bff.bffUrl, "ana", noteName, title, body);

    await owner.stop();
    await waitPortClosed(resolvedOwnerAddr, 5000);
    await openBrowserNote(page, noteName);
    await expect(page.getByTestId("failure")).toHaveText("The service is unavailable. Try again.");
    await page.waitForTimeout(450);
    await page.screenshot({ path: path.join(outDir, "02-interrupted-unavailable.png") });
    const ac2UnavailableCli = verifyCliUnavailable(notesCliBin, bff.bffUrl, "ana", noteName);

    owner = await startFakeGrpcOwner({
      binary: grpcOwnerBin,
      addr: resolvedOwnerAddr,
      stateDir,
      ledgerPath,
      bffToken,
    });
    await bff.stop();
    bff = await startGrpcBffDev({
      binary: bffBin,
      allowedOrigin: site.origin,
      grpcEndpoint: owner.endpoint,
      grpcToken: bffToken,
    });
    site.setBffUrl(bff.bffUrl);

    await page.goto(site.origin);
    await page.getByLabel("Test identity").fill("ana");
    await openBrowserNote(page, noteName);
    await expect(page.getByRole("heading", { name: title })).toBeVisible();
    await expect(page.getByTestId("note-body")).toHaveText(body);
    await page.waitForTimeout(450);
    await page.screenshot({ path: path.join(outDir, "03-restarted-browser-reopen.png") });
    const ac2RecoveredCli = verifyCliReadsNote(
      notesCliBin,
      bff.bffUrl,
      "ana",
      noteName,
      title,
      body,
    );

    const ownerSummary = await owner.fetchRequests();
    assertOwnerGrpcSummary(ownerSummary, noteName);
    verifyCliDirectOwnerRefused(notesCliBin, bff.bffUrl, owner.endpoint, noteName);
    const afterRefusal = await owner.fetchRequests();
    expect(afterRefusal.requests.slice(-2).map((entry) => entry.status)).toEqual([
      "permission_denied",
      "permission_denied",
    ]);
    await renderTerminalProofCard(page, {
      subject: "ana",
      noteName,
      ac1Cli,
      ac2UnavailableCli,
      ac2RecoveredCli,
      ownerSummary,
    });
    await page.waitForTimeout(600);
    await page.screenshot({ path: path.join(outDir, "04-terminal-and-grpc-proof.png") });

    await page.close();
    const videoPath = await video.path();
    await context.close();
    const media = await recordMediaOutputs(videoPath, outDir);
    const evidence = {
      story: "#63",
      task: "#64",
      revision,
      subject: "ana",
      noteName,
      ac1: { browserCreateTitle: title, cliGet: ac1Cli.parsed },
      ac2: {
        browserUnavailable: "The service is unavailable. Try again.",
        cliUnavailableCode: "unavailable",
        restartedBrowserBody: body,
        restartedCliGet: ac2RecoveredCli.parsed,
      },
      ownerGrpcSummary: ownerSummary,
      media,
    };
    await writeFile(
      path.join(outDir, "evidence.json"),
      `${JSON.stringify(evidence, null, 2)}\n`,
      "utf8",
    );
    return evidence;
  } finally {
    await cleanupStory63Resources({ context, bff, owner, site, workDir });
  }
}

export async function runStandaloneStory63Recording({
  outDir,
  bffBin,
  grpcOwnerBin,
  notesCliBin,
  webDist,
  revision = null,
}) {
  const { browsersDir } = await assertPinnedFfmpegAvailable();
  process.env.PLAYWRIGHT_BROWSERS_PATH ??= browsersDir;
  const { chromium } = await import("@playwright/test");
  const launch = browserLaunchOptions();
  const browser = await chromium.launch({
    ...launch,
    env: { ...launch.env, PLAYWRIGHT_BROWSERS_PATH: browsersDir },
  });
  try {
    return await runStory63SaveReopenFlow({
      browser,
      outDir,
      bffBin,
      grpcOwnerBin,
      notesCliBin,
      webDist,
      revision,
    });
  } finally {
    await browser.close();
  }
}
