// Starts the real pieces for one test worker: the static page first, because its origin is what the
// server must allow, then the real server binary. Ports come from the kernel.
import { spawn } from "node:child_process";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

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

function ready(child, errors) {
  return new Promise((resolve, reject) => {
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
      const newline = output.indexOf("\n");
      if (newline !== -1) {
        resolve(JSON.parse(output.slice(0, newline)));
      }
    });
    child.once("exit", (code) =>
      reject(new Error(`the server exited with ${code}: ${errors.text}`)),
    );
  });
}

// Starts a server binary on an ephemeral loopback port for the site's origin, and tells the site where it is. The
// server's stderr is kept, so a test can read what it logged.
async function startServer(binary, site, flags, env) {
  const errors = { text: "" };
  const server = spawn(
    path.resolve(binary),
    ["--addr=127.0.0.1:0", `--allowed-origin=${site.origin}`, "--store=memory", ...flags],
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

// basePath is where the page is served, "/" or a site's path (spec 012 FR-019); the backend is always on its
// own origin.
export async function startStack(basePath) {
  const site = await serve(required("WEB_DIST"), 0, basePath);
  const server = await startServer(required("BFF_BIN"), site, [], process.env);
  return {
    origin: site.origin,
    basePath,
    bffUrl: server.bffUrl,
    log: server.log,
    stopServer: server.kill,
    stop: async () => {
      await server.kill();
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

async function readyBounded(child, errors) {
  const lines = createInterface({ input: child.stdout });
  let timer;
  try {
    return await new Promise((resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error(`single-origin startup timed out: ${errors.text}`)),
        10000,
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
        reject(new Error(`single-origin server exited ${code}: ${errors.text}`)),
      );
    });
  } finally {
    clearTimeout(timer);
    lines.close();
  }
}

async function stopGraceful(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once("exit", () => resolve(true)));
  child.kill("SIGTERM");
  if (await Promise.race([exited, delay(5000, false, { ref: false })])) return;
  child.kill("SIGKILL");
  if (!(await Promise.race([exited, delay(2000, false, { ref: false })]))) {
    throw new Error("single-origin server did not terminate after SIGKILL");
  }
}

// Same-origin production composition: the production binary serving the built production UI
// directly with its verifier pointed at a local signed issuer.
export async function startSameOriginProduction({
  clientId = "single-origin-browser",
  otelEnvironment = "dev",
} = {}) {
  const issuer = await startIssuer(clientId);
  let webRoot;
  let child;
  try {
    const port = await freePort();
    const origin = `http://127.0.0.1:${port}`;
    // Bazel's sandbox represents tree input files with links outside the input directory.
    // Copy the declared built bytes into owned regular files; retain production confinement.
    webRoot = await mkdtemp(path.join(process.env.TEST_TMPDIR, "same-origin-assets-"));
    await cp(path.resolve(required("WEB_DIST_PRODUCTION")), webRoot, {
      recursive: true,
      dereference: true,
    });
    const errors = { text: "" };
    child = spawn(
      path.resolve(required("BFF_PRODUCTION")),
      [
        `--allowed-origin=${origin}`,
        `--web-root=${webRoot}`,
        `--verifier-issuer=${issuer.origin}`,
        `--verifier-audience=${clientId}`,
        `--verifier-jwks-url=${issuer.jwksUrl}`,
        `--signin-client-id=${clientId}`,
        "--store=memory",
      ],
      {
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          PORT: String(port),
          BFF_ADDR: "",
          BFF_OTEL_ENDPOINT: "http://127.0.0.1:1",
          BFF_RELEASE_REVISION: "0000000000000000000000000000000000000000",
          BFF_OTEL_ENVIRONMENT: otelEnvironment,
          BFF_OTEL_SAMPLE_RATIO: "0",
        },
      },
    );
    child.stderr.on("data", (chunk) => {
      errors.text = (errors.text + chunk).slice(-65536);
    });
    const event = await readyBounded(child, errors);
    if (
      event.event !== "ready" ||
      ![`0.0.0.0:${port}`, `[::]:${port}`].includes(event.addr) ||
      event.mode !== "production" ||
      event.identity !== "verified"
    ) {
      throw new Error("unexpected single-origin listener");
    }
    console.log("same-origin PORT listener", event.addr, event.mode, event.identity);
    return {
      origin,
      issuer,
      stop: async () => {
        try {
          await stopGraceful(child);
        } finally {
          try {
            await issuer.close();
          } finally {
            await rm(webRoot, { recursive: true, force: true });
          }
        }
      },
    };
  } catch (error) {
    if (child) await stopGraceful(child);
    await issuer.close();
    if (webRoot) await rm(webRoot, { recursive: true, force: true });
    throw error;
  }
}
