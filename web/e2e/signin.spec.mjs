// The hosted journey with the sign-in, locally (spec 012 FR-016, FR-021, T014): the production bundle under the
// example's base path, the production server with its verifier pointed at a local issuer, and the page signing in
// through the issuer's own page. What is proven here is the protocol between the page, the issuer and the server;
// the live site against a real issuer is T017's.
import { test as base, expect } from "@playwright/test";

import { buildTokenClaims } from "./issuer.mjs";
import { startProductionStack } from "./stack.mjs";

const basePath = "/bazel-protobuf-bff-template/";
const refused = "Authentication is required.";

const test = base.extend({
  stack: [
    async ({}, use) => {
      const stack = await startProductionStack(basePath);
      await use(stack);
      await stack.stop();
    },
    { scope: "worker" },
  ],
  notes: async ({ page, stack }, use) => {
    stack.configureSignIn({
      issuer: stack.issuer.origin,
      clientId: "bff-hosted-example",
    });
    await page.goto(stack.origin + basePath);
    await expect(page.getByTestId("sign-in")).toBeVisible();
    await use(page);
  },
});

async function createNote(page, title, body = "") {
  await page.getByLabel("Title").fill(title);
  await page.getByLabel("Body").fill(body);
  await page.getByRole("button", { name: "Create note" }).click();
}

// Through the issuer's page and back: the browser leaves the site and returns to the page's own address.
async function signIn(page, stack, subject = "ana") {
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL((url) => url.origin === stack.issuer.origin);
  await page.getByLabel("Continue as").fill(subject);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.waitForURL((url) => url.origin === stack.origin);
  await expect(page.getByTestId("signed-in")).toHaveText(`Signed in as ${subject}`);
}

const rpc = (stack, method) => `${stack.bffUrl}/template.notes.v1.NoteService/${method}`;

base(
  "issuer mints positive TTL tokens with at least ttlSeconds remaining across sub-second offsets",
  () => {
    // Arrange
    const baseSec = 1_700_000_000;
    const offsetsMs = [0, 1, 250, 500, 750, 999];
    const ttls = [1, 2, 5, 30, 3600];
    const violations = [];

    // Act
    for (const ttl of ttls) {
      for (const offsetMs of offsetsMs) {
        const nowMs = baseSec * 1000 + offsetMs;
        const claims = buildTokenClaims("http://127.0.0.1:1", "client-a", ttl, nowMs, {
          sub: "ana",
        });
        const remainingMs = claims.exp * 1000 - nowMs;
        if (claims.iat * 1000 > nowMs || remainingMs < ttl * 1000) {
          violations.push({ ttl, offsetMs, iat: claims.iat, exp: claims.exp, remainingMs });
        }
      }
    }

    // Assert
    expect(violations).toEqual([]);
  },
);

test("the production page offers the sign-in and carries no test identity", async ({ notes }) => {
  await expect(notes.getByRole("status")).toHaveText("Not signed in.");
  await expect(notes.getByRole("button", { name: "Sign in" })).toBeVisible();
  await expect(notes.getByTestId("test-identity")).toHaveCount(0);
  await expect(notes.getByText("Sign-in is not configured")).toHaveCount(0);
});

test("before the sign-in, a call is refused by the server", async ({ notes }) => {
  await createNote(notes, "too early");
  await expect(notes.getByRole("alert")).toHaveText(refused);
});

test("the sign-in yields a verified identity, and the calls carry it", async ({ notes, stack }) => {
  await signIn(notes, stack, "ana");
  expect(new URL(notes.url()).pathname).toBe(basePath);
  expect(new URL(notes.url()).search).toBe("");
  const [request] = await Promise.all([
    notes.waitForRequest((r) => r.url().endsWith("/CreateNote")),
    createNote(notes, "verified", "by the issuer's key"),
  ]);
  const authorization = request.headers()["authorization"];
  expect(authorization).toBe(`Bearer ${stack.issuer.issued.at(-1)}`);
  expect((await request.response()).status()).toBe(200);
  await expect(notes.getByTestId("note-body")).toHaveText("by the issuer's key");
  const name = await notes.getByTestId("note-name").textContent();
  await notes.getByLabel("Name").fill(name);
  await notes.getByRole("button", { name: "Open note" }).click();
  await expect(notes.getByRole("heading", { name: "verified" })).toBeVisible();
  // Another verified identity does not see it: the owner is the token's subject.
  await notes.getByRole("button", { name: "Sign out" }).click();
  await signIn(notes, stack, "bob");
  await notes.getByLabel("Name").fill(name);
  await notes.getByRole("button", { name: "Open note" }).click();
  await expect(notes.getByRole("alert")).toHaveText("Not found.");
});

