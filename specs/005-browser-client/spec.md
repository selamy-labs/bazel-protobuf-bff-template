# Feature Specification: Browser Client and End-to-End Tests (M4)

**Feature Branch**: `005-browser-client`

**Created**: 2026-10-31

**Status**: Delivered. Current status is in the [index](../README.md)

**Input**: User description: "M4: a minimal React and TypeScript form and lookup using generated
Connect clients, and a real browser driven through the real transport against the real server,
covering success, field validation, not found, cross-principal isolation, unavailable, deadlines,
unauthenticated and cookie-only behavior, and internal errors with only a correlation ID. Exact-origin
CORS with no credential cookies. A deliberately broken error mapping must fail the named scenario."

**Parent**: [001 spec of specs](../001-bff-template-foundation/spec.md), milestone M4. This spec
covers parent tasks T025, T030–T032 and T039–T042, and parent requirements FR-001, FR-002 and FR-008.

## User Scenarios & Testing *(mandatory)*

### User Story 1 - A person creates and opens a note in a browser (Priority: P1)

A person opens the page, creates a note and sees its server-assigned name, then opens it by name.

**Why this priority**: this is the working behavior the template exists to show.

**Independent Test**: a real browser loads the built page and completes the flow against the real
server, across two origins.

**Acceptance Scenarios**:

1. **Given** a valid title, **When** the form is submitted, **Then** the page shows the new note's
   name and stored title.
2. **Given** a note's name, **When** it is looked up, **Then** the page shows the note.

---

### User Story 2 - Each failure reads as what happened (Priority: P1)

Each contract error reaches the person as its own outcome. Invalid input appears on the field. A
foreign note reads exactly like an absent one. An internal failure shows only a correlation ID.

**Why this priority**: typed failures are what the contract promises the browser.

**Independent Test**: each scenario is forced through the real browser, and the visible text is
checked. A deliberately broken error mapping must fail the matching scenarios and only those.

**Acceptance Scenarios**:

1. **Given** an empty or over-long title, or an over-long body, **Then** the message appears on that
   field.
2. **Given** an absent note or another person's note, **Then** both show the same not-found text.
3. **Given** storage is unavailable or the server is stopped, **Then** the page says to retry.
4. **Given** the call takes too long, **Then** the page says so.
5. **Given** no identity, **Then** the page says authentication is required.
6. **Given** an unexpected failure, **Then** the page shows a correlation ID, and no internal text.

---

### User Story 3 - The browser boundary holds (Priority: P1)

Requests from another origin are refused by the browser, and a cookie gives no access.

**Why this priority**: the security boundary is only real if a real browser enforces it.

**Independent Test**: a page on a disallowed origin calls the server, and a page sends a credentialed
request carrying only a cookie.

**Acceptance Scenarios**:

1. **Given** a page on a disallowed origin, **Then** the browser blocks the call.
2. **Given** a cookie and no credential, **Then** a credentialed browser request is blocked, and the
   same request outside CORS is refused as unauthenticated.

---

### User Story 4 - One command runs the app (Priority: P2)

A developer runs one command and gets the app locally, with test identity clearly labeled.

**Why this priority**: an adopter's first experience is running it.

**Independent Test**: start the command and complete the flow.

**Acceptance Scenarios**:

1. **Given** a fresh clone, **When** the command runs, **Then** the page and server start on local
   addresses, and the page is labeled as using test identity.
2. **Given** the production build, **Then** it contains no test identity.

### Edge Cases

- A second submit while one is in flight does not create a second note.
- A previous outcome does not stay on screen after a new action.
- Field messages clear once the input is valid.
- A violation on an unknown field still shows a general message.
- The browser's missing host libraries fail with a clear message, never a skip.

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: The page MUST call both RPCs only through generated clients.
- **FR-002**: Each RPC MUST have a production browser caller and a passing browser scenario for a
  success and a failure.
- **FR-003**: Client code MUST map each contract error to one distinct UI outcome.
- **FR-004**: Field violations from the server MUST appear on their fields. The server stays the only
  validator.
- **FR-005**: Browser tests MUST run a pinned browser against the real server binary, under the
  build's test runner, across two origins.
- **FR-006**: The browser and everything it loads MUST be pinned, and MUST NOT depend on host
  libraries beyond the C library.
- **FR-007**: A broken error mapping MUST fail the matching named scenarios and only those.
- **FR-008**: The production web build MUST contain no test identity, and the dev build MUST label it
  on screen.
  - Superseded (2026-12-08): the `test-identity` dev build label applies strictly to the loopback local development harness (`//tools/dev`); hosted DEV serves the production web bundle with real OIDC sign-in and matches production visually and functionally (zero UAT pill, zero test banner, zero form footers, zero fake sign-in).
  - Source (2026-12-08): "Hosted DEV matches production: zero UAT pill, test banner, or form footers."
