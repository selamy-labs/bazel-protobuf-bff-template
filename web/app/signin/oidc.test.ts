/// <reference types="node" />

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  begin,
  challenge,
  complete,
  current,
  nextExpiryStepMs,
  pendingKey,
  returned,
  sessionKey,
  signOut,
  SignInError,
  type Ports,
  type Return,
  type Session,
  type SignInConfig,
} from "./oidc.js";

const config: SignInConfig = {
  issuer: "https://issuer.example.invalid",
  clientId: "bff-hosted-example",
};
const redirect = "https://site.example.invalid/bazel-protobuf-bff-template/";
const authorizationEndpoint = "https://issuer.example.invalid/authorize";

const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");

/** An identity token as the page sees it: three parts, the middle one the claims. The signature is not read. */
function idToken(claims: Record<string, unknown>): string {
  return `${encode({ alg: "RS256", kid: "k" })}.${encode(claims)}.signature`;
}

function claims(pending: { nonce: string }, changes: Record<string, unknown> = {}) {
  return {
    iss: config.issuer,
    aud: config.clientId,
    sub: "ana",
    exp: 2_000_000_000,
    iat: 1_999_999_000,
    nonce: pending.nonce,
    ...changes,
  };
}

type Pending = {
  verifier: string;
  state: string;
  nonce: string;
  redirectUri: string;
};

type ExchangeRequest = Parameters<Ports["client"]["exchangeSignInCode"]>[0];

/** A fake of the BFF Connect SignInService surface and browser storage. */
function fake() {
  const store = new Map<string, string>();
  const tokenRequests: ExchangeRequest[] = [];
  const issuer = {
    discovery: { issuer: config.issuer, authorizationEndpoint },
    reachable: true,
    issue: (() => null) as (req: ExchangeRequest) => { idToken: string } | null,
    store,
    tokenRequests,
    ports: {
      client: {
        getSignInDiscovery: (): Promise<{
          issuer: string;
          authorizationEndpoint: string;
        }> =>
          issuer.reachable ? Promise.resolve({ ...issuer.discovery }) : Promise.reject(new Error()),
        exchangeSignInCode: async (req: ExchangeRequest): Promise<{ idToken: string }> => {
          tokenRequests.push(req);
          return issuer.issue(req) ?? Promise.reject(new Error());
        },
      },
      storage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => void store.set(key, value),
        removeItem: (key: string) => void store.delete(key),
      },
      crypto: globalThis.crypto,
      now: () => 1_999_999_500_000,
    } satisfies Ports,
    pending: (): Pending => JSON.parse(store.get(pendingKey) ?? "null") as Pending,
  };
  return issuer;
}

test("begin keeps this tab's proof and sends the browser to the issuer with the S256 challenge", async () => {
  const issuer = fake();
  const url = new URL(await begin(config, redirect, issuer.ports));
  const pending = issuer.pending();
  assert.equal(url.origin + url.pathname, authorizationEndpoint);
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    response_type: "code",
    client_id: config.clientId,
    redirect_uri: redirect,
    scope: "openid",
    state: pending.state,
    nonce: pending.nonce,
    code_challenge: await challenge(pending.verifier, issuer.ports),
    code_challenge_method: "S256",
  });
  assert.match(pending.verifier, /^[A-Za-z0-9_-]{43}$/);
  assert.match(pending.state, /^[A-Za-z0-9_-]{43}$/);
  assert.match(pending.nonce, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(pending.redirectUri, redirect);
  assert.notEqual(await challenge(pending.verifier, issuer.ports), pending.verifier);
});

test("two sign-ins never share a proof, a state or a nonce", async () => {
  const issuer = fake();
  await begin(config, redirect, issuer.ports);
  const first = issuer.pending();
  await begin(config, redirect, issuer.ports);
  const second = issuer.pending();
  assert.notEqual(first.verifier, second.verifier);
  assert.notEqual(first.state, second.state);
  assert.notEqual(first.nonce, second.nonce);
});

