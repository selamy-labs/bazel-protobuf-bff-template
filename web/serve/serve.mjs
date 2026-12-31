// Serves a built page under a base path, its config.json, and proxies allowlisted local development Connect RPCs
// under that same origin. It is for local use and tests: production puts the bundle on the BFF or its own host.
//
//   node serve.mjs --root <dir> --port <port> --base-path <path> --bff-url <url>
import { readFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import path from "node:path";
import { pipeline } from "node:stream";
import { fileURLToPath } from "node:url";

const types = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
};

const CONTENT_SECURITY_POLICY =
  "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const RPC_ROUTES = new Map([
  ["template.notes.v1.NoteService/CreateNote", "/template.notes.v1.NoteService/CreateNote"],
  ["template.notes.v1.NoteService/GetNote", "/template.notes.v1.NoteService/GetNote"],
  [
    "template.auth.v1.SignInService/GetSignInDiscovery",
    "/template.auth.v1.SignInService/GetSignInDiscovery",
  ],
  [
    "template.auth.v1.SignInService/ExchangeSignInCode",
    "/template.auth.v1.SignInService/ExchangeSignInCode",
  ],
]);

const ALLOWED_REQUEST_HEADERS = [
  "accept",
  "accept-encoding",
  "authorization",
  "connect-accept-encoding",
  "connect-content-encoding",
  "connect-protocol-version",
  "connect-timeout-ms",
  "content-length",
  "content-type",
  "origin",
  "traceparent",
  "tracestate",
];

const HOP_BY_HOP_AND_COOKIE_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "set-cookie",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

function securityHeaders() {
  return {
    "Content-Security-Policy": CONTENT_SECURITY_POLICY,
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  };
}

const INVALID_UPSTREAM_MESSAGE =
  "serve: upstream BFF URL must be an http or https URL without credentials";

function isValidUpstreamUrl(parsed) {
  const isHttp = parsed.protocol === "http:" || parsed.protocol === "https:";
  const hasCredentials = parsed.username !== "" || parsed.password !== "";
  const hasExtraParts = parsed.search !== "" || parsed.hash !== "";
  return isHttp && !hasCredentials && !hasExtraParts;
}

function unbracketHost(hostname) {
  if (hostname.startsWith("[") && hostname.endsWith("]")) {
    return hostname.slice(1, -1);
  }
  return hostname;
}

function parseUpstreamUrl(url) {
  if (url === "") {
    return null;
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(INVALID_UPSTREAM_MESSAGE);
  }
  if (!isValidUpstreamUrl(parsed)) {
    throw new Error(INVALID_UPSTREAM_MESSAGE);
  }
  return {
    protocol: parsed.protocol,
    hostname: unbracketHost(parsed.hostname),
    port: parsed.port,
    basePath: parsed.pathname.replace(/\/+$/, ""),
  };
}

function connectionNominatedHeaders(headers) {
  const nominated = new Set();
  const raw = headers.connection;
  if (raw === undefined) {
    return nominated;
  }
  const values = Array.isArray(raw) ? raw : [raw];
  for (const entry of values) {
    for (const token of entry.split(",")) {
      const name = token.trim().toLowerCase();
      if (name !== "") {
        nominated.add(name);
      }
    }
  }
  return nominated;
}

function forwardRequestHeaders(headers) {
  const excluded = connectionNominatedHeaders(headers);
  const out = {};
  for (const name of ALLOWED_REQUEST_HEADERS) {
    if (!excluded.has(name) && headers[name] !== undefined) {
      out[name] = headers[name];
    }
  }
  return out;
}

function copyResponseHeaders(headers) {
  const excluded = connectionNominatedHeaders(headers);
  const out = {};
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (!HOP_BY_HOP_AND_COOKIE_HEADERS.has(lower) && !excluded.has(lower) && value !== undefined) {
      out[name] = value;
    }
  }
  return { ...out, ...securityHeaders() };
}

function formatProxyError(reason) {
  if (reason instanceof Error) {
    const code = "code" in reason && typeof reason.code === "string" ? `${reason.code}: ` : "";
    return `${code}${reason.message}`;
  }
  return String(reason);
}

function sendUnavailable(response, reason) {
  if (reason !== undefined) {
    console.error(`serve: rpc proxy unavailable: ${formatProxyError(reason)}`);
  }
  if (response.destroyed || response.writableEnded || response.closed) {
    return;
  }
  if (response.headersSent) {
    response.destroy();
    return;
  }
  response
    .writeHead(503, { "Content-Type": "application/json", ...securityHeaders() })
    .end(JSON.stringify({ code: "unavailable", message: "unavailable" }));
}