test("a reload keeps the session in this tab, and signing out forgets it", async ({
  notes,
  stack,
}) => {
  await signIn(notes, stack, "ana");
  await notes.reload();
  await expect(notes.getByTestId("signed-in")).toHaveText("Signed in as ana");
  await notes.getByRole("button", { name: "Sign out" }).click();
  await expect(notes.getByRole("status")).toHaveText("Not signed in.");
  const [request] = await Promise.all([
    notes.waitForRequest((r) => r.url().endsWith("/CreateNote")),
    createNote(notes, "after the sign-out"),
  ]);
  expect(request.headers()["authorization"]).toBeUndefined();
  await expect(notes.getByRole("alert")).toHaveText(refused);
  await notes.reload();
  await expect(notes.getByRole("status")).toHaveText("Not signed in.");
});

test("a declined sign-in is reported, and no credential is kept", async ({ notes, stack }) => {
  await notes.getByRole("button", { name: "Sign in" }).click();
  await notes.waitForURL((url) => url.origin === stack.issuer.origin);
  await notes.getByRole("button", { name: "Decline" }).click();
  await notes.waitForURL((url) => url.origin === stack.origin);
  await expect(notes.getByRole("alert")).toHaveText("Sign-in was declined.");
  expect(new URL(notes.url()).search).toBe("");
  await expect(notes.getByRole("button", { name: "Sign in" })).toBeVisible();
  await createNote(notes, "still refused");
  await expect(notes.getByRole("alert").last()).toHaveText(refused);
});

test("a deep link carrying another tab's answer is refused", async ({ page, stack }) => {
  await page.goto(`${stack.origin}${basePath}?code=stolen&state=elsewhere`);
  await expect(page.getByRole("alert")).toHaveText(
    "This sign-in did not start in this tab. Try again.",
  );
  expect(new URL(page.url()).search).toBe("");
  expect(new URL(page.url()).pathname).toBe(basePath);
});

test("an ended session is forgotten, and the page says so", async ({ notes, stack }) => {
  await notes.addInitScript(() => {
    const realNow = Date.now.bind(Date);
    window.__clockOffsetMs = 0;
    Date.now = () => realNow() + window.__clockOffsetMs;
  });

  stack.issuer.ttlSeconds = 30;
  try {
    await signIn(notes, stack, "ana");
  } finally {
    stack.issuer.ttlSeconds = 3600;
  }
  let abortFirst = true;
  await notes.route("**/template.notes.v1.NoteService/CreateNote", async (route) => {
    if (abortFirst) {
      abortFirst = false;
      await route.abort("failed");
      return;
    }
    await route.continue();
  });
  await createNote(notes, "before expiry", "secret draft");
  await expect(notes.getByTestId("failure")).toHaveText("The service is unavailable. Try again.");
  expect(await notes.evaluate(() => sessionStorage.getItem("notes.create.pending"))).not.toBeNull();
  await notes.getByLabel("Name").fill("notes/old");

  await notes.evaluate(() => {
    const session = JSON.parse(sessionStorage.getItem("signin.session") ?? "null");
    if (!session) {
      throw new Error("expected active signin.session before advancing expiry");
    }
    window.__clockOffsetMs += Math.max(0, session.expiresAt - Date.now()) + 1000;
  });

  await expect(notes.getByRole("status")).toHaveText("Not signed in.", { timeout: 10000 });
  await expect(notes.getByLabel("Title")).toHaveValue("");
  await expect(notes.getByLabel("Body")).toHaveValue("");
  await expect(notes.getByLabel("Name")).toHaveValue("");
  await expect(notes.getByTestId("failure")).toHaveCount(0);
  const pendingAfterExpiry = await notes.evaluate(() =>
    sessionStorage.getItem("notes.create.pending"),
  );
  expect(pendingAfterExpiry).not.toBeNull();
  expect(pendingAfterExpiry).not.toContain("before expiry");
  expect(pendingAfterExpiry).not.toContain("secret draft");

  const [request] = await Promise.all([
    notes.waitForRequest((r) => r.url().endsWith("/CreateNote")),
    createNote(notes, "too late", "signed out send"),
  ]);
  expect(request.headers()["authorization"]).toBeUndefined();
  expect(request.postDataJSON()?.requestId ?? "").toBe("");
  await expect(notes.getByRole("alert")).toHaveText(refused);
  await expect(notes.getByRole("status")).toHaveText("Not signed in.");
});