test("a discovery that is not the issuer's is refused, and nothing is started", async () => {
  const cases: Record<string, (issuer: ReturnType<typeof fake>) => void> = {
    "the issuer is unreachable": (issuer) => {
      issuer.reachable = false;
    },
    "the document names another issuer": (issuer) => {
      issuer.discovery.issuer = "https://other.example.invalid";
    },
    "the authorization endpoint is plain http": (issuer) => {
      issuer.discovery.authorizationEndpoint = "http://issuer.example.invalid/authorize";
    },
    "the authorization endpoint is not a URL": (issuer) => {
      issuer.discovery.authorizationEndpoint = "authorize";
    },
    "the authorization endpoint is not a string": (issuer) => {
      (issuer.discovery as Record<string, unknown>).authorizationEndpoint = 123;
    },
  };
  for (const [name, plant] of Object.entries(cases)) {
    const issuer = fake();
    plant(issuer);
    await assert.rejects(begin(config, redirect, issuer.ports), new SignInError("discovery"), name);
    assert.equal(issuer.store.has(pendingKey), false, name);
  }
});

test("an issuer on a loopback address may use http", async () => {
  const issuer = fake();
  issuer.discovery.authorizationEndpoint = "http://127.0.0.1:9/authorize";
  const url = new URL(await begin(config, redirect, issuer.ports));
  assert.equal(url.origin, "http://127.0.0.1:9");
});

test("returned reads the issuer's answer from the query", () => {
  assert.deepEqual(returned("?code=c1&state=s1"), { code: "c1", state: "s1" });
  assert.deepEqual(returned("?error=access_denied&state=s1"), {
    error: "access_denied",
  });
  assert.equal(returned(""), null);
  assert.equal(returned("?code=c1"), null);
  assert.equal(returned("?state=s1"), null);
});

async function started(): Promise<{
  issuer: ReturnType<typeof fake>;
  back: Return;
  pending: Pending;
}> {
  const issuer = fake();
  await begin(config, redirect, issuer.ports);
  const pending = issuer.pending();
  issuer.issue = () => ({ idToken: idToken(claims(pending)) });
  return { issuer, back: { code: "c1", state: pending.state }, pending };
}

test("complete exchanges the code with the proof and keeps the session for this tab", async () => {
  const { issuer, back, pending } = await started();
  const session = await complete(config, back, issuer.ports);
  const token = idToken(claims(pending));
  const expected: Session = {
    credential: "Bearer " + token,
    subject: "ana",
    expiresAt: 2_000_000_000_000,
    issuer: config.issuer,
    clientId: config.clientId,
  };
  assert.deepEqual(session, expected);
  assert.equal(issuer.tokenRequests.length, 1);
  assert.deepEqual(issuer.tokenRequests[0], {
    code: "c1",
    redirectUri: redirect,
    clientId: config.clientId,
    codeVerifier: pending.verifier,
  });
  assert.deepEqual(JSON.parse(issuer.store.get(sessionKey) ?? "null"), expected);
  assert.equal(issuer.store.has(pendingKey), false);
  assert.deepEqual(current(issuer.ports, config), expected);
});

test("an audience list that names the client is accepted", async () => {
  const { issuer, back, pending } = await started();
  const extra = { aud: ["other", config.clientId], azp: config.clientId };
  issuer.issue = () => ({ idToken: idToken(claims(pending, extra)) });
  assert.equal((await complete(config, back, issuer.ports)).subject, "ana");
});

