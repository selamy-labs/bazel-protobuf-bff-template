import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, globalAgent, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { serve } from "./serve.mjs";

async function withRoot(run) {
  const root = await mkdtemp(path.join(process.env.TEST_TMPDIR ?? tmpdir(), "serve-test-"));
  await writeFile(path.join(root, "index.html"), "<!doctype html><div id='root'></div>");
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function startUpstream(handler, host = "127.0.0.1") {
  const server = createServer(handler);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, resolve);
  });
  const port = server.address().port;
  const formattedHost = host.includes(":") ? `[${host}]` : host;
  return {
    origin: `http://${formattedHost}:${port}`,
    close: () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  };
}

test("config.json keeps bffUrl same-origin and HTML + config serve strict self-only CSP", async () => {
  await withRoot(async (root) => {
    const atRoot = await serve(root, 0, "/");
    const underPath = await serve(root, 0, "/app/");
    try {
      atRoot.setBffUrl("http://127.0.0.1:29999");
      underPath.setBffUrl("http://127.0.0.1:29999");

      const rootDoc = await fetch(`${atRoot.origin}/`);
      const rootConfig = await fetch(`${atRoot.origin}/config.json`);
      const subDoc = await fetch(`${underPath.origin}/app/`);
      const subConfig = await fetch(`${underPath.origin}/app/config.json`);

      assert.equal(
        rootDoc.headers.get("content-security-policy")?.includes("connect-src 'self'"),
        true,
      );
      assert.equal(rootDoc.headers.get("content-security-policy")?.includes("29999"), false);
      assert.equal(
        rootConfig.headers.get("content-security-policy")?.includes("connect-src 'self'"),
        true,
      );
      assert.equal(rootConfig.headers.get("content-security-policy")?.includes("29999"), false);
      assert.deepEqual(await rootConfig.json(), { bffUrl: "" });

      assert.equal(
        subDoc.headers.get("content-security-policy")?.includes("connect-src 'self'"),
        true,
      );
      assert.deepEqual(await subConfig.json(), { bffUrl: "/app" });
    } finally {
      await Promise.all([atRoot.close(), underPath.close()]);
    }
  });
});

test("proxies allowlisted Connect RPCs while forwarding allowed headers and stripping cookies", async () => {
  const seen = [];
  const upstream = await startUpstream((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      seen.push({
        method: request.method,
        url: request.url,
        headers: request.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      });
      response
        .writeHead(200, {
          "Content-Type": "application/json",
          "Set-Cookie": "upstream=blocked",
        })
        .end(JSON.stringify({ ok: true }));
    });
  });

  await withRoot(async (root) => {
    const site = await serve(root, 0, "/app/");
    site.setBffUrl(upstream.origin);
    try {
      const notesReply = await fetch(
        `${site.origin}/app/template.notes.v1.NoteService/CreateNote?ignored=1`,
        {
          method: "POST",
          headers: {
            Authorization: "Bearer test-identity.ana",
            "Content-Type": "application/json",
            "Connect-Protocol-Version": "1",
            "Connect-Timeout-Ms": "1500",
            Cookie: "session=must-not-forward",
          },
          body: JSON.stringify({ note: { title: "proxied" } }),
        },
      );
      assert.equal(notesReply.status, 200);
      assert.equal(notesReply.headers.get("set-cookie"), null);
      assert.equal(
        notesReply.headers.get("content-security-policy")?.includes("connect-src 'self'"),
        true,
      );
      assert.deepEqual(await notesReply.json(), { ok: true });

      const signInReply = await fetch(
        `${site.origin}/app/template.auth.v1.SignInService/GetSignInDiscovery`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "Connect-Protocol-Version": "1" },
          body: "{}",
        },
      );
      assert.equal(signInReply.status, 200);
      assert.equal(seen.length, 2);
      assert.equal(seen[0].url, "/template.notes.v1.NoteService/CreateNote");
      assert.equal(seen[0].headers.authorization, "Bearer test-identity.ana");
      assert.equal(seen[0].headers["connect-protocol-version"], "1");
      assert.equal(seen[0].headers["connect-timeout-ms"], "1500");
      assert.equal(seen[0].headers.cookie, undefined);
      assert.equal(seen[1].url, "/template.auth.v1.SignInService/GetSignInDiscovery");
    } finally {
      await Promise.all([site.close(), upstream.close()]);
    }
  });
});

