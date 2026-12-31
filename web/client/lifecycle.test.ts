/// <reference types="node" />

import assert from "node:assert/strict";
import { test } from "node:test";

import fc from "fast-check";

import { CreateKey, latest, Requests } from "./lifecycle.js";
import { toFailure } from "./errors.js";
import { createNotesClient } from "./transport.js";

/** A promise settled by hand, so that the test decides the order in which calls finish. */
function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

test("slow A, fast B: B is applied, A is cancelled and then ignored", async () => {
  const requests = new Requests();
  const a = deferred<string>();
  const b = deferred<string>();
  const signals: AbortSignal[] = [];
  const started = (value: Promise<string>) => (signal: AbortSignal) => {
    signals.push(signal);
    return value;
  };
  const resultA = latest(requests, started(a.promise));
  const resultB = latest(requests, started(b.promise));
  assert.equal(signals[0]?.aborted, true, "starting B cancels A");
  assert.equal(signals[1]?.aborted, false);
  b.resolve("B");
  assert.deepEqual(await resultB, { ok: true, value: "B" });
  a.resolve("A");
  assert.equal(await resultA, null, "A settled after B and is ignored");
});

test("a rejection of the latest call is reported, one of a superseded call is not", async () => {
  const requests = new Requests();
  const first = deferred<string>();
  const second = deferred<string>();
  const resultFirst = latest(requests, () => first.promise);
  const resultSecond = latest(requests, () => second.promise);
  first.reject(new Error("too late"));
  assert.equal(await resultFirst, null);
  second.reject(new Error("the real failure"));
  const settled = await resultSecond;
  assert.ok(settled !== null && !settled.ok);
  assert.equal((settled.reason as Error).message, "the real failure");
});

test("dispose cancels the request in flight and refuses every later start", async () => {
  const requests = new Requests();
  const pending = deferred<string>();
  let signal: AbortSignal | undefined;
  const result = latest(requests, (s) => {
    signal = s;
    return pending.promise;
  });
  requests.dispose();
  assert.equal(signal?.aborted, true);
  pending.resolve("after unmount");
  assert.equal(await result, null);
  const late = requests.start();
  assert.equal(late.signal.aborted, true, "born cancelled");
  assert.equal(late.current(), false);
  assert.equal(await latest(requests, () => Promise.resolve("never shown")), null);
});

test("cancel with nothing in flight is harmless, and a new start is current", () => {
  const requests = new Requests();
  requests.cancel();
  const attempt = requests.start();
  assert.equal(attempt.current(), true);
  assert.equal(attempt.signal.aborted, false);
  requests.cancel();
  assert.equal(attempt.current(), false);
  assert.equal(attempt.signal.aborted, true);
});

/** A fetch that never answers: it settles only when the request's signal aborts, with the signal's reason. */
function hanging(): { restore: () => void } {
  const original = globalThis.fetch;
  globalThis.fetch = (_input: URL | RequestInfo, init?: RequestInit): Promise<Response> =>
    new Promise((_resolve, reject) => {
      const signal = init?.signal;
      if (signal === null || signal === undefined) {
        reject(new Error("the transport sent no signal"));
        return;
      }
      signal.addEventListener("abort", () => reject(signal.reason as unknown), {
        once: true,
      });
    });
  return {
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

test("through the real transport, the deadline ends a hanging call as a deadline failure", async () => {
  const { restore } = hanging();
  try {
    const client = createNotesClient("http://localhost", () => null, {
      deadlineMs: 20,
    });
    const reason = await client.getNote({ name: "notes/a" }).then(
      () => assert.fail("the call must not succeed"),
      (error: unknown) => error,
    );
    assert.equal(toFailure(reason).kind, "deadline");
  } finally {
    restore();
  }
});

test("through the real transport, cancelling a hanging call is a cancelled failure", async () => {
  const { restore } = hanging();
  try {
    const client = createNotesClient("http://localhost", () => null, {
      deadlineMs: 10_000,
    });
    const requests = new Requests();
    const result = latest(requests, (signal) => client.getNote({ name: "notes/a" }, { signal }));
    const controller = new AbortController();
    const direct = client.getNote({ name: "notes/a" }, { signal: controller.signal }).then(
      () => assert.fail("the call must not succeed"),
      (error: unknown) => toFailure(error).kind,
    );
    requests.cancel();
    controller.abort();
    assert.equal(await result, null, "a cancelled latest call is ignored by its owner");
    assert.equal(await direct, "cancelled", "the same cancellation, seen directly, is named");
  } finally {
    restore();
  }
});

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    map,
    storage: {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => void map.set(key, value),
      removeItem: (key: string) => void map.delete(key),
    },
  };
}

