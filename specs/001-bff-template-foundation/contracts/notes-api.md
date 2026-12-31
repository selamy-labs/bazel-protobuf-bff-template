# Contract: Example Notes API (`template.notes.v1`)

The schema in `proto/template/notes/v1/notes.proto` is the source of truth. This page adds behavior a
schema cannot state. Neutral by construction: no product domain, no external identifiers.

## Service `NoteService`

| RPC | Request | Response | Browser caller | E2E scenarios |
| --- | --- | --- | --- | --- |
| `CreateNote` | `note.title`, `note.body`, optional `request_id` | `note` | "New note" form | success; idempotent replay across lost reply; conflicting `request_id` → `already_exists`; invalid title (empty, >120); body too long; unauthenticated; unavailable |
| `GetNote` | `name` | `note` | "Open note" lookup | success; not found; other principal's note → not found; deadline exceeded |

Connect protocol over HTTP/1.1, with JSON and binary codecs; the browser uses JSON for
debuggability. TLS and HTTP/2 belong to whatever fronts the server in a deployment.

## Validation (protovalidate annotations, enforced by BFF)

- `title`: required, trimmed length 1–120.
- `body`: length ≤ 4,000.
- `request_id`: optional; when non-empty, matches `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`.
- `name`: matches `^notes/[a-z0-9-]{1,64}$`.

## Idempotency (`CreateNoteRequest.request_id`)

- **Scoping and replay**: Omitting `request_id` (empty string) is non-idempotent and creates a new
  note on every call. When `request_id` is non-empty, the BFF scopes it to `(subject, request_id)`
  by deriving a deterministic note ID (`id-<hex>`) and persisting with `PutIfAbsent`. Repeating
  `CreateNote` with the same principal, `request_id`, trimmed `title`, and `body` returns the
  original note without creating a duplicate. Another principal sending the same `request_id` is
  isolated and creates its own note.
- **Retention**: Deduplication currently compares against the stored note record itself, with no
  separate idempotency TTL or expiry job. A `request_id` is therefore retained for the lifetime of
  its stored note: until process restart with `--store=memory`, and persistently while the note
  remains stored with durable adapters (`--store=local`, `--store=object`).
- **Payload conflict (`already_exists`)**: Reusing a non-empty `request_id` for the same principal
  with a different trimmed `title` or different `body` fails with `already_exists` and does not
  modify the original note.
- **Requirement before adding update or delete RPCs**: Because deduplication inspects the stored
  note directly, note update or delete RPCs MUST NOT be added until the original create payload and
  outcome are recorded independently of mutable note state. Otherwise, a retried `CreateNote` could
  resurrect a deleted note or misclassify an edited note as an `already_exists` conflict.

## Error mapping (BFF → Connect code)

| Condition | Code | Detail |
| --- | --- | --- |
| validation failure | `invalid_argument` | `buf.validate.Violations` with field paths; browser maps to field messages |
| `CreateNote` `request_id` reused by the same principal with a different trimmed `title` or `body` | `already_exists` | conflict message; original note is unchanged |
| note absent or owned by another principal | `not_found` | none (no existence leak) |
| missing/invalid identity | `unauthenticated` | none |
| test identity in production mode | `unauthenticated` | none; startup also refuses this configuration |
| storage port unavailable | `unavailable` | retryable hint |
| request deadline exceeded | `deadline_exceeded` | none |
| anything else, including any other failure from storage or an authenticator | `internal` | generic message + correlation id; details only in server log |

## Deadlines

Server default 2 s, maximum 10 s per RPC; the client-supplied `Connect-Timeout-Ms` is honored up to
the maximum; the context propagates into the storage port.

## Compatibility rules

buf `FILE` breaking category against the immutable baseline SHA; field numbers are never reused
(reserved on removal); a wire-incompatible change requires `template.notes.v2`.
