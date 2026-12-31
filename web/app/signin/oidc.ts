// Sign-in for the production page (spec 012 FR-016): the authorization code flow with a proof key (PKCE,
// RFC 7636) against any issuer that publishes its endpoints by discovery and signs identity tokens, which is
// what an OpenID Connect provider does. Discovery and code exchange run through the BFF over Connect (Row 95).
// The page keeps the identity token as the bearer credential for the generated client. The server verifies its
// signature, issuer, audience and expiry (bff/adapters/identity/oidc).

/** What the page's configuration says: the issuer, and the client this page is registered as. */
export type SignInConfig = { issuer: string; clientId: string };

/** A signed-in identity: the credential the client sends, who it is for, and when it ends (ms since the epoch). */
export type Session = {
  credential: string;
  subject: string;
  expiresAt: number;
  issuer: string;
  clientId: string;
};

/** The generated Connect SignInService client surface used by sign-in; never raw browser fetch. */
export type SignInTransport = {
  getSignInDiscovery: (request: Record<string, never>) => Promise<{
    issuer: string;
    authorizationEndpoint: string;
  }>;
  exchangeSignInCode: (request: {
    code: string;
    redirectUri: string;
    clientId: string;
    codeVerifier: string;
  }) => Promise<{ idToken: string }>;
};

/** The browser pieces the flow touches, so a test supplies its own. */
export type Ports = {
  client: SignInTransport;
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem">;
  crypto: Pick<Crypto, "getRandomValues" | "subtle">;
  now: () => number;
};

/** Where this tab keeps the session, and the sign-in it started. */
export const sessionKey = "signin.session";
export const pendingKey = "signin.pending";
const attemptKey = "signin.attempt";

/** Why a sign-in did not complete: one of a fixed set of reasons, never token material. */
export type Reason = "discovery" | "denied" | "state" | "token" | "claims";

export class SignInError extends Error {
  constructor(readonly reason: Reason) {
    super(`sign-in: ${reason}`);
    this.name = "SignInError";
  }
}

/** What the issuer sent the browser back with, read from the page's query. */
export type Return = { code: string; state: string } | { error: string };

type Pending = {
  verifier: string;
  state: string;
  nonce: string;
  redirectUri: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64url(text: string): Uint8Array {
  const padded =
    text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4);
  return Uint8Array.from(atob(padded), (character) => character.charCodeAt(0));
}

function random(ports: Ports): string {
  return base64url(ports.crypto.getRandomValues(new Uint8Array(32)));
}

/** The S256 challenge of a verifier (RFC 7636 section 4.2). */
export async function challenge(verifier: string, ports: Ports): Promise<string> {
  const digest = await ports.crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64url(new Uint8Array(digest));
}

/** An endpoint is reached over https, or http on a loopback address, which a local issuer uses. */
function endpoint(value: unknown): value is string {
  if (typeof value !== "string") {
    return false;
  }
  try {
    const url = new URL(value);
    const loopback = /^127\.\d+\.\d+\.\d+$/.test(url.hostname) || url.hostname === "[::1]";
    return url.protocol === "https:" || (url.protocol === "http:" && loopback);
  } catch {
    return false;
  }
}

/** Reads the issuer's authorization endpoint through the BFF Connect SignInService. */
async function discover(
  config: SignInConfig,
  ports: Ports,
): Promise<{ authorizationEndpoint: string }> {
  if (!endpoint(config.issuer) || config.clientId.trim() === "") {
    throw new SignInError("discovery");
  }
  const document = await ports.client.getSignInDiscovery({}).catch(() => null);
  if (
    document === null ||
    document.issuer !== config.issuer ||
    !endpoint(document.authorizationEndpoint)
  ) {
    throw new SignInError("discovery");
  }
  return { authorizationEndpoint: document.authorizationEndpoint };
}

/** Starts a sign-in: remembers this tab's proof and state, and returns where to send the browser. */
export async function begin(
  config: SignInConfig,
  redirectUri: string,
  ports: Ports,
): Promise<string> {
  ports.storage.removeItem(attemptKey);
  const { authorizationEndpoint } = await discover(config, ports);
  const pending: Pending = {
    verifier: random(ports),
    state: random(ports),
    nonce: random(ports),
    redirectUri,
  };
  ports.storage.setItem(pendingKey, JSON.stringify(pending));
  const url = new URL(authorizationEndpoint);
  const parameters = {
    response_type: "code",
    client_id: config.clientId,
    redirect_uri: redirectUri,
    scope: "openid",
    state: pending.state,
    nonce: pending.nonce,
    code_challenge: await challenge(pending.verifier, ports),
    code_challenge_method: "S256",
  };
  for (const [name, value] of Object.entries(parameters)) {
    url.searchParams.set(name, value);
  }
  return url.toString();
}

/** The issuer's answer in the page's query, or null when the page was not opened by a return. */
export function returned(search: string): Return | null {
  const parameters = new URLSearchParams(search);
  const error = parameters.get("error");
  if (error !== null) {
    return { error };
  }
  const code = parameters.get("code");
  const state = parameters.get("state");
  return code === null || state === null ? null : { code, state };
}