test("the server refuses the development identity and a token for another audience", async ({
  stack,
  request,
}) => {
  const call = (authorization) =>
    request.post(rpc(stack, "CreateNote"), {
      headers: {
        Authorization: authorization,
        "Content-Type": "application/json",
      },
      data: { note: { title: "refused" } },
    });
  const development = await call("Bearer test-identity.ana");
  expect(development.status()).toBe(401);
  expect((await development.json()).code).toBe("unauthenticated");
  const elsewhere = await call(`Bearer ${stack.issuer.mint({ sub: "ana", aud: "someone-else" })}`);
  expect(elsewhere.status()).toBe(401);
  const unsigned = await call(`Bearer ${stack.issuer.issued.at(-1)}x`);
  expect(unsigned.status()).toBe(401);
  const verified = await call(`Bearer ${stack.issuer.mint({ sub: "ana" })}`);
  expect(verified.status()).toBe(200);
});

test("the backend's log carries no token and no subject", async ({ notes, stack }) => {
  await signIn(notes, stack, "ana");
  await createNote(notes, "logged");
  await expect(notes.getByTestId("note")).toBeVisible();
  const log = stack.log();
  expect(log).not.toContain("Bearer ");
  for (const token of stack.issuer.issued) {
    expect(log).not.toContain(token.split(".")[2]);
  }
  expect(log).not.toMatch(/"subject"|"owner"/);
});

test("removing sign-in configuration prevents reuse of a stored credential", async ({
  notes,
  stack,
}) => {
  await signIn(notes, stack, "ana");
  stack.configureSignIn(undefined);
  await notes.reload();
  await expect(notes.getByText("Sign-in is not configured in this build.")).toBeVisible();
  const [request] = await Promise.all([
    notes.waitForRequest((r) => r.url().endsWith("/CreateNote")),
    createNote(notes, "no old credential"),
  ]);
  expect(request.headers()["authorization"]).toBeUndefined();
  await expect(notes.getByRole("alert")).toHaveText(refused);
});

test("changing the client invalidates an earlier session", async ({ notes, stack }) => {
  await signIn(notes, stack, "ana");
  stack.configureSignIn({
    issuer: stack.issuer.origin,
    clientId: "another-client",
  });
  await notes.reload();
  await expect(notes.getByRole("status")).toHaveText("Not signed in.");
  const [request] = await Promise.all([
    notes.waitForRequest((r) => r.url().endsWith("/CreateNote")),
    createNote(notes, "no reused client credential"),
  ]);
  expect(request.headers()["authorization"]).toBeUndefined();
});

test("a failed callback clears a session acquired earlier", async ({ notes, stack }) => {
  await signIn(notes, stack, "ana");
  await notes.goto(`${stack.origin}${basePath}?error=access_denied`);
  await expect(notes.getByRole("alert")).toHaveText("Sign-in was declined.");
  const [request] = await Promise.all([
    notes.waitForRequest((r) => r.url().endsWith("/CreateNote")),
    createNote(notes, "failed callback"),
  ]);
  expect(request.headers()["authorization"]).toBeUndefined();
});

test("cross-origin sign-in uses only BFF Connect RPCs and blocks direct issuer fetch", async ({
  page,
  stack,
}) => {
  stack.configureSignIn({ issuer: stack.issuer.origin, clientId: "bff-hosted-example" });
  const fetches = [];
  page.on("request", (r) => {
    if (r.resourceType() === "fetch" || r.resourceType() === "xhr") fetches.push(r.url());
  });
  const doc = await page.goto(stack.origin + basePath);
  const csp = doc?.headers()["content-security-policy"] ?? "";
  expect(csp).toContain("connect-src 'self'");
  expect(csp).not.toContain(stack.bffUrl);
  await signIn(page, stack, "ana");
  expect(fetches.filter((u) => new URL(u).origin !== stack.origin)).toEqual([]);
  expect(fetches).toContain(
    `${stack.origin}${basePath}template.auth.v1.SignInService/GetSignInDiscovery`,
  );
  expect(fetches).toContain(
    `${stack.origin}${basePath}template.auth.v1.SignInService/ExchangeSignInCode`,
  );
  for (const blockedUrl of [
    `${stack.issuer.origin}/.well-known/openid-configuration`,
    `${stack.bffUrl}/template.notes.v1.NoteService/GetNote`,
  ]) {
    expect(
      await page.evaluate(
        (u) =>
          fetch(u).then(
            () => false,
            () => true,
          ),
        blockedUrl,
      ),
    ).toBe(true);
  }
});

