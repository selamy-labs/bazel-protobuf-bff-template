import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactElement,
} from "react";

/** The inputs in page order, by the validation path each shows. */
const inputPaths = ["note.title", "note.body", "name"] as const;
type InputPath = (typeof inputPaths)[number];

import { describe, shouldRetainCreateKey, toFailure, type Failure } from "../client/errors.js";
import { SessionExpiredError, type SessionEnd } from "./signin/SignIn.js";
import { CreateKey, latest, Requests } from "../client/lifecycle.js";
import type { NotesClient } from "../client/transport.js";
import type { Note } from "../../proto/template/notes/v1/notes_pb.js";

/** What the page is doing, or last did. Each state renders differently, and none is implied. */
type View =
  | { state: "idle" }
  | { state: "loading"; operation: "create" | "open" }
  | { state: "note"; note: Note }
  | { state: "empty" }
  | { state: "session_ended_saving" }
  | { state: "failure"; failure: Failure };

function fieldError(view: View, path: string): string | undefined {
  if (view.state !== "failure" || view.failure.kind !== "fields") {
    return undefined;
  }
  return view.failure.fields[path];
}

function Outcome({ view }: { view: View }): ReactElement | null {
  switch (view.state) {
    case "idle":
      return null;
    case "loading":
      return (
        <p role="status" data-testid="loading">
          Working…
        </p>
      );
    case "note":
      return (
        <section data-testid="note" aria-live="polite">
          <h2>{view.note.title}</h2>
          <p data-testid="note-name">{view.note.name}</p>
          <p data-testid="note-body">{view.note.body}</p>
        </section>
      );
    case "empty":
      return (
        <p role="status" data-testid="empty">
          The server returned no note.
        </p>
      );
    case "session_ended_saving":
      return (
        <p role="alert" data-testid="failure">
          Your session ended before the answer arrived. The note may have been saved.
        </p>
      );
    case "failure": {
      const text = describe(view.failure);
      return text === "" ? null : (
        <p role="alert" data-testid="failure">
          {text}
        </p>
      );
    }
  }
}

function FieldMessage({ id, text }: { id: string; text: string | undefined }): ReactElement | null {
  return text === undefined ? null : (
    <p id={id} role="alert" data-testid={id}>
      {text}
    </p>
  );
}

type RunOutcome = "succeeded" | "superseded" | "empty" | { kind: "failed"; reason: unknown };

function isSessionExpiry(end: SessionEnd): boolean {
  return end === "expired" || end === "expired-on-call";
}

function expiredResetView(end: SessionEnd, inFlight: boolean): View {
  if (end === "expired" && inFlight) {
    return { state: "session_ended_saving" };
  }
  return end === "expired-on-call"
    ? { state: "failure", failure: { kind: "unauthenticated" } }
    : { state: "idle" };
}