test("rejects unlisted paths and returns 503 unavailable when upstream is missing or unreachable", async () => {
  await withRoot(async (root) => {
    const site = await serve(root, 0, "/");
    try {
      const noUpstream = await fetch(`${site.origin}/template.notes.v1.NoteService/CreateNote`, {
        method: "POST",
        body: "{}",
      });
      assert.equal(noUpstream.status, 503);
      assert.deepEqual(await noUpstream.json(), { code: "unavailable", message: "unavailable" });

      const otherService = await fetch(`${site.origin}/other.v1.Service/Call`, { method: "POST" });
      assert.equal(otherService.status, 404);

      const traversal = await fetch(
        `${site.origin}/template.notes.v1.NoteService/../../etc/passwd`,
      );
      assert.equal(traversal.status, 404);

      // Reserve and close a port so upstream refuses connections cleanly.
      const dead = await startUpstream((_req, res) => res.end());
      const deadOrigin = dead.origin;
      await dead.close();
      site.setBffUrl(deadOrigin);

      const unreachable = await fetch(`${site.origin}/template.notes.v1.NoteService/GetNote`, {
        method: "POST",
        body: "{}",
      });
      assert.equal(unreachable.status, 503);
      assert.deepEqual(await unreachable.json(), { code: "unavailable", message: "unavailable" });
    } finally {
      await site.close();
    }
  });
});

test("setBffUrl validates http(s) scheme and forbids embedded credentials without echoing URL", async () => {
  await withRoot(async (root) => {
    const site = await serve(root, 0, "/");
    try {
      assert.throws(
        () => site.setBffUrl("ftp://127.0.0.1:8080"),
        /upstream BFF URL must be an http or https URL without credentials/,
      );
      assert.throws(
        () => site.setBffUrl("http://user:super-secret-pass@127.0.0.1:8080"),
        (err) => err instanceof Error && !err.message.includes("super-secret-pass"),
      );
      assert.throws(
        () => site.setBffUrl("not a url secret-token"),
        (err) => err instanceof Error && !err.message.includes("secret-token"),
      );
      site.setBffUrl("");
    } finally {
      await site.close();
    }
  });
});

test("rejects non-POST RPC methods and unlisted RPC methods without touching upstream", async () => {
  let upstreamCalls = 0;
  const upstream = await startUpstream((_req, res) => {
    upstreamCalls += 1;
    res.end();
  });
  await withRoot(async (root) => {
    const site = await serve(root, 0, "/app/");
    site.setBffUrl(upstream.origin);
    try {
      const getRpc = await fetch(`${site.origin}/app/template.notes.v1.NoteService/CreateNote`, {
        method: "GET",
      });
      assert.equal(getRpc.status, 405);
      assert.equal(getRpc.headers.get("allow"), "POST");
      assert.equal(
        getRpc.headers.get("content-security-policy")?.includes("connect-src 'self'"),
        true,
      );

      const unlisted = await fetch(`${site.origin}/app/template.notes.v1.NoteService/ListNotes`, {
        method: "POST",
        body: "{}",
      });
      assert.equal(unlisted.status, 404);
      assert.equal(upstreamCalls, 0);
    } finally {
      await Promise.all([site.close(), upstream.close()]);
    }
  });
});

test("aborts browser response promptly when upstream truncates response mid-stream", async () => {
  const upstream = await startUpstream((req, res) => {
    req.resume();
    res.writeHead(200, { "Content-Type": "application/json", "Content-Length": "100" });
    res.write("partial", () => res.socket.destroy());
  });
  await withRoot(async (root) => {
    const site = await serve(root, 0, "/");
    site.setBffUrl(upstream.origin);
    try {
      const reply = await fetch(`${site.origin}/template.notes.v1.NoteService/CreateNote`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(reply.status, 200);
      await assert.rejects(() => reply.text());
    } finally {
      await Promise.all([site.close(), upstream.close()]);
    }
  });
});

test("supports path-prefixed and IPv6 loopback upstream BFF URLs", async () => {
  const seenUrls = [];
  const prefixed = await startUpstream((req, res) => {
    seenUrls.push(req.url);
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: true }));
  });
  const ipv6 = await startUpstream((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ v6: true }));
  }, "::1");
  await withRoot(async (root) => {
    const site = await serve(root, 0, "/");
    try {
      site.setBffUrl(`${prefixed.origin}/api/v1/`);
      const prefixedReply = await fetch(`${site.origin}/template.notes.v1.NoteService/CreateNote`, {
        method: "POST",
        body: "{}",
      });
      assert.equal(prefixedReply.status, 200);
      assert.deepEqual(seenUrls, ["/api/v1/template.notes.v1.NoteService/CreateNote"]);

      site.setBffUrl(ipv6.origin);
      const ipv6Reply = await fetch(`${site.origin}/template.notes.v1.NoteService/GetNote`, {
        method: "POST",
        body: "{}",
      });
      assert.equal(ipv6Reply.status, 200);
      assert.deepEqual(await ipv6Reply.json(), { v6: true });
    } finally {
      await Promise.all([site.close(), prefixed.close(), ipv6.close()]);
    }
  });
});