test("expiry while digest is pending invalidates the in-flight create", async ({
  notes,
  stack,
}) => {
  await notes.addInitScript(() => {
    const realNow = Date.now.bind(Date);
    window.__clockOffsetMs = 0;
    Date.now = () => realNow() + window.__clockOffsetMs;
    const subtle = window.crypto?.subtle;
    if (!subtle) {
      return;
    }
    const origDigest = subtle.digest.bind(subtle);
    window.__holdNextDigest = false;
    window.__digestHeld = false;
    window.__releaseHeldDigest = null;
    subtle.digest = async (algorithm, data) => {
      if (window.__holdNextDigest) {
        window.__holdNextDigest = false;
        window.__digestHeld = true;
        await new Promise((resolve) => {
          window.__releaseHeldDigest = () => {
            window.__digestHeld = false;
            resolve();
          };
        });
      }
      return origDigest(algorithm, data);
    };
  });

  stack.issuer.ttlSeconds = 30;
  try {
    await signIn(notes, stack, "ana");
  } finally {
    stack.issuer.ttlSeconds = 3600;
  }

  let createRequests = 0;
  notes.on("request", (request) => {
    if (request.url().endsWith("/CreateNote")) {
      createRequests += 1;
    }
  });

  await notes.evaluate(() => {
    window.__holdNextDigest = true;
  });
  await createNote(notes, "Expires mid-digest", "must cancel");
  await notes.waitForFunction(() => window.__digestHeld === true);

  await notes.evaluate(() => {
    const session = JSON.parse(sessionStorage.getItem("signin.session") ?? "null");
    if (!session) {
      throw new Error("expected active signin.session before advancing expiry");
    }
    window.__clockOffsetMs += Math.max(0, session.expiresAt - Date.now()) + 1000;
  });

  await expect(notes.getByRole("status")).toHaveText("Not signed in.", { timeout: 10000 });
  await notes.evaluate(() => window.__releaseHeldDigest?.());
  await notes.waitForTimeout(100);

  expect(createRequests).toBe(0);
  await expect(notes.getByLabel("Title")).toHaveValue("");
  await expect(notes.getByLabel("Body")).toHaveValue("");
  expect(await notes.evaluate(() => sessionStorage.getItem("notes.create.pending"))).toBeNull();
});

test("sleep and wake clear expired session drafts and pending key", async ({ notes, stack }) => {
  await notes.addInitScript(() => {
    const realNow = Date.now.bind(Date);
    window.__fixedNow = null;
    Date.now = () => window.__fixedNow ?? realNow();
  });

  stack.issuer.ttlSeconds = 30;
  try {
    await signIn(notes, stack, "ana");
  } finally {
    stack.issuer.ttlSeconds = 3600;
  }

  let abortFirst = true;
  await notes.route("**/template.notes.v1.NoteService/CreateNote", async (route) => {
    if (abortFirst) {
      abortFirst = false;
      await route.abort("failed");
      return;
    }
    await route.continue();
  });

  await createNote(notes, "before sleep", "private draft");
  await expect(notes.getByTestId("failure")).toHaveText("The service is unavailable. Try again.");
  expect(await notes.evaluate(() => sessionStorage.getItem("notes.create.pending"))).not.toBeNull();
  await notes.getByLabel("Name").fill("notes/sleep");

  // Wake via visibilitychange clears the expired session, fields, and retained key.
  await notes.evaluate(() => {
    const session = JSON.parse(sessionStorage.getItem("signin.session") ?? "null");
    window.__fixedNow = session.expiresAt + 1000;
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible",
    });
    document.dispatchEvent(new Event("visibilitychange"));
  });

  await expect(notes.getByRole("status")).toHaveText("Not signed in.");
  await expect(notes.getByLabel("Title")).toHaveValue("");
  await expect(notes.getByLabel("Body")).toHaveValue("");
  await expect(notes.getByLabel("Name")).toHaveValue("");
  await expect(notes.getByTestId("failure")).toHaveCount(0);
  const pendingAfterWake = await notes.evaluate(() =>
    sessionStorage.getItem("notes.create.pending"),
  );
  expect(pendingAfterWake).not.toBeNull();
  expect(pendingAfterWake).not.toContain("before sleep");
  expect(pendingAfterWake).not.toContain("private draft");

  // Wake via window focus also clears an expired session and draft.
  await notes.reload();
  stack.issuer.ttlSeconds = 30;
  try {
    await signIn(notes, stack, "ana");
  } finally {
    stack.issuer.ttlSeconds = 3600;
  }
  await notes.getByLabel("Title").fill("focus wake draft");
  await notes.evaluate(() => {
    const session = JSON.parse(sessionStorage.getItem("signin.session") ?? "null");
    window.__fixedNow = session.expiresAt + 1000;
    window.dispatchEvent(new Event("focus"));
  });
  await expect(notes.getByRole("status")).toHaveText("Not signed in.");
  await expect(notes.getByLabel("Title")).toHaveValue("");
});