function proxyRpc(request, response, upstream, rpcPath) {
  if (request.method !== "POST") {
    response.writeHead(405, { Allow: "POST", ...securityHeaders() }).end();
    return;
  }
  if (upstream === null) {
    sendUnavailable(response, "upstream BFF URL is not configured");
    return;
  }
  const doRequest = upstream.protocol === "https:" ? httpsRequest : httpRequest;
  const upstreamReq = doRequest(
    {
      protocol: upstream.protocol,
      hostname: upstream.hostname,
      port: upstream.port,
      path: `${upstream.basePath}${rpcPath}`,
      method: "POST",
      agent: false,
      headers: forwardRequestHeaders(request.headers),
    },
    (upstreamRes) => {
      response.writeHead(upstreamRes.statusCode ?? 502, copyResponseHeaders(upstreamRes.headers));
      pipeline(upstreamRes, response, (err) => {
        if (err && !response.destroyed) {
          response.destroy();
        }
      });
    },
  );
  upstreamReq.on("error", (err) => sendUnavailable(response, err));
  response.on("close", () => {
    if (!response.writableEnded) {
      upstreamReq.destroy();
    }
  });
  pipeline(request, upstreamReq, (err) => {
    if (err) {
      sendUnavailable(response, err);
    }
  });
}

async function serveStatic(base, under, response) {
  const file = path.resolve(base, under === "" ? "index.html" : under);
  if (file !== base && !file.startsWith(base + path.sep)) {
    response.writeHead(403).end();
    return;
  }
  try {
    const body = await readFile(file);
    response
      .writeHead(200, {
        "Content-Type": types[path.extname(file)] ?? "application/octet-stream",
        ...securityHeaders(),
      })
      .end(body);
  } catch {
    response.writeHead(404).end();
  }
}

// Keep browser-facing connections open past the BFF's 60 s IdleTimeout so slow CLI steps never
// race Node's 5 s default keep-alive close on a non-idempotent POST.
const SERVER_KEEP_ALIVE_TIMEOUT_MS = 65_000;
const SERVER_HEADERS_TIMEOUT_MS = 66_000;

export async function serve(root, port, basePath, options = {}) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`serve: port must be a whole number from 0 (ephemeral) to 65535, not ${port}`);
  }
  if (typeof basePath !== "string" || !/^\/([a-z0-9-]+\/)*$/.test(basePath)) {
    throw new Error(
      `serve: base path must start and end with a slash, such as / or /site/, not ${basePath}`,
    );
  }
  const config = { bffUrl: basePath === "/" ? "" : basePath.slice(0, -1) };
  let upstream = options.bffUrl !== undefined ? parseUpstreamUrl(options.bffUrl) : null;
  const base = path.resolve(root);
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, "http://localhost");
    if (!url.pathname.startsWith(basePath)) {
      response.writeHead(404).end();
      return;
    }
    const under = url.pathname.slice(basePath.length);
    if (under === "config.json") {
      response
        .writeHead(200, {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
          ...securityHeaders(),
        })
        .end(JSON.stringify(config));
      return;
    }
    const rpcPath = RPC_ROUTES.get(under);
    if (rpcPath !== undefined) {
      proxyRpc(request, response, upstream, rpcPath);
      return;
    }
    await serveStatic(base, under, response);
  });
  server.keepAliveTimeout = SERVER_KEEP_ALIVE_TIMEOUT_MS;
  server.headersTimeout = SERVER_HEADERS_TIMEOUT_MS;
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    basePath,
    keepAliveTimeoutMs: server.keepAliveTimeout,
    setBffUrl: (url) => {
      upstream = parseUpstreamUrl(url);
    },
    // The production page signs in with this issuer as this client (spec 012 FR-016); the dev page ignores it.
    setSignIn: (signIn) => {
      if (signIn === undefined) {
        delete config.signIn;
        return;
      }
      const { issuer, clientId } = signIn;
      config.signIn = { issuer, clientId };
    },
    close: () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const option = (name) => {
    const index = process.argv.indexOf(name);
    return index === -1 ? undefined : process.argv[index + 1];
  };
  const bffUrl = option("--bff-url");
  const site = await serve(
    option("--root"),
    Number(option("--port")),
    option("--base-path"),
    bffUrl !== undefined ? { bffUrl } : {},
  );
  console.log(
    JSON.stringify({
      event: "ready",
      origin: site.origin,
      basePath: site.basePath,
    }),
  );
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => site.close().then(() => process.exit(0)));
  }
}
