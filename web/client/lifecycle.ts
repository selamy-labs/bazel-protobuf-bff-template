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
const maxPendingCreateKeys = 16;

type PendingStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;
type PendingEntry = { fingerprint: string; requestId: string };

/** One acquired create idempotency key and whether it already existed from an earlier attempt. */
export type AcquiredCreateKey = {
  fingerprint: string;
  requestId: string;
  existed: boolean;
};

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

function isPendingEntry(value: unknown): value is PendingEntry {
  return (
    typeof value === "object" &&
    value !== null &&
    "fingerprint" in value &&
    "requestId" in value &&
    typeof value.fingerprint === "string" &&
    value.fingerprint.length > 0 &&
    typeof value.requestId === "string" &&
    value.requestId.length > 0
  );
}

function parsePendingEntries(raw: string | null): Map<string, string> {
  const entries = new Map<string, string>();
  if (!raw) {
    return entries;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    const items = Array.isArray(parsed) ? parsed : [parsed];
    for (const item of items) {
      if (isPendingEntry(item)) {
        entries.delete(item.fingerprint);
        entries.set(item.fingerprint, item.requestId);
      }
    }
  } catch {
    return entries;
  }
  return entries;
}

function trimEntries(entries: Map<string, string>, limit: number): void {
  for (const oldest of entries.keys()) {
    if (entries.size <= limit) {
      return;
    }
    entries.delete(oldest);
  }
}

/**
 * Retains idempotency keys for pending note creations across lost replies, draft switches, and
 * tab reloads. Keyed by a digest of (sessionScope, title, body) inside a bounded map so raw note
 * text and credentials never touch browser storage, and cleared per-entry on confirmed completion
 * or clear refusal, or wholesale on explicit sign-out.
 */
export class CreateKey {
  #pending = new Map<string, string>();
  #generation = 0;
  readonly #generate: () => string;
  readonly #storage: PendingStorage | null;
  readonly #digest: (text: string) => Promise<string>;
  readonly #limit: number;

  constructor(
    options: {
      generate?: () => string;
      storage?: PendingStorage | null;
      digest?: (text: string) => Promise<string>;
      limit?: number;
    } = {},
  ) {
    this.#generate = options.generate ?? generateRequestId;
    this.#storage = options.storage === undefined ? browserSessionStorage() : options.storage;
    this.#digest = options.digest ?? sha256Hex;
    this.#limit = options.limit ?? maxPendingCreateKeys;
  }

  #readStored(): Map<string, string> {
    try {
      return parsePendingEntries(this.#storage?.getItem(pendingCreateStorageKey) ?? null);
    } catch {
      return new Map();
    }
  }

  #writeStored(entries: Map<string, string>): void {
    try {
      if (entries.size === 0) {
        this.#storage?.removeItem(pendingCreateStorageKey);
        return;
      }
      const serialized = Array.from(entries, ([fingerprint, requestId]) => ({
        fingerprint,
        requestId,
      }));
      this.#storage?.setItem(pendingCreateStorageKey, JSON.stringify(serialized));
    } catch {
      // Storage unavailable (quota or disabled): keep in-memory retention.
    }
  }

  /**
   * Acquires the retained key for an unchanged scope and payload, or allocates a fresh one inside
   * a bounded map. Returns null if invalidated while digesting.
   */
  async acquire(scope: string, title: string, body: string): Promise<AcquiredCreateKey | null> {
    const generation = this.#generation;
    const fingerprint = await this.#digest(JSON.stringify([scope, title, body]));
    if (generation !== this.#generation) {
      return null;
    }
    const existing = this.#pending.get(fingerprint);
    if (existing !== undefined) {
      return { fingerprint, requestId: existing, existed: true };
    }
    const stored = this.#readStored();
    const recovered = stored.get(fingerprint);
    if (recovered !== undefined) {
      this.#pending.set(fingerprint, recovered);
      trimEntries(this.#pending, this.#limit);
      return { fingerprint, requestId: recovered, existed: true };
    }
    const requestId = this.#generate();
    this.#pending.set(fingerprint, requestId);
    trimEntries(this.#pending, this.#limit);
    stored.set(fingerprint, requestId);
    trimEntries(stored, this.#limit);
    this.#writeStored(stored);
    return { fingerprint, requestId, existed: false };
  }

  /**
   * Returns the retained key for an unchanged scope and payload, allocates a fresh one,
   * or returns null if clear() invalidated this computation while digesting.
   */
  async forPayload(scope: string, title: string, body: string): Promise<string | null> {
    const entry = await this.acquire(scope, title, body);
    return entry?.requestId ?? null;
  }

  /** Removes one resolved payload's key while preserving other pending drafts. */
  clearEntry(fingerprint: string): void {
    this.#pending.delete(fingerprint);
    const stored = this.#readStored();
    stored.delete(fingerprint);
    this.#writeStored(stored);
  }

  /** Invalidates in-flight key allocations without removing persisted session storage. */
  invalidate(): void {
    this.#generation += 1;
    this.#pending.clear();
  }

  /** Clears all retained keys in memory and session storage and invalidates suspended calls. */
  clear(): void {
    this.invalidate();
    try {
      this.#storage?.removeItem(pendingCreateStorageKey);
    } catch {
      // Ignore storage errors on clear.
    }
  }
}
