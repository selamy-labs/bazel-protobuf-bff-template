import { Code, ConnectError } from "@connectrpc/connect";

import { ViolationsSchema } from "../../proto/buf/validate/validate_pb.js";

/** What the page shows for a failed call. Each contract error is one kind. */
export type Failure =
  | { kind: "fields"; fields: Record<string, string>; general: string[] }
  | { kind: "not_found" }
  | { kind: "unauthenticated" }
  | { kind: "unavailable" }
  | { kind: "deadline" }
  | { kind: "cancelled" }
  | { kind: "internal"; correlationId: string | null }
  | { kind: "unknown" };

const correlationPattern = /correlation id ([0-9a-f]+)/;

/** Fields the page has an input for. A violation on anything else stays visible as a general message. */
const inputs = new Set(["note.title", "note.body", "name"]);

function violations(error: ConnectError): Failure {
  const fields: Record<string, string> = {};
  const general: string[] = [];
  for (const detail of error.findDetails(ViolationsSchema)) {
    for (const violation of detail.violations) {
      const path = (violation.field?.elements ?? []).map((element) => element.fieldName).join(".");
      if (inputs.has(path)) {
        fields[path] = violation.message;
      } else {
        general.push(violation.message);
      }
    }
  }
  if (Object.keys(fields).length === 0 && general.length === 0) {
    general.push(error.rawMessage);
  }
  return { kind: "fields", fields, general };
}

/** A fetch that never reached a server fails with a TypeError, whatever code wraps it. */
function neverReachedServer(reason: unknown, error: ConnectError): boolean {
  return reason instanceof TypeError || error.cause instanceof TypeError;
}

/** Turns anything a client call throws into the failure the page shows. */
export function toFailure(reason: unknown): Failure {
  let error: ConnectError;
  try {
    error = ConnectError.from(reason);
  } catch {
    // A value that cannot even be described (one whose toString is not callable) is still a failure.
    return { kind: "unknown" };
  }
  if (neverReachedServer(reason, error)) {
    return { kind: "unavailable" };
  }
  switch (error.code) {
    case Code.InvalidArgument:
      return violations(error);
    case Code.NotFound:
      return { kind: "not_found" };
    case Code.Unauthenticated:
      return { kind: "unauthenticated" };
    case Code.Unavailable:
      return { kind: "unavailable" };
    case Code.DeadlineExceeded:
      return { kind: "deadline" };
    case Code.Canceled:
      return { kind: "cancelled" };
    case Code.Internal:
      return {
        kind: "internal",
        correlationId: correlationPattern.exec(error.rawMessage)?.[1] ?? null,
      };
    default:
      return { kind: "unknown" };
  }
}

/** The text for a failure that is not shown on a field. */
export function describe(failure: Failure): string {
  switch (failure.kind) {
    case "fields":
      return failure.general.join(" ");
    case "not_found":
      return "Not found.";
    case "unauthenticated":
      return "Authentication is required.";
    case "unavailable":
      return "The service is unavailable. Try again.";
    case "deadline":
      return "The request took too long. Try again.";
    case "cancelled":
      return "The request was cancelled.";
    case "internal":
      return failure.correlationId === null
        ? "Something went wrong."
        : `Something went wrong. Reference: ${failure.correlationId}`;
    case "unknown":
      return "Something went wrong.";
  }
}

/**
 * Whether a failed CreateNote call may have persisted on the server without delivering its reply,
 * so a retry must reuse the same request_id. Clear server refusals return false so the refused
 * key is discarded and the next attempt allocates a fresh key, except an unauthenticated refusal
 * on an already-transmitted retry key (`existed === true`), whose earlier attempt may still have
 * persisted before the session token became invalid.
 */
export function shouldRetainCreateKey(reason: unknown, existed = false): boolean {
  let error: ConnectError;
  try {
    error = ConnectError.from(reason);
  } catch {
    return true;
  }
  if (neverReachedServer(reason, error)) {
    return true;
  }
  switch (error.code) {
    case Code.Unavailable:
    case Code.DeadlineExceeded:
    case Code.Canceled:
    case Code.Internal:
    case Code.Unknown:
      return true;
    case Code.Unauthenticated:
      return existed;
    default:
      return false;
  }
}