test("CreateKey retains key across retries and simulated reloads scoped to session and payload", async () => {
  let seq = 0;
  const { map, storage } = memoryStorage();
  const keys = new CreateKey({ generate: () => `k-${++seq}`, storage });
  const first = await keys.forPayload("oidc:iss\0cid\0ana", "Shopping", "milk");
  assert.equal(first, "k-1");
  assert.equal(await keys.forPayload("oidc:iss\0cid\0ana", "Shopping", "milk"), "k-1");

  const stored = map.get("notes.create.pending") ?? "";
  assert.notEqual(stored, "");
  assert.equal(stored.includes("Shopping"), false);
  assert.equal(stored.includes("milk"), false);
  assert.equal(stored.includes("ana"), false);

  // Simulated tab reload with fresh CreateKey reading the same storage.
  const afterReload = new CreateKey({ generate: () => `k-${++seq}`, storage });
  assert.equal(await afterReload.forPayload("oidc:iss\0cid\0ana", "Shopping", "milk"), "k-1");

  // Scope or payload change allocates a new key.
  assert.equal(await afterReload.forPayload("oidc:iss\0cid\0bob", "Shopping", "milk"), "k-2");
  assert.equal(await afterReload.forPayload("oidc:iss\0cid\0bob", "Other", "milk"), "k-3");
  assert.equal(await afterReload.forPayload("oidc:iss\0cid\0bob", "Other", "bread"), "k-4");
  afterReload.clear();
  assert.equal(map.has("notes.create.pending"), false);
  assert.equal(await afterReload.forPayload("oidc:iss\0cid\0bob", "Other", "bread"), "k-5");

  // Corrupted or mismatched storage entries are ignored safely.
  map.set("notes.create.pending", "{broken");
  const corrupt = new CreateKey({ generate: () => `k-${++seq}`, storage });
  assert.equal(await corrupt.forPayload("s", "t", "b"), "k-6");
  map.set("notes.create.pending", JSON.stringify({ fingerprint: "other", requestId: 42 }));
  const badShape = new CreateKey({ generate: () => `k-${++seq}`, storage });
  assert.equal(await badShape.forPayload("s", "t", "b"), "k-7");
});

test("CreateKey handles default crypto, throwing storage, and inaccessible sessionStorage", async () => {
  const defaultKeys = new CreateKey({ storage: null });
  const a = await defaultKeys.forPayload("scope", "Title", "Body");
  assert.ok(a !== null);
  assert.match(a, /^[a-f0-9]{32}$/);
  assert.equal(await defaultKeys.forPayload("scope", "Title", "Body"), a);
  defaultKeys.clear();
  const b = await defaultKeys.forPayload("scope", "Title", "Body");
  assert.ok(b !== null);
  assert.match(b, /^[a-f0-9]{32}$/);
  assert.notEqual(b, a);

  const brokenStorage = {
    getItem: () => {
      throw new Error("denied");
    },
    setItem: () => {
      throw new Error("quota");
    },
    removeItem: () => {
      throw new Error("denied");
    },
  };
  let seq = 0;
  const fallback = new CreateKey({
    generate: () => `m-${++seq}`,
    storage: brokenStorage,
  });
  assert.equal(await fallback.forPayload("s", "t", "b"), "m-1");
  assert.equal(await fallback.forPayload("s", "t", "b"), "m-1");
  fallback.clear();
  assert.equal(await fallback.forPayload("s", "t", "b"), "m-2");

  const originalDesc = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    get() {
      throw new Error("SecurityError");
    },
  });
  try {
    const restricted = new CreateKey();
    const id = await restricted.forPayload("s", "t", "b");
    assert.ok(id !== null);
    assert.match(id, /^[a-f0-9]{32}$/);
  } finally {
    if (originalDesc !== undefined) {
      Object.defineProperty(globalThis, "sessionStorage", originalDesc);
    } else {
      delete (globalThis as { sessionStorage?: unknown }).sessionStorage;
    }
  }
});

test("clear() while digest is pending invalidates the in-flight key allocation", async () => {
  let seq = 0;
  const { map, storage } = memoryStorage();
  const pendingDigest = deferred<string>();
  let holdNext = true;
  const keys = new CreateKey({
    generate: () => `g-${++seq}`,
    storage,
    digest: () => {
      if (holdNext) {
        holdNext = false;
        return pendingDigest.promise;
      }
      return Promise.resolve("fp-fresh");
    },
  });

  const firstAttempt = keys.forPayload("ana", "Draft", "body");
  keys.clear();
  pendingDigest.resolve("fp-stale");

  assert.equal(await firstAttempt, null);
  assert.equal(map.has("notes.create.pending"), false);
  assert.equal(await keys.forPayload("ana", "Draft", "body"), "g-1");
});

test("invalidate() cancels in-flight key allocation without erasing already stored keys", async () => {
  let seq = 0;
  const { map, storage } = memoryStorage();
  const heldDigest = deferred<string>();
  let holdNext = false;
  const keys = new CreateKey({
    generate: () => `k-${++seq}`,
    storage,
    digest: (text) => {
      if (holdNext) {
        holdNext = false;
        return heldDigest.promise;
      }
      return Promise.resolve(`fp:${text}`);
    },
  });

  assert.equal(await keys.forPayload("ana", "Saved", "body"), "k-1");
  const savedSnapshot = map.get("notes.create.pending");
  assert.ok(savedSnapshot !== undefined);

  holdNext = true;
  const pendingAttempt = keys.forPayload("ana", "Unsaved", "draft");
  keys.invalidate();
  heldDigest.resolve("fp:stale");

  assert.equal(await pendingAttempt, null);
  assert.equal(map.get("notes.create.pending"), savedSnapshot);

  const reloaded = new CreateKey({
    generate: () => `k-${++seq}`,
    storage,
    digest: (text) => Promise.resolve(`fp:${text}`),
  });
  assert.equal(
    await reloaded.forPayload("ana", "Saved", "body"),
    "k-1",
    "reloading still recovers previously persisted key",
  );
});