test("every failed completion is a named refusal that keeps no session and carries no token", async () => {
  type Plant = (issuer: ReturnType<typeof fake>, pending: Pending) => Return | undefined;
  const cases: Record<string, [Plant, SignInError["reason"]]> = {
    "the issuer declined": [() => ({ error: "access_denied" }), "denied"],
    "a state from another tab": [() => ({ code: "c1", state: "other" }), "state"],
    "no sign-in started here": [(issuer) => void issuer.store.delete(pendingKey), "state"],
    "the sign-in started here is unreadable": [
      (issuer) => void issuer.store.set(pendingKey, "{not json"),
      "state",
    ],
    "the token endpoint is unreachable": [(issuer) => void (issuer.issue = () => null), "token"],
    "no identity token is issued": [
      (issuer) => void (issuer.issue = () => ({ idToken: "" })),
      "token",
    ],
    "another issuer's token": [plantClaims({ iss: "https://other.example.invalid" }), "claims"],
    "another client's token": [plantClaims({ aud: "someone-else" }), "claims"],
    "another sign-in's token": [plantClaims({ nonce: "other" }), "claims"],
    "no subject": [plantClaims({ sub: "" }), "claims"],
    "no expiry": [plantClaims({ exp: "soon" }), "claims"],
    "not a token": [(issuer) => void (issuer.issue = () => ({ idToken: "abc" })), "claims"],
    "claims that are not JSON": [
      (issuer) => void (issuer.issue = () => ({ idToken: "h.bm9wZQ.s" })),
      "claims",
    ],
    "claims that are not an object": [
      (issuer) => void (issuer.issue = () => ({ idToken: `h.${encode(42)}.s` })),
      "claims",
    ],
  };
  function plantClaims(changes: Record<string, unknown>): Plant {
    return (issuer, pending) => {
      issuer.issue = () => ({ idToken: idToken(claims(pending, changes)) });
      return undefined;
    };
  }
  for (const [name, [plant, reason]] of Object.entries(cases)) {
    const { issuer, back, pending } = await started();
    const planted = plant(issuer, pending) ?? back;
    await assert.rejects(
      complete(config, planted, issuer.ports),
      (error: unknown) => {
        assert.ok(error instanceof SignInError, name);
        assert.equal(error.reason, reason, name);
        assert.equal(error.message, `sign-in: ${reason}`, name);
        return true;
      },
      name,
    );
    assert.equal(issuer.store.has(sessionKey), false, name);
    assert.equal(issuer.store.has(pendingKey), false, name);
  }
});

test("current is the session while it lasts, and an ended one is forgotten", () => {
  const issuer = fake();
  assert.equal(current(issuer.ports, config), null);
  const session: Session = {
    credential: "Bearer t",
    subject: "ana",
    expiresAt: 1_999_999_500_001,
    issuer: config.issuer,
    clientId: config.clientId,
  };
  issuer.store.set(sessionKey, JSON.stringify(session));
  assert.deepEqual(current(issuer.ports, config), session);
  issuer.store.set(sessionKey, JSON.stringify({ ...session, expiresAt: 1_999_999_500_000 }));
  assert.equal(current(issuer.ports, config), null);
  assert.equal(issuer.store.has(sessionKey), false);
  for (const stored of ["{not json", JSON.stringify({ subject: "ana" }), JSON.stringify(null)]) {
    issuer.store.set(sessionKey, stored);
    assert.equal(current(issuer.ports, config), null, stored);
  }
});

test("signOut forgets the session and any sign-in in progress", async () => {
  const { issuer, back } = await started();
  await complete(config, back, issuer.ports);
  await begin(config, redirect, issuer.ports);
  signOut(issuer.ports);
  assert.equal(issuer.store.size, 0);
  assert.equal(current(issuer.ports, config), null);
});

test("stored credentials are disabled without configuration and isolated across issuers and clients", async () => {
  const { issuer, back } = await started();
  await complete(config, back, issuer.ports);
  assert.equal(current(issuer.ports, undefined), null);
  assert.equal(
    current(issuer.ports, {
      ...config,
      issuer: "https://other.example.invalid",
    }),
    null,
  );
  assert.equal(current(issuer.ports, { ...config, clientId: "other" }), null);
  assert.ok(current(issuer.ports, config));
});

test("a failed completion removes an earlier credential", async () => {
  const { issuer, back } = await started();
  await complete(config, back, issuer.ports);
  await assert.rejects(complete(config, { error: "access_denied" }, issuer.ports));
  assert.equal(current(issuer.ports, config), null);
});

