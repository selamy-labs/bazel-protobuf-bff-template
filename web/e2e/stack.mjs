// Starts the real pieces for one test worker: the static page first, because its origin is what the
// server must allow, then the real server binary. Ports come from the kernel.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile } from "node:fs/promises";
import path from "node:path";

import { serve } from "../serve/serve.mjs";
import { startIssuer } from "./issuer.mjs";

const required = (name) => {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} is not set; run this through bazel test`);
  }
  return value;
};

const BLOCKED_BROWSER_ENV = [
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "ACTIONS_RUNTIME_TOKEN",
  "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
];

function sanitizedBrowserEnv(browser) {
  const env = { ...process.env };
  for (const key of BLOCKED_BROWSER_ENV) {
    delete env[key];
  }
  return {
    ...env,
    LD_LIBRARY_PATH: path.join(browser, "lib"),
    // Every fontconfig path resolves inside the pinned tree, so host fonts and /etc/fonts are out of reach.
    FONTCONFIG_SYSROOT: path.join(browser, "fontconfig-root"),
    HOME: process.env.TEST_TMPDIR ?? process.env.HOME,
  };
}

export function browserLaunchOptions() {
  if (process.platform !== "linux" || process.arch !== "x64") {
    throw new Error(
      "the pinned browser exists only for Linux x86_64 (specs/005-browser-client research R1)",
    );
  }
  const browser = path.resolve(required("BROWSER_DIR"));
  return {
    executablePath: path.join(browser, "chrome-headless-shell"),
    env: sanitizedBrowserEnv(browser),
  };
}

function ready(child, errors, name = "the server") {
  return new Promise((resolve, reject) => {
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
      const newline = output.indexOf("\n");
      if (newline !== -1) {
        resolve(JSON.parse(output.slice(0, newline)));
      }
    });
    child.once("exit", (code) => reject(new Error(`${name} exited with ${code}: ${errors.text}`)));
  });
}

// Starts a server binary on an ephemeral loopback port for the site's origin, and tells the site where it is. The
// server's stderr is kept, so a test can read what it logged.
async function startServer(binary, site, flags, env, store = ["--store=memory"]) {
  const errors = { text: "" };
  const server = spawn(
    path.resolve(binary),
    ["--addr=127.0.0.1:0", `--allowed-origin=${site.origin}`, ...store, ...flags],
    { stdio: ["ignore", "pipe", "pipe"], env },
  );
  server.stderr.on("data", (chunk) => {
    errors.text += chunk;
  });
  const { addr } = await ready(server, errors);
  const bffUrl = `http://${addr}`;
  site.setBffUrl(bffUrl);
  let stopping;
  return {
    bffUrl,
    log: () => errors.text,
    // Ends the server and waits for it; a server already gone is nothing to wait for.
    kill: () => {
      if (stopping) return stopping;
      server.removeAllListeners("exit");
      if (server.exitCode !== null || server.signalCode !== null) {
        return Promise.resolve();
      }
      stopping = new Promise((resolve) => server.once("exit", resolve));
      server.kill("SIGTERM");
      return stopping;
    },
  };
}

// Ends a child process and waits for it; one already gone is nothing to wait for.
function stopChild(child) {
  child.removeAllListeners("exit");
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGTERM");
  return exited;
}

// The backend behind the server: the stateful fake Notes gRPC owner (//bff/testing/grpcstore/cmd), a process of
// its own on a loopback port, keeping its notes and a JSONL ledger of every call it received in stateDir. It
// accepts only callers presenting token, which only the server holds; the browser never sees it or this port.
// addr is "127.0.0.1:0" for a kernel-chosen port, or the port a restarted backend must take again.
async function startBackend(stateDir, token, addr = "127.0.0.1:0") {
  const errors = { text: "" };
  const child = spawn(
    path.resolve(required("GRPC_OWNER_BIN")),
    [`--addr=${addr}`, `--state-dir=${stateDir}`],
    { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, BFF_CALLER_TOKEN: token } },
  );
  child.stderr.on("data", (chunk) => {
    errors.text += chunk;
  });
  const { addr: bound, endpoint } = await ready(child, errors, "the backend");
  return { addr: bound, endpoint, stop: () => stopChild(child) };
}