test("strips headers nominated by Connection in both request and response directions", async () => {
  let seenHeaders = null;
  const upstream = await startUpstream((req, res) => {
    req.resume();
    seenHeaders = req.headers;
    res
      .writeHead(200, {
        "Content-Type": "application/json",
        Connection: "x-hop-secret",
        "x-hop-secret": "top-secret",
      })
      .end(JSON.stringify({ ok: true }));
  });
  await withRoot(async (root) => {
    const site = await serve(root, 0, "/");
    site.setBffUrl(upstream.origin);
    try {
      const reply = await new Promise((resolve, reject) => {
        const req = httpRequest(
          `${site.origin}/template.notes.v1.NoteService/CreateNote`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Connection: "traceparent, x-custom",
              traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-1111111111111111-01",
            },
          },
          (res) => {
            res.resume();
            res.on("end", () => resolve({ status: res.statusCode, headers: res.headers }));
          },
        );
        req.on("error", reject);
        req.end("{}");
      });
      assert.equal(reply.status, 200);
      assert.equal(seenHeaders["content-type"], "application/json");
      assert.equal(seenHeaders.traceparent, undefined);
      assert.equal(
        seenHeaders.connection === undefined ||
          !/traceparent|x-custom/i.test(seenHeaders.connection),
        true,
      );
      assert.equal(
        reply.headers.connection === undefined || !/x-hop-secret/i.test(reply.headers.connection),
        true,
      );
      assert.equal(reply.headers["x-hop-secret"], undefined);
    } finally {
      await Promise.all([site.close(), upstream.close()]);
    }
  });
});

test("serve configures keep-alive above 60s and accepts bffUrl before listening without pooling upstream sockets", async () => {
  // Arrange
  const upstream = await startUpstream((req, res) => {
    req.resume();
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: true }));
  });

  await withRoot(async (root) => {
    const site = await serve(root, 0, "/", { bffUrl: upstream.origin });
    try {
      // Act
      const reply = await fetch(`${site.origin}/template.notes.v1.NoteService/GetNote`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      const body = await reply.json();
      const upstreamPort = new URL(upstream.origin).port;
      const pooledForUpstream = Object.keys(globalAgent.freeSockets).filter((key) =>
        key.includes(`:${upstreamPort}:`),
      );

      // Assert
      assert.equal(reply.status, 200);
      assert.deepEqual(body, { ok: true });
      assert.equal(site.keepAliveTimeoutMs >= 65_000, true);
      assert.deepEqual(pooledForUpstream, []);
    } finally {
      await Promise.all([site.close(), upstream.close()]);
    }
  });
});

test("proxy logs the underlying error on 503 without leaking it in the response body", async () => {
  // Arrange
  const dead = await startUpstream((_req, res) => res.end());
  const deadOrigin = dead.origin;
  await dead.close();
  const logged = [];
  const originalError = console.error;
  console.error = (...args) => logged.push(args.join(" "));

  try {
    await withRoot(async (root) => {
      const site = await serve(root, 0, "/", { bffUrl: deadOrigin });
      try {
        // Act
        const reply = await fetch(`${site.origin}/template.notes.v1.NoteService/GetNote`, {
          method: "POST",
          body: "{}",
        });
        const body = await reply.json();

        // Assert
        assert.equal(reply.status, 503);
        assert.deepEqual(body, { code: "unavailable", message: "unavailable" });
        assert.equal(
          logged.some(
            (line) =>
              line.includes("serve: rpc proxy unavailable:") && line.includes("ECONNREFUSED"),
          ),
          true,
        );
      } finally {
        await site.close();
      }
    });
  } finally {
    console.error = originalError;
  }
});