test("expired identity tokens never establish a session", async () => {
  const { issuer, back, pending } = await started();
  issuer.issue = () => ({ idToken: idToken(claims(pending, { exp: 1 })) });
  await assert.rejects(complete(config, back, issuer.ports), new SignInError("claims"));
  assert.equal(current(issuer.ports, config), null);
});

test("sign-out invalidates a token exchange already in flight", async () => {
  const { issuer, back } = await started();
  const exchange = issuer.ports.client.exchangeSignInCode;
  let release: () => void = () => {
    throw new Error("not started");
  };
  issuer.ports.client.exchangeSignInCode = async (req) => {
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return exchange(req);
  };
  const completion = complete(config, back, issuer.ports);
  signOut(issuer.ports);
  release();
  await assert.rejects(completion, new SignInError("state"));
  assert.equal(current(issuer.ports, config), null);
});

test("discovery refuses non-loopback HTTP before touching the network", async () => {
  const issuer = fake();
  let touched = false;
  issuer.ports.client.getSignInDiscovery = () => {
    touched = true;
    return Promise.reject(new Error("unexpected network"));
  };
  await assert.rejects(
    begin({ ...config, issuer: "http://remote.example.invalid" }, redirect, issuer.ports),
    new SignInError("discovery"),
  );
  assert.equal(touched, false);
});

test("malformed pending storage cannot supply a token request", async () => {
  const issuer = fake();
  issuer.store.set(pendingKey, JSON.stringify({ state: "s" }));
  await assert.rejects(
    complete(config, { code: "code", state: "s" }, issuer.ports),
    (error: unknown) => error instanceof SignInError && error.reason === "state",
  );
  assert.equal(issuer.tokenRequests.length, 0);
});

test("sign-in makes zero direct global fetch calls outside the Connect client", async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = () => Promise.reject(new Error(`direct fetch forbidden (${(calls += 1)})`));
  try {
    const { issuer, back } = await started();
    assert.equal((await complete(config, back, issuer.ports)).subject, "ana");
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = original;
  }
});

test("nextExpiryStepMs caps positive remaining time at maxStepMs", () => {
  // Arrange
  const issuer = fake();

  // Act
  const step = nextExpiryStepMs(issuer.ports, config, 1_999_999_520_000, 5_000);

  // Assert
  assert.equal(step, 5_000);
});

test("nextExpiryStepMs uses a single clock reading even if a second read would step backward", () => {
  // Arrange
  const issuer = fake();
  const expiresAt = 1_999_999_500_000;
  const session: Session = {
    credential: "Bearer t",
    subject: "ana",
    expiresAt,
    issuer: config.issuer,
    clientId: config.clientId,
  };
  issuer.store.set(sessionKey, JSON.stringify(session));
  let reads = 0;
  issuer.ports.now = () => {
    reads += 1;
    return reads === 1 ? expiresAt + 5 : expiresAt - 500;
  };

  // Act
  const step = nextExpiryStepMs(issuer.ports, config, expiresAt, 5_000);

  // Assert
  assert.deepEqual(
    { step, reads, stored: issuer.store.has(sessionKey) },
    {
      step: null,
      reads: 1,
      stored: false,
    },
  );
});

test("nextExpiryStepMs reschedules when storage already holds a refreshed session", () => {
  // Arrange
  const issuer = fake();
  const now = 1_999_999_500_000;
  const refreshed: Session = {
    credential: "Bearer fresh",
    subject: "ana",
    expiresAt: now + 1_200,
    issuer: config.issuer,
    clientId: config.clientId,
  };
  issuer.store.set(sessionKey, JSON.stringify(refreshed));
  issuer.ports.now = () => now;

  // Act
  const step = nextExpiryStepMs(issuer.ports, config, now - 10, 5_000);

  // Assert
  assert.equal(step, 1_200);
});