test("exact-deadline expiry stops CreateNote and GetNote at credential check and clears fields", async ({
  notes,
  stack,
}) => {
  let createCalls = 0;
  let openCalls = 0;
  notes.on("request", (request) => {
    if (request.url().endsWith("/CreateNote")) {
      createCalls += 1;
    }
    if (request.url().endsWith("/GetNote")) {
      openCalls += 1;
    }
  });

  stack.issuer.ttlSeconds = 30;
  try {
    await signIn(notes, stack, "ana");
  } finally {
    stack.issuer.ttlSeconds = 3600;
  }

  await notes.getByLabel("Title").fill("at deadline");
  await notes.getByLabel("Body").fill("private text");
  await notes.getByLabel("Name").fill("notes/deadline");
  const createExpiresAt = await notes.evaluate(
    () => JSON.parse(sessionStorage.getItem("signin.session") ?? "null")?.expiresAt,
  );
  expect(typeof createExpiresAt).toBe("number");
  await notes.clock.pauseAt(Date.now());
  await notes.clock.setSystemTime(createExpiresAt);
  await expect(notes.getByTestId("signed-in")).toHaveText("Signed in as ana");
  await notes.getByRole("button", { name: "Create note" }).click();

  await expect(notes.getByRole("alert")).toHaveText(refused);
  await expect(notes.getByRole("status")).toHaveText("Not signed in.");
  expect(createCalls).toBe(0);
  await expect(notes.getByLabel("Title")).toHaveValue("");
  await expect(notes.getByLabel("Body")).toHaveValue("");
  await expect(notes.getByLabel("Name")).toHaveValue("");
  expect(await notes.evaluate(() => sessionStorage.getItem("notes.create.pending"))).toBeNull();

  await notes.clock.setSystemTime(Date.now());
  await notes.reload();
  stack.issuer.ttlSeconds = 30;
  try {
    await signIn(notes, stack, "ana");
  } finally {
    stack.issuer.ttlSeconds = 3600;
  }

  await notes.getByLabel("Name").fill("notes/deadline-open");
  const openExpiresAt = await notes.evaluate(
    () => JSON.parse(sessionStorage.getItem("signin.session") ?? "null")?.expiresAt,
  );
  expect(typeof openExpiresAt).toBe("number");
  await notes.clock.setSystemTime(openExpiresAt);
  await expect(notes.getByTestId("signed-in")).toHaveText("Signed in as ana");
  await notes.getByRole("button", { name: "Open note" }).click();

  await expect(notes.getByRole("alert")).toHaveText(refused);
  await expect(notes.getByRole("status")).toHaveText("Not signed in.");
  expect(openCalls).toBe(0);
  await expect(notes.getByLabel("Name")).toHaveValue("");
});