// basePath is where the page is served, "/" or a site's path (spec 012 FR-019); the server is always on its
// own origin.
// store is the development server's store flags: memory by default, or the local store over a directory, which
// outlives a restart. restartServer ends the server and starts it again with the same flags on a new port, and
// tells the site; a page reads the new address when it next loads. log holds every run's output.
// backend: "grpc" puts the fake Notes gRPC owner behind the server instead (--store=grpc): the browser talks to the
// server, and only the server talks to the backend, over loopback TCP. stopBackend and restartBackend end it and
// start it again on the same port over the same state; backendCalls reads its ledger.
export async function startStack(basePath, { store, backend } = {}) {
  const site = await serve(required("WEB_DIST"), 0, basePath);
  let owner = null;
  let backendFields = {};
  let serverEnv = process.env;
  if (backend === "grpc") {
    const stateDir = await mkdtemp(
      path.join(process.env.TEST_TMPDIR ?? process.env.TMPDIR ?? "/tmp", "backend-"),
    );
    const token = randomBytes(24).toString("hex");
    owner = await startBackend(stateDir, token);
    store = ["--store=grpc", `--grpc-endpoint=${owner.endpoint}`];
    serverEnv = { ...process.env, BFF_GRPC_TOKEN: token };
    backendFields = {
      get backendAddr() {
        return owner.addr;
      },
      stopBackend: () => owner.stop(),
      restartBackend: async () => {
        await owner.stop();
        owner = await startBackend(stateDir, token, owner.addr);
      },
      backendCalls: async () =>
        (await readFile(path.join(stateDir, "grpc-requests.jsonl"), "utf8"))
          .split("\n")
          .filter((line) => line.trim() !== "")
          .map((line) => JSON.parse(line)),
    };
  } else if (backend !== undefined) {
    throw new Error(`unknown backend ${backend}`);
  }
  const start = () => startServer(required("BFF_BIN"), site, [], serverEnv, store);
  let server = await start();
  const earlier = [];
  return {
    ...backendFields,
    origin: site.origin,
    basePath,
    get bffUrl() {
      return server.bffUrl;
    },
    log: () => [...earlier, server.log()].join(""),
    stopServer: () => server.kill(),
    restartServer: async () => {
      await server.kill();
      earlier.push(server.log());
      server = await start();
    },
    stop: async () => {
      await server.kill();
      await owner?.stop();
      await site.close();
    },
  };
}

// The hosted shape with the sign-in (spec 012 FR-016, T014): the production bundle under the base path, a local
// issuer, and the production server with its verifier pointed at that issuer's key set. The client id the page
// signs in as is the audience the server accepts: one value, as the hosted inputs declare it once.
export async function startProductionStack(basePath) {
  const clientId = "bff-hosted-example";
  const issuer = await startIssuer(clientId);
  const site = await serve(required("WEB_DIST_PRODUCTION"), 0, basePath);
  const server = await startServer(
    required("BFF_PRODUCTION"),
    site,
    [
      `--verifier-issuer=${issuer.origin}`,
      `--verifier-audience=${clientId}`,
      `--verifier-jwks-url=${issuer.jwksUrl}`,
      `--signin-client-id=${clientId}`,
    ],
    {
      ...process.env,
      BFF_OTEL_ENDPOINT: "http://127.0.0.1:1",
      BFF_RELEASE_REVISION: "0000000000000000000000000000000000000000",
      BFF_OTEL_ENVIRONMENT: "dev",
      BFF_OTEL_SAMPLE_RATIO: "0",
    },
  );
  site.setSignIn({ issuer: issuer.origin, clientId });
  return {
    origin: site.origin,
    basePath,
    bffUrl: server.bffUrl,
    issuer,
    configureSignIn: (value) => site.setSignIn(value),
    log: server.log,
    stop: async () => {
      await server.kill();
      await site.close();
      await issuer.close();
    },
  };
}