test("CreateKey retains an earlier draft key after switching to a second draft", async () => {
  // Arrange
  let seq = 0;
  const { storage } = memoryStorage();
  const keys = new CreateKey({ generate: () => `k-${++seq}`, storage });
  const firstKey = await keys.forPayload("oidc:iss\0cid\0ana", "Draft A", "first body");

  // Act
  await keys.forPayload("oidc:iss\0cid\0ana", "Draft B", "second body");
  const retriedFirstKey = await keys.forPayload("oidc:iss\0cid\0ana", "Draft A", "first body");

  // Assert
  assert.equal(retriedFirstKey, firstKey);
});

test("CreateKey clearEntry removes only the resolved draft and drops storage when empty", async () => {
  // Arrange
  let seq = 0;
  const { map, storage } = memoryStorage();
  const keys = new CreateKey({ generate: () => `k-${++seq}`, storage });
  const first = await keys.acquire("oidc:iss\0cid\0ana", "Draft A", "first");
  const second = await keys.acquire("oidc:iss\0cid\0ana", "Draft B", "second");
  assert.ok(first !== null && second !== null);

  // Act
  keys.clearEntry(second.fingerprint);
  const firstStillRetained = await keys.acquire("oidc:iss\0cid\0ana", "Draft A", "first");
  keys.clearEntry(first.fingerprint);

  // Assert
  assert.deepEqual(
    {
      firstExisted: firstStillRetained?.existed,
      firstId: firstStillRetained?.requestId,
      storageEmpty: !map.has("notes.create.pending"),
    },
    { firstExisted: true, firstId: first.requestId, storageEmpty: true },
  );
});

test("CreateKey bounds stored entries to limit by evicting the oldest entry", async () => {
  // Arrange
  let seq = 0;
  const { storage } = memoryStorage();
  const keys = new CreateKey({
    generate: () => `k-${++seq}`,
    storage,
    limit: 2,
  });
  const oldest = await keys.acquire("scope", "Draft 1", "body 1");
  const middle = await keys.acquire("scope", "Draft 2", "body 2");
  const newest = await keys.acquire("scope", "Draft 3", "body 3");
  assert.ok(oldest !== null && middle !== null && newest !== null);

  // Act
  const reloaded = new CreateKey({
    generate: () => `k-${++seq}`,
    storage,
    limit: 2,
  });
  const middleRetry = await reloaded.acquire("scope", "Draft 2", "body 2");
  const newestRetry = await reloaded.acquire("scope", "Draft 3", "body 3");
  const oldestRetry = await reloaded.acquire("scope", "Draft 1", "body 1");

  // Assert
  assert.deepEqual(
    {
      middleExisted: middleRetry?.existed,
      newestExisted: newestRetry?.existed,
      oldestExisted: oldestRetry?.existed,
    },
    { middleExisted: true, newestExisted: true, oldestExisted: false },
  );
});

test("CreateKey preserves all distinct drafts within capacity and never stores plaintext", async () => {
  // Arrange / Act / Assert
  await fc.assert(
    fc.asyncProperty(
      fc.uniqueArray(
        fc.record({
          title: fc.string({ minLength: 4, maxLength: 10 }).map((s) => `TITLE:${s}`),
          body: fc.string({ minLength: 4, maxLength: 12 }).map((s) => `BODY:${s}`),
        }),
        {
          minLength: 1,
          maxLength: 5,
          selector: (draft) => `${draft.title}\0${draft.body}`,
        },
      ),
      async (drafts) => {
        let seq = 0;
        const { map, storage } = memoryStorage();
        const keys = new CreateKey({
          generate: () => `p-${++seq}`,
          storage,
          limit: 8,
        });
        const assigned: string[] = [];
        for (const draft of drafts) {
          const id = await keys.forPayload("scope-user", draft.title, draft.body);
          assert.ok(id !== null);
          assigned.push(id);
        }
        const raw = map.get("notes.create.pending") ?? "";
        const reloaded = new CreateKey({
          generate: () => `p-${++seq}`,
          storage,
          limit: 8,
        });
        for (const [index, draft] of drafts.entries()) {
          assert.equal(
            await reloaded.forPayload("scope-user", draft.title, draft.body),
            assigned[index],
          );
          assert.equal(raw.includes(draft.title), false);
          assert.equal(raw.includes(draft.body), false);
        }
      },
    ),
    { numRuns: 20, seed: 20261231 },
  );
});