export function App({
  client,
  sessionScope = null,
  sessionEnd = "none",
}: {
  client: NotesClient;
  sessionScope?: string | null;
  sessionEnd?: SessionEnd;
}): ReactElement {
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [name, setName] = useState("");
  const [view, setView] = useState<View>({ state: "idle" });
  // One request at a time. Unmounting cancels the one in flight, and nothing is set afterwards.
  const requests = useRef(new Requests());
  // A mutation is never duplicated: the guard is a ref, so a second submit in the same tick sees it.
  const mutating = useRef(false);
  const createInFlight = useRef(false);
  const createKey = useRef(new CreateKey());
  const previousScope = useRef(sessionScope);
  const scopeEpoch = useRef(0);
  useEffect(() => {
    const owned = requests.current;
    const keys = createKey.current;
    return () => {
      scopeEpoch.current += 1;
      owned.dispose();
      keys.invalidate();
    };
  }, []);
  function resetSession(
    nextScope: string | null,
    nextView: View = { state: "idle" },
    preserveCreateKey = false,
  ): void {
    previousScope.current = nextScope;
    scopeEpoch.current += 1;
    requests.current.cancel();
    mutating.current = false;
    createInFlight.current = false;
    if (preserveCreateKey) {
      createKey.current.invalidate();
    } else {
      createKey.current.clear();
    }
    setTitle("");
    setBody("");
    setName("");
    setView(nextView);
  }
  useLayoutEffect(() => {
    const prior = previousScope.current;
    if (prior === sessionScope) {
      return;
    }
    if (prior === null && sessionScope !== null) {
      // Completing sign-in: keep any scope-fingerprinted pending keys so the same user can retry.
      resetSession(sessionScope, { state: "idle" }, true);
      return;
    }
    if (sessionScope === null && isSessionExpiry(sessionEnd)) {
      // Preserve opaque pending retry keys across session expiry so retrying a timed-out or
      // in-flight save does not duplicate; visible drafts and session tokens are still cleared.
      resetSession(null, expiredResetView(sessionEnd, createInFlight.current), true);
      return;
    }
    resetSession(sessionScope, { state: "idle" });
  }, [sessionScope, sessionEnd]);

  // After a validation failure, focus goes to the first field in page order that has a message.
  const inputs = useRef<Record<InputPath, HTMLInputElement | HTMLTextAreaElement | null>>({
    "note.title": null,
    "note.body": null,
    name: null,
  });
  useEffect(() => {
    const first = inputPaths.find((path) => fieldError(view, path) !== undefined);
    if (first !== undefined) {
      inputs.current[first]?.focus();
    }
  }, [view]);

  async function run(
    operation: "create" | "open",
    call: (signal: AbortSignal) => Promise<{ note?: Note | undefined }>,
  ): Promise<RunOutcome> {
    setView({ state: "loading", operation });
    const settled = await latest(requests.current, call);
    if (settled === null) {
      return "superseded"; // superseded, cancelled or unmounted: a newer request owns the view
    }
    if (!settled.ok) {
      const failure: Failure =
        settled.reason instanceof SessionExpiredError
          ? { kind: "unauthenticated" }
          : toFailure(settled.reason);
      setView({ state: "failure", failure });
      return { kind: "failed", reason: settled.reason };
    }
    if (settled.value.note === undefined) {
      setView({ state: "empty" });
      return "empty";
    }
    setView({ state: "note", note: settled.value.note });
    return "succeeded";
  }

  // While anything is in flight, Create waits. A read may be superseded: a newer Open cancels the
  // older one, whose result is then ignored. The buttons stay focusable, so keyboard focus is kept.
  const creating = view.state === "loading" && view.operation === "create";
  const loading = view.state === "loading";

  function create(event: FormEvent): void {
    event.preventDefault();
    if (loading || mutating.current) {
      return;
    }
    mutating.current = true;
    const epoch = scopeEpoch.current;
    const submittedTitle = title;
    const submittedBody = body;
    const activeScope = sessionScope;
    void (async () => {
      let requestId = "";
      let pendingEntry: { fingerprint: string; existed: boolean } | null = null;
      if (activeScope !== null) {
        const resolved = await createKey.current.acquire(
          activeScope,
          submittedTitle,
          submittedBody,
        );
        if (resolved === null || epoch !== scopeEpoch.current) {
          return;
        }
        requestId = resolved.requestId;
        pendingEntry = { fingerprint: resolved.fingerprint, existed: resolved.existed };
      }
      createInFlight.current = activeScope !== null;
      let outcome: RunOutcome;
      try {
        outcome = await run("create", async (signal) => {
          try {
            return await client.createNote(
              { note: { title: submittedTitle, body: submittedBody }, requestId },
              { signal },
            );
          } catch (reason) {
            if (
              reason instanceof SessionExpiredError &&
              pendingEntry !== null &&
              !pendingEntry.existed
            ) {
              createKey.current.clearEntry(pendingEntry.fingerprint);
            }
            throw reason;
          }
        });
      } finally {
        if (epoch === scopeEpoch.current) {
          createInFlight.current = false;
        }
      }
      if (epoch === scopeEpoch.current) {
        settleCreate(outcome, pendingEntry, submittedTitle, submittedBody);
      }
    })().finally(() => {
      if (epoch === scopeEpoch.current) {
        mutating.current = false;
      }
    });
  }

  function settleCreate(
    outcome: RunOutcome,
    pendingEntry: { fingerprint: string; existed: boolean } | null,
    submittedTitle: string,
    submittedBody: string,
  ): void {
    if (outcome === "succeeded") {
      if (pendingEntry !== null) {
        createKey.current.clearEntry(pendingEntry.fingerprint);
      }
      setTitle((current) => (current === submittedTitle ? "" : current));
      setBody((current) => (current === submittedBody ? "" : current));
      return;
    }
    if (
      pendingEntry !== null &&
      typeof outcome === "object" &&
      outcome.kind === "failed" &&
      !(outcome.reason instanceof SessionExpiredError) &&
      !shouldRetainCreateKey(outcome.reason, pendingEntry.existed)
    ) {
      createKey.current.clearEntry(pendingEntry.fingerprint);
    }
  }

  function open(event: FormEvent): void {
    event.preventDefault();
    if (creating || mutating.current) {
      return;
    }
    void run("open", (signal) => client.getNote({ name }, { signal }));
  }

  function clearField(path: string): void {
    if (fieldError(view, path) !== undefined) {
      setView({ state: "idle" });
    }
  }

  return (
    <main>
      <h1>Notes</h1>
      <form onSubmit={create} aria-label="New note">
        <label>
          Title
          <input
            name="title"
            value={title}
            ref={(element) => {
              inputs.current["note.title"] = element;
            }}
            aria-describedby="title-error"
            onChange={(event) => {
              setTitle(event.target.value);
              clearField("note.title");
            }}
          />
        </label>
        <FieldMessage id="title-error" text={fieldError(view, "note.title")} />
        <label>
          Body
          <textarea
            name="body"
            value={body}
            ref={(element) => {
              inputs.current["note.body"] = element;
            }}
            aria-describedby="body-error"
            onChange={(event) => {
              setBody(event.target.value);
              clearField("note.body");
            }}
          />
        </label>
        <FieldMessage id="body-error" text={fieldError(view, "note.body")} />
        <button
          type="submit"
          aria-disabled={loading}
          onClick={(event) => {
            if (event.detail > 1) {
              event.preventDefault();
            }
          }}
        >
          Create note
        </button>
      </form>
      <form onSubmit={open} aria-label="Open note">
        <label>
          Name
          <input
            name="name"
            value={name}
            ref={(element) => {
              inputs.current.name = element;
            }}
            placeholder="notes/…"
            aria-describedby="name-error"
            onChange={(event) => {
              setName(event.target.value);
              clearField("name");
            }}
          />
        </label>
        <FieldMessage id="name-error" text={fieldError(view, "name")} />
        <button type="submit" aria-disabled={creating}>
          Open note
        </button>
      </form>
      <Outcome view={view} />
    </main>
  );
}
