/// <reference types="node" />

import assert from "node:assert/strict";
import { test } from "node:test";

import { createNotesClient, createSignInClient } from "./transport.js";

function capturing(): {
  headers: Headers[];
  credentials: Array<RequestCredentials | undefined>;
  calls: () => number;
  restore: () => void;
} {
  const original = globalThis.fetch;
  const headers: Headers[] = [];
  const credentials: Array<RequestCredentials | undefined> = [];
  let count = 0;
  globalThis.fetch = (_input: URL | RequestInfo, init?: RequestInit): Promise<Response> => {
    count += 1;
    headers.push(new Headers(init?.headers));
    credentials.push(init?.credentials);
    return Promise.resolve(
      new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } }),
    );
  };
  return {
    headers,
    credentials,
    calls: () => count,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

async function withLocation(origin: string, run: () => Promise<void> | void): Promise<void> {
  const target = globalThis as { location?: { origin?: string } };
  const hadLocation = Object.prototype.hasOwnProperty.call(target, "location");
  const previous = target.location;
  Object.defineProperty(target, "location", {
    configurable: true,
    writable: true,
    value: { origin },
  });
  try {
    await run();
  } finally {
    if (hadLocation) {
      Object.defineProperty(target, "location", {
        configurable: true,
        writable: true,
        value: previous,
      });
    } else {
      delete target.location;
    }
  }
}

test("a credential becomes the Authorization header and omits cookies", async () => {
  const { headers, credentials, restore } = capturing();
  try {
    await createNotesClient("http://localhost", () => "Bearer token", { deadlineMs: 1000 })
      .getNote({})
      .catch(() => undefined);
    assert.equal(headers.length, 1);
    assert.equal(headers[0]?.get("Authorization"), "Bearer token");
    assert.deepEqual(credentials, ["omit"]);
  } finally {
    restore();
  }
});

test("with no credential, no Authorization header is sent", async () => {
  const { headers, credentials, restore } = capturing();
  try {
    await createNotesClient("http://localhost", () => null, { deadlineMs: 1000 })
      .getNote({})
      .catch(() => undefined);
    assert.equal(headers.length, 1);
    assert.equal(headers[0]?.has("Authorization"), false);
    assert.deepEqual(credentials, ["omit"]);
  } finally {
    restore();
  }
});

test("sign-in client uses Connect transport without Authorization and omits cookies", async () => {
  const { headers, credentials, restore } = capturing();
  try {
    await createSignInClient("http://localhost", { deadlineMs: 1000 })
      .getSignInDiscovery({})
      .catch(() => undefined);
    assert.equal(headers.length, 1);
    assert.equal(headers[0]?.has("Authorization"), false);
    assert.deepEqual(credentials, ["omit"]);
  } finally {
    restore();
  }
});

test("same-origin base URLs succeed when browser location is present", async () => {
  const { calls, restore } = capturing();
  try {
    await withLocation("http://127.0.0.1:3000", async () => {
      for (const baseUrl of ["", "/bazel-protobuf-bff-template", "http://127.0.0.1:3000"]) {
        await createNotesClient(baseUrl, () => null, { deadlineMs: 1000 })
          .getNote({})
          .catch(() => undefined);
        await createSignInClient(baseUrl, { deadlineMs: 1000 })
          .getSignInDiscovery({})
          .catch(() => undefined);
      }
      assert.equal(calls(), 6);
    });
  } finally {
    restore();
  }
});

test("foreign origins, embedded credentials, and opaque origins throw before touching credentials or fetch", async () => {
  const { calls, restore } = capturing();
  try {
    await withLocation("http://127.0.0.1:3000", () => {
      let credentialLookups = 0;
      const readCredential = (): string => {
        credentialLookups += 1;
        return "Bearer leaked";
      };
      for (const bad of [
        "https://evil.example",
        "http://127.0.0.1:9999",
        "//evil.example",
        "http://user:pass@127.0.0.1:3000",
      ]) {
        assert.throws(
          () => createNotesClient(bad, readCredential, { deadlineMs: 1000 }),
          /RPC base URL must stay on page origin/,
        );
        assert.throws(
          () => createSignInClient(bad, { deadlineMs: 1000 }),
          /RPC base URL must stay on page origin/,
        );
      }
      assert.equal(credentialLookups, 0);
      assert.equal(calls(), 0);
    });

    for (const opaque of ["null", "file:///index.html"]) {
      await withLocation(opaque, () => {
        assert.throws(
          () => createNotesClient("", () => "Bearer leaked", { deadlineMs: 1000 }),
          /RPC base URL must stay on page origin/,
        );
        assert.throws(
          () => createSignInClient("", { deadlineMs: 1000 }),
          /RPC base URL must stay on page origin/,
        );
        assert.equal(calls(), 0);
      });
    }
  } finally {
    restore();
  }
});