- **FR-009**: One command MUST start the server and page for local use.
- **FR-010**: These tests MUST join the verifier's required inventory, and the fresh-clone witness
  MUST cover the browser path.

- **FR-011**: On Linux, the verifier's preflight MUST stop before any build when glibc is below the
  documented floor, or when it cannot confirm glibc, and MUST say how to get a supported host. The
  weak-isolation opt-in MUST NOT bypass this. macOS is out of this check.
- **FR-012**: The build MUST NOT detect or use a host C compiler. Every target MUST analyze with no
  compiler on `PATH`, and a C consumer MUST fail on every host until it declares a pinned toolchain.
- **FR-013**: Fonts and font configuration MUST come from the pinned browser tree, never from the
  host. The smoke MUST lay out and paint text with them, and MUST show that the same render fails
  by name without them.
- **FR-014**: Test-only browser evidence tooling MUST provide a conforming stateful Protobuf/Connect
  fake (`web/e2e/connect-notes-fake.mjs`) speaking the generated `NoteService` schemas with Unicode
  code-point validation bounds, persistence across reloads/restarts, cross-subject denial, and
  unavailability faults, verified directly by the generated Connect client (`#27`).
- **FR-015**: Test-only browser evidence tooling MUST pin Playwright's matching static FFmpeg by
  SHA-256 (`//tools/browser:browser`) and provide a reusable Playwright video evidence config,
  recorder, and fail-closed validator (`web/e2e/playwright.video.config.mjs`,
  `web/e2e/video-evidence.mjs`, `web/e2e/record-notes-video.mjs`) supporting single-revision
  representative smoke and explicit dual-revision comparative `before-after` captures, inspecting
  actual WebM video track dimensions and PNG headers, enforcing synthetic-only and byte bounds, and
  allowing derivative apps to adopt the same recipe without copying a second framework (`#27`).
- **FR-016**: The single-command recorder (`tools/checks/web_video_evidence.sh`) wired into the
  existing `e2e` CI leg MUST stage captures outside the artifact directory and publish media and
  `manifest.json` ONLY after validation succeeds while preserving failure logs and receipts, and
  MUST keep hosted sign-in/provider/live release smoke (`#20`) and downstream `#29` CLI/web
  acceptance distinct (`#27`).
- **FR-017**: Interactive stories MUST drive the real page against a real server (the production
  bundle and server with an issuer behind a redirect; the development bundle and server over its
  in-process stores; or the development bundle and server with the fake Notes gRPC owner behind the
  server on its own loopback port, reached only by the server) at both `1440x900` and `375x812`,
  with no request interception, routed responses or credentials injected into the browser. Every material screen MUST be checked for horizontal overflow,
  44px touch targets at the phone viewport, non-production wording, undeclared errors and requests
  outside the journey's origins (Row 135). A story's final check MUST run after its pages are
  drained and closed, so an error after the last checkpoint fails it.
- **FR-018**: `specs/story-matrix.json` MUST name, per clause of specs 001, 004, 005, 009, 012 and
  013, its witnesses by layer (`browser`, `transport`, `image`, `nfr`), each active or explicitly
  `blocked` with an owner and target. A gate MUST fail, statically and on what executed, when a
  story is skipped, `fixme`, empty, unexecuted at either viewport, or orphaned in either direction;
  when an execution's file, `describe` path, title and viewport repeat; and when its checkpoints
  are not the harness's own signed evidence (Row 135).

### Key Entities

- **Outcome**: what the page shows for a call: a note, field messages, or one failure kind.
- **Credential source**: where the page gets its `Authorization` value.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: A fresh clone with only the documented prerequisites passes every browser scenario.
- **SC-002**: 100% of RPCs have a production caller, one success and one typed failure in a browser.
- **SC-003**: The broken-mapping variant fails exactly its expected scenarios.
- **SC-004**: 0 occurrences of test identity in the production web bundle.

## Assumptions

- The UI is deliberately minimal: one form and one lookup, with no styling system.
- A production credential source is an adopter's work. The production build reports that sign-in is
  not configured, and its calls are refused. (Superseded (2026-12-08): `web/app/signin/` provides real OIDC authorization-code PKCE sign-in for hosted DEV and production; `test-identity` stays strictly loopback local development only.)
- The server and page run on different origins, which makes CORS real in tests.
- Chromium only. Firefox and WebKit are a later addition.
- The hermetic browser is pinned for Linux x86_64 only. Other hosts fail with a clear message.
- Limits carried from M1–M3 still apply. macOS and hosted CI remain unverified.