test("session expiry during an in-flight save warns and retains the retry key; explicit sign-out clears it", async ({
  notes,
  stack,
}) => {
  const seenRequestIds = [];
  let holdNext = false;
  let savedName = "";
  let markSaved = null;
  let releaseReply = null;

  await notes.route("**/template.notes.v1.NoteService/CreateNote", async (route) => {
    const payload = route.request().postDataJSON();
    seenRequestIds.push(payload?.requestId ?? "");
    if (!holdNext) {
      await route.continue();
      return;
    }
    holdNext = false;
    const response = await route.fetch();
    expect(response.status()).toBe(200);
    const bodyText = await response.text();
    savedName = JSON.parse(bodyText)?.note?.name ?? "";
    const gate = new Promise((resolve) => {
      releaseReply = resolve;
    });
    markSaved?.();
    await gate;
    try {
      await route.fulfill({
        status: response.status(),
        headers: response.headers(),
        body: bodyText,
      });
    } catch {
      // Request was already aborted by session change on the page.
    }
  });

  // Part 1: session expiry mid-save warns and retains the idempotency key for the same user and text.
  stack.issuer.ttlSeconds = 30;
  try {
    await signIn(notes, stack, "ana");
  } finally {
    stack.issuer.ttlSeconds = 3600;
  }

  let savedPromise = new Promise((resolve) => {
    markSaved = resolve;
  });
  await notes.clock.pauseAt(Date.now());
  holdNext = true;
  await createNote(notes, "Expired mid-save", "must recover without duplicating");
  await savedPromise;
  expect(savedName).toMatch(/^notes\//);

  const expiresAt = await notes.evaluate(
    () => JSON.parse(sessionStorage.getItem("signin.session") ?? "null")?.expiresAt,
  );
  expect(typeof expiresAt).toBe("number");
  await notes.clock.setSystemTime(expiresAt + 1000);
  await notes.evaluate(() => {
    window.dispatchEvent(new Event("focus"));
  });

  await expect(notes.getByTestId("sign-in").getByRole("status")).toHaveText("Not signed in.", {
    timeout: 6000,
  });
  await expect(notes.getByTestId("failure")).toHaveText(
    "Your session ended before the answer arrived. The note may have been saved.",
  );
  await expect(notes.getByLabel("Title")).toHaveValue("");
  await expect(notes.getByLabel("Body")).toHaveValue("");
  await expect(notes.getByLabel("Name")).toHaveValue("");

  const stored = await notes.evaluate(() => sessionStorage.getItem("notes.create.pending"));
  expect(stored).not.toBeNull();
  expect(stored).not.toContain("Expired mid-save");
  expect(stored).not.toContain("must recover without duplicating");

  releaseReply?.();
  await notes.clock.setSystemTime(Date.now());
  await notes.waitForTimeout(100);
  await expect(notes.getByTestId("note")).toHaveCount(0);
  await expect(notes.getByTestId("failure")).toHaveText(
    "Your session ended before the answer arrived. The note may have been saved.",
  );

  await signIn(notes, stack, "ana");
  await createNote(notes, "Expired mid-save", "must recover without duplicating");
  await expect(notes.getByTestId("note-name")).toHaveText(savedName);
  expect(seenRequestIds[0]).toMatch(/^[a-f0-9]{32}$/);
  expect(seenRequestIds[1]).toBe(seenRequestIds[0]);
  expect(await notes.evaluate(() => sessionStorage.getItem("notes.create.pending"))).toBeNull();

  // Part 2: explicit sign-out mid-save clears the retained retry key.
  savedPromise = new Promise((resolve) => {
    markSaved = resolve;
  });
  holdNext = true;
  await createNote(notes, "Signed out mid-save", "must clear pending key");
  await savedPromise;

  await notes.getByRole("button", { name: "Sign out" }).click();
  await expect(notes.getByTestId("sign-in").getByRole("status")).toHaveText("Not signed in.");
  await expect(notes.getByTestId("failure")).toHaveCount(0);
  await expect(notes.getByLabel("Title")).toHaveValue("");
  await expect(notes.getByLabel("Body")).toHaveValue("");
  await expect(notes.getByLabel("Name")).toHaveValue("");
  expect(await notes.evaluate(() => sessionStorage.getItem("notes.create.pending"))).toBeNull();

  releaseReply?.();
  await notes.waitForTimeout(100);
  await expect(notes.getByTestId("note")).toHaveCount(0);

  await signIn(notes, stack, "ana");
  await createNote(notes, "Signed out mid-save", "must clear pending key");
  await expect(notes.getByTestId("note")).toBeVisible();
  expect(seenRequestIds[3]).toMatch(/^[a-f0-9]{32}$/);
  expect(seenRequestIds[3]).not.toBe(seenRequestIds[2]);
});

test("backward clock step during expiry check still clears the session when it expires", async ({
  notes,
  stack,
}) => {
  // Arrange
  await notes.addInitScript(() => {
    const realNow = Date.now.bind(Date);
    window.__clockMode = "normal";
    window.__clockOffsetMs = 0;
    window.__rollbackStepDone = false;
    Date.now = () => {
      if (window.__clockMode === "rollback") {
        const raw = sessionStorage.getItem("signin.session");
        const session = raw ? JSON.parse(raw) : null;
        if (session) {
          if (!window.__rollbackStepDone) {
            window.__rollbackStepDone = true;
            return session.expiresAt + 10;
          }
          window.__clockMode = "after-rollback";
          return session.expiresAt - 100;
        }
      }
      if (window.__clockMode === "after-rollback") {
        const raw = sessionStorage.getItem("signin.session");
        const session = raw ? JSON.parse(raw) : null;
        if (session) {
          return session.expiresAt + 1000;
        }
      }
      return realNow() + window.__clockOffsetMs;
    };
  });

  stack.issuer.ttlSeconds = 30;
  try {
    await signIn(notes, stack, "ana");
  } finally {
    stack.issuer.ttlSeconds = 3600;
  }

  // Act: trigger a check where the first Date.now() sees expiry and a second read would step backward.
  await notes.evaluate(() => {
    window.__clockMode = "rollback";
    window.dispatchEvent(new Event("focus"));
  });

  // Assert: the session transitions to signed-out instead of stranding the expiry timer.
  await expect(notes.getByRole("status")).toHaveText("Not signed in.", { timeout: 4000 });
});

test("session expiry after a timed-out save retains the retry key and avoids duplicating the note", async ({
  notes,
  stack,
}) => {
  // Arrange
  await notes.addInitScript(() => {
    const realNow = Date.now.bind(Date);
    window.__fixedNow = null;
    Date.now = () => window.__fixedNow ?? realNow();
  });

  const seenRequestIds = [];
  let dropFirstReply = true;
  let savedName = "";
  await notes.route("**/template.notes.v1.NoteService/CreateNote", async (route) => {
    const payload = route.request().postDataJSON();
    seenRequestIds.push(payload?.requestId ?? "");
    if (!dropFirstReply) {
      await route.continue();
      return;
    }
    dropFirstReply = false;
    const response = await route.fetch();
    expect(response.status()).toBe(200);
    const bodyText = await response.text();
    savedName = JSON.parse(bodyText)?.note?.name ?? "";
    await route.abort("timedout");
  });

  stack.issuer.ttlSeconds = 30;
  try {
    await signIn(notes, stack, "ana");
  } finally {
    stack.issuer.ttlSeconds = 3600;
  }

  // Act: save persists on BFF but reply is lost (createInFlight returns to false), then session expires, then user signs back in and retries.
  await createNote(notes, "Timed out then expired", "must not duplicate");
  await expect(notes.getByTestId("failure")).toHaveText("The service is unavailable. Try again.");
  expect(savedName).toMatch(/^notes\//);

  await notes.evaluate(() => {
    const session = JSON.parse(sessionStorage.getItem("signin.session") ?? "null");
    window.__fixedNow = session.expiresAt + 1000;
    window.dispatchEvent(new Event("focus"));
  });
  await expect(notes.getByTestId("sign-in").getByRole("status")).toHaveText("Not signed in.");
  await expect(notes.getByLabel("Title")).toHaveValue("");
  await expect(notes.getByLabel("Body")).toHaveValue("");

  await notes.evaluate(() => {
    window.__fixedNow = null;
  });
  await signIn(notes, stack, "ana");
  await createNote(notes, "Timed out then expired", "must not duplicate");

  // Assert
  await expect(notes.getByTestId("note-name")).toHaveText(savedName);
  expect(seenRequestIds[1]).toBe(seenRequestIds[0]);
});

test("a CreateNote retry refused with 401 retains its pending request_id and does not duplicate after fresh sign-in", async ({
  notes,
  stack,
}) => {
  // Arrange
  await notes.addInitScript(() => {
    const realNow = Date.now.bind(Date);
    window.__fixedNow = null;
    Date.now = () => window.__fixedNow ?? realNow();
  });

  const seenRequestIds = [];
  let dropFirstReply = true;
  let savedName = "";
  await notes.route("**/template.notes.v1.NoteService/CreateNote", async (route) => {
    const payload = route.request().postDataJSON();
    seenRequestIds.push(payload?.requestId ?? "");
    if (!dropFirstReply) {
      await route.continue();
      return;
    }
    dropFirstReply = false;
    const response = await route.fetch();
    expect(response.status()).toBe(200);
    const bodyText = await response.text();
    savedName = JSON.parse(bodyText)?.note?.name ?? "";
    await route.abort("timedout");
  });

  stack.issuer.ttlSeconds = 30;
  try {
    await signIn(notes, stack, "ana");
  } finally {
    stack.issuer.ttlSeconds = 3600;
  }

  // First attempt persists on BFF, then reply is lost so request_id stays pending.
  await createNote(notes, "Timed out then 401", "retain pending key");
  await expect(notes.getByTestId("failure")).toHaveText("The service is unavailable. Try again.");
  expect(savedName).toMatch(/^notes\//);

  // Invalidate credential server-side while local expiresAt is still in the future.
  await notes.evaluate(() => {
    const raw = sessionStorage.getItem("signin.session");
    if (!raw) {
      throw new Error("expected active signin.session");
    }
    const session = JSON.parse(raw);
    session.credential = `${session.credential}x`;
    sessionStorage.setItem("signin.session", JSON.stringify(session));
  });

  // Act: retry receives HTTP 401 from the real BFF, then session expires and user signs back in.
  const [retry401Response] = await Promise.all([
    notes.waitForResponse((r) => r.url().endsWith("/CreateNote")),
    createNote(notes, "Timed out then 401", "retain pending key"),
  ]);
  await expect(notes.getByTestId("failure")).toHaveText(refused);
  const pendingAfter401 = await notes.evaluate(() =>
    sessionStorage.getItem("notes.create.pending"),
  );

  await notes.evaluate(() => {
    const session = JSON.parse(sessionStorage.getItem("signin.session") ?? "null");
    window.__fixedNow = session.expiresAt + 1000;
    window.dispatchEvent(new Event("focus"));
  });
  await expect(notes.getByTestId("sign-in").getByRole("status")).toHaveText("Not signed in.");

  await notes.evaluate(() => {
    window.__fixedNow = null;
  });
  await signIn(notes, stack, "ana");
  await createNote(notes, "Timed out then 401", "retain pending key");

  // Assert
  await expect(notes.getByTestId("note-name")).toHaveText(savedName);
  const pendingAfterSuccess = await notes.evaluate(() =>
    sessionStorage.getItem("notes.create.pending"),
  );
  expect({
    retry401Status: retry401Response.status(),
    retainedAfter401: pendingAfter401 !== null,
    reusedOn401: seenRequestIds[1] === seenRequestIds[0],
    reusedAfterReSignIn: seenRequestIds[2] === seenRequestIds[0],
    clearedAfterSuccess: pendingAfterSuccess === null,
  }).toEqual({
    retry401Status: 401,
    retainedAfter401: true,
    reusedOn401: true,
    reusedAfterReSignIn: true,
    clearedAfterSuccess: true,
  });
});

test("an initial CreateNote attempt refused with 401 clears its never-persisted pending key", async ({
  notes,
  stack,
}) => {
  // Arrange
  await signIn(notes, stack, "ana");
  await notes.evaluate(() => {
    const raw = sessionStorage.getItem("signin.session");
    if (!raw) {
      throw new Error("expected active signin.session");
    }
    const session = JSON.parse(raw);
    session.credential = `${session.credential}x`;
    sessionStorage.setItem("signin.session", JSON.stringify(session));
  });

  // Act
  const [response] = await Promise.all([
    notes.waitForResponse((r) => r.url().endsWith("/CreateNote")),
    createNote(notes, "Initial 401 draft", "never persisted"),
  ]);

  // Assert
  await expect(notes.getByTestId("failure")).toHaveText(refused);
  const pendingAfter401 = await notes.evaluate(() =>
    sessionStorage.getItem("notes.create.pending"),
  );
  expect({ status: response.status(), pendingAfter401 }).toEqual({
    status: 401,
    pendingAfter401: null,
  });
});
