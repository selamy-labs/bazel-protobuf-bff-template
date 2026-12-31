/**
 * One request in flight per owner. A newer start cancels the older one, an older one that still
 * settles is ignored, and disposal (the page unmounting) cancels whatever is in flight and ignores
 * everything after it. Nothing here knows React: the page owns one Requests and asks it for each call.
 */

/** One started request: the signal its call must carry, and whether it is still the latest. */
export type Attempt = { readonly signal: AbortSignal; current(): boolean };

/** How a call ended, when its result still matters. */
export type Settled<T> = { ok: true; value: T } | { ok: false; reason: unknown };

export class Requests {
  #controller: AbortController | null = null;
  #disposed = false;

  /** Cancels the request in flight, if any, and starts a new one. After dispose, it is born cancelled. */
  start(): Attempt {
    this.cancel();
    const controller = new AbortController();
    if (this.#disposed) {
      controller.abort();
    } else {
      this.#controller = controller;
    }
    return {
      signal: controller.signal,
      current: () => this.#controller === controller,
    };
  }

  /** Cancels the request in flight, if any. Its result, if it still arrives, is ignored. */
  cancel(): void {
    this.#controller?.abort();
    this.#controller = null;
  }

  /** Cancels and refuses every later start: the owner is gone. */
  dispose(): void {
    this.#disposed = true;
    this.cancel();
  }
}

/**
 * Runs one call as the latest request. The result is null when the call is no longer the latest by
 * the time it settles, whether it was superseded, cancelled or disposed: the owner must then do nothing.
 */
export async function latest<T>(
  requests: Requests,
  call: (signal: AbortSignal) => Promise<T>,
): Promise<Settled<T> | null> {
  const attempt = requests.start();
  let settled: Settled<T>;
  try {
    settled = { ok: true, value: await call(attempt.signal) };
  } catch (reason) {
    settled = { ok: false, reason };
  }
  return attempt.current() ? settled : null;
}

function generateRequestId(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

const pendingCreateStorageKey = "notes.create.pending";

type PendingStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function browserSessionStorage(): PendingStorage | null {
  try {
    return (globalThis as { sessionStorage?: PendingStorage }).sessionStorage ?? null;
  } catch {
    return null;
  }
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Retains one idempotency key for a pending note creation across lost replies and tab reloads.
 * Keyed by a digest of (sessionScope, title, body) so raw note text and credentials never touch
 * browser storage, and cleared on confirmed completion, clear refusal, or session change.
 */
export class CreateKey {
  #pending: { fingerprint: string; requestId: string } | null = null;
  #generation = 0;
  readonly #generate: () => string;
  readonly #storage: PendingStorage | null;
  readonly #digest: (text: string) => Promise<string>;

  constructor(
    options: {
      generate?: () => string;
      storage?: PendingStorage | null;
      digest?: (text: string) => Promise<string>;
    } = {},
  ) {
    this.#generate = options.generate ?? generateRequestId;
    this.#storage = options.storage === undefined ? browserSessionStorage() : options.storage;
    this.#digest = options.digest ?? sha256Hex;
  }

  #readStored(fingerprint: string): string | null {
    try {
      const raw = this.#storage?.getItem(pendingCreateStorageKey);
      if (!raw) {
        return null;
      }
      const parsed: unknown = JSON.parse(raw);
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        "fingerprint" in parsed &&
        "requestId" in parsed &&
        parsed.fingerprint === fingerprint &&
        typeof parsed.requestId === "string" &&
        parsed.requestId.length > 0
      ) {
        return parsed.requestId;
      }
      return null;
    } catch {
      return null;
    }
  }

  #writeStored(fingerprint: string, requestId: string): void {
    try {
      this.#storage?.setItem(pendingCreateStorageKey, JSON.stringify({ fingerprint, requestId }));
    } catch {
      // Storage unavailable (quota or disabled): keep in-memory retention.
    }
  }

  /**
   * Returns the retained key for an unchanged scope and payload, allocates a fresh one,
   * or returns null if clear() invalidated this computation while digesting.
   */
  async forPayload(scope: string, title: string, body: string): Promise<string | null> {
    const generation = this.#generation;
    const fingerprint = await this.#digest(JSON.stringify([scope, title, body]));
    if (generation !== this.#generation) {
      return null;
    }
    if (this.#pending !== null && this.#pending.fingerprint === fingerprint) {
      return this.#pending.requestId;
    }
    const stored = this.#readStored(fingerprint);
    if (stored !== null) {
      this.#pending = { fingerprint, requestId: stored };
      return stored;
    }
    const requestId = this.#generate();
    this.#pending = { fingerprint, requestId };
    this.#writeStored(fingerprint, requestId);
    return requestId;
  }

  /** Invalidates in-flight key allocations without removing persisted session storage. */
  invalidate(): void {
    this.#generation += 1;
    this.#pending = null;
  }

  /** Clears the retained key in memory and session storage and invalidates suspended calls. */
  clear(): void {
    this.invalidate();
    try {
      this.#storage?.removeItem(pendingCreateStorageKey);
    } catch {
      // Ignore storage errors on clear.
    }
  }
}