/** What storage holds, or null when it holds nothing readable. */
function parse(stored: string | null): unknown {
  try {
    return stored === null ? null : JSON.parse(stored);
  } catch {
    return null;
  }
}

/** Takes the sign-in this tab started, if any. A return is answered once, whatever it says. */
function takePending(ports: Ports): Pending | null {
  const parsed = parse(ports.storage.getItem(pendingKey));
  ports.storage.removeItem(pendingKey);
  return isPending(parsed) ? parsed : null;
}

function isPending(value: unknown): value is Pending {
  return (
    isRecord(value) &&
    typeof value.state === "string" &&
    typeof value.verifier === "string" &&
    typeof value.nonce === "string" &&
    typeof value.redirectUri === "string"
  );
}

function claimsOf(token: string): Record<string, unknown> | null {
  const parts = token.split(".");
  if (parts.length !== 3 || parts[1] === undefined) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(fromBase64url(parts[1])));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function audienceMatches(claims: Record<string, unknown>, clientId: string): boolean {
  const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  return (
    audience.includes(clientId) &&
    (claims.azp === undefined || claims.azp === clientId) &&
    (audience.length === 1 || claims.azp === clientId)
  );
}

/** A token is kept only when it says it is from this issuer, for this client, for this sign-in. */
function toSession(token: string, config: SignInConfig, nonce: string, now: number): Session {
  const claims = claimsOf(token);
  if (claims === null) {
    throw new SignInError("claims");
  }
  if (
    claims.iss !== config.issuer ||
    !audienceMatches(claims, config.clientId) ||
    claims.nonce !== nonce ||
    typeof claims.sub !== "string" ||
    claims.sub === "" ||
    typeof claims.exp !== "number" ||
    !Number.isFinite(claims.exp) ||
    claims.exp * 1000 <= now
  ) {
    throw new SignInError("claims");
  }
  return {
    credential: "Bearer " + token,
    subject: claims.sub,
    expiresAt: claims.exp * 1000,
    issuer: config.issuer,
    clientId: config.clientId,
  };
}

/** Finishes a sign-in via the BFF Connect SignInService: the state must be this tab's, and the token for this client. */
export async function complete(config: SignInConfig, back: Return, ports: Ports): Promise<Session> {
  ports.storage.removeItem(sessionKey);
  ports.storage.removeItem(attemptKey);
  const pending = takePending(ports);
  if ("error" in back) {
    throw new SignInError("denied");
  }
  if (pending === null || back.state !== pending.state) {
    throw new SignInError("state");
  }
  const attempt = random(ports);
  ports.storage.setItem(attemptKey, attempt);
  const issued = await ports.client
    .exchangeSignInCode({
      code: back.code,
      redirectUri: pending.redirectUri,
      clientId: config.clientId,
      codeVerifier: pending.verifier,
    })
    .catch(() => null);
  if (issued === null || issued.idToken === "") {
    throw new SignInError("token");
  }
  if (ports.storage.getItem(attemptKey) !== attempt) {
    throw new SignInError("state");
  }
  const session = toSession(issued.idToken, config, pending.nonce, ports.now());
  ports.storage.removeItem(attemptKey);
  ports.storage.setItem(sessionKey, JSON.stringify(session));
  return session;
}

function isSession(value: unknown): value is Session {
  return (
    isRecord(value) &&
    typeof value.credential === "string" &&
    typeof value.subject === "string" &&
    typeof value.expiresAt === "number" &&
    Number.isFinite(value.expiresAt) &&
    typeof value.issuer === "string" &&
    typeof value.clientId === "string"
  );
}

/** The session this tab holds, or null when there is none or it has ended. An ended one is forgotten. */
export function current(
  ports: Ports,
  config: SignInConfig | undefined,
  now: number = ports.now(),
): Session | null {
  if (config === undefined) {
    return null;
  }
  const parsed = parse(ports.storage.getItem(sessionKey));
  if (
    !isSession(parsed) ||
    parsed.issuer !== config.issuer ||
    parsed.clientId !== config.clientId
  ) {
    return null;
  }
  if (parsed.expiresAt <= now) {
    ports.storage.removeItem(sessionKey);
    return null;
  }
  return parsed;
}

/**
 * Evaluates an active session against a single clock reading and returns the delay (ms) until
 * the next expiry check, or null when the session has ended.
 */
export function nextExpiryStepMs(
  ports: Ports,
  config: SignInConfig | undefined,
  sessionExpiresAt: number,
  maxStepMs: number,
): number | null {
  const now = ports.now();
  const remaining = sessionExpiresAt - now;
  if (remaining > 0) {
    return Math.min(remaining, maxStepMs);
  }
  const active = current(ports, config, now);
  if (active === null) {
    return null;
  }
  return Math.min(Math.max(1, active.expiresAt - now), maxStepMs);
}

/** Forgets the session and any sign-in in progress in this tab. The issuer's own session is its own. */
export function signOut(ports: Ports): void {
  ports.storage.removeItem(attemptKey);
  ports.storage.removeItem(sessionKey);
  ports.storage.removeItem(pendingKey);
}
