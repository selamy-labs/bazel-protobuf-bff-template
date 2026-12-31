import { createClient, type Client, type Interceptor } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-web";

import { SignInService } from "../../proto/template/auth/v1/auth_pb.js";
import { NoteService } from "../../proto/template/notes/v1/notes_pb.js";

/** Supplies the Authorization value. An adopter connects this to their sign-in. */
export type CredentialSource = () => string | null;

export type NotesClient = Client<typeof NoteService>;

export type SignInClient = Client<typeof SignInService>;

/** What the composition decides for every call. */
export type ClientOptions = {
  /**
   * The page's patience: every call carries this deadline unless the call sets its own, and ends as
   * a deadline failure when it passes. The server caps any deadline at its own maximum.
   */
  deadlineMs: number;
};

function pageOrigin(): string | undefined {
  const location = (globalThis as { location?: { origin?: string } }).location;
  return typeof location?.origin === "string" ? location.origin : undefined;
}

function requireSameOrigin(baseUrl: string): string {
  const origin = pageOrigin();
  if (origin === undefined) {
    return baseUrl;
  }
  const allowed = origin === "null" ? "null" : new URL(origin).origin;
  if (allowed === "null") {
    throw new Error("RPC base URL must stay on page origin null");
  }
  const resolved = new URL(baseUrl === "" ? "/" : baseUrl, allowed);
  if (resolved.origin !== allowed || resolved.username !== "" || resolved.password !== "") {
    throw new Error(`RPC base URL must stay on page origin ${allowed}`);
  }
  return baseUrl;
}

function sameOriginTransport(
  baseUrl: string,
  options: ClientOptions,
  interceptors: Interceptor[] = [],
) {
  return createConnectTransport({
    baseUrl: requireSameOrigin(baseUrl),
    interceptors,
    defaultTimeoutMs: options.deadlineMs,
    fetch: (input, init) => fetch(input, { ...init, credentials: "omit" }),
  });
}

/** The generated client over the Connect protocol, with JSON for debuggability. */
export function createNotesClient(
  baseUrl: string,
  credentials: CredentialSource,
  options: ClientOptions,
): NotesClient {
  const authorize: Interceptor = (next) => (request) => {
    const value = credentials();
    if (value !== null) {
      request.header.set("Authorization", value);
    }
    return next(request);
  };
  return createClient(NoteService, sameOriginTransport(baseUrl, options, [authorize]));
}

/** The generated sign-in client over the Connect protocol; never sends bearer credentials. */
export function createSignInClient(baseUrl: string, options: ClientOptions): SignInClient {
  return createClient(SignInService, sameOriginTransport(baseUrl, options));
}
