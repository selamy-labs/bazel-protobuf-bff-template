# Story-level browser coverage audit

This audit is a source review against `origin/main` at `f9b9bb8ebe3ed072e9897ac61ea26e64401bb886`.
It changes documentation only. Registry status describes named witnesses, not a fresh execution or
proof that every requirement is complete. Spec 005 tasks T019–T022 and its FR-017/FR-018 acceptance
witnesses (`specs/005-browser-client/tasks.md`, `specs/005-browser-client/acceptance-matrix.md`)
trace the landed story suite. Existing acceptance matrices remain authoritative for their full scope.

The original audit predates Row 135. Main now has a real-server suite at both 1440×900 and 375×812,
a layered registry, and a shared fake/Go contract test. The older browser and image witnesses remain
useful but have the limitations below. No evidence here authorizes deletion, weakening a test, or
changing a publication obligation.

## Current registry and story suite

`specs/story-matrix.json` is the current registry, not a complete reconciliation of every requirement.
The following table transcribes its witness statuses: **active** means registered, not independently
verified here; **blocked** means that witness is explicitly blocked, even where another witness is
active. The table does not convert an active witness into a claim of full clause coverage. Browser
files are under `web/e2e/stories/`; exact titles and reasons are in the registry.

| Clause | Registry status | Named witnesses |
| --- | --- | --- |
| `001-FR-001` | active | browser: `web/e2e/stories/signin.spec.mjs`; browser: `web/e2e/stories/backend.spec.mjs`; transport: `//web/e2e:connect_conformance_test`; nfr: `//web/lint:bff_only_witness_test` |
| `001-FR-006` | active | browser: `web/e2e/stories/signin.spec.mjs`; transport: `//bff/transport:transport_test`; nfr: `//web/app:bundle_test` |
| `001-FR-008` | active | browser: `web/e2e/stories/signin.spec.mjs`; browser: `web/e2e/stories/privacy.spec.mjs`; browser: `web/e2e/stories/faults.spec.mjs`; browser: `web/e2e/stories/backend.spec.mjs`; transport: `//web/e2e:defect_e2e_test` |
| `004-FR-001` | active | browser: `web/e2e/stories/signin.spec.mjs`; browser: `web/e2e/stories/backend.spec.mjs`; transport: `//bff/transport:transport_test`; transport: `//web/e2e:connect_conformance_test` |
| `004-FR-004` | active | browser: `web/e2e/stories/privacy.spec.mjs`; browser: `web/e2e/stories/persistence.spec.mjs`; transport: `//bff/transport:transport_test`; transport: `//web/e2e:notes_privacy_e2e_test` |
| `004-FR-006` | active | browser: `web/e2e/stories/faults.spec.mjs`; transport: `//bff/transport:transport_test` |
| `004-FR-008` | active | browser: `web/e2e/stories/signin.spec.mjs`; browser: `web/e2e/stories/persistence.spec.mjs`; transport: `//bff/identity:identity_test` |
| `005-FR-002` | active | browser: `web/e2e/stories/signin.spec.mjs`; browser: `web/e2e/stories/faults.spec.mjs`; transport: `//web/e2e:notes_e2e_test` |
| `005-FR-005` | active | browser: `web/e2e/stories/signin.spec.mjs`; browser: `web/e2e/stories/persistence.spec.mjs`; browser: `web/e2e/stories/backend.spec.mjs`; transport: `//web/e2e:notes_e2e_test` |
| `005-FR-014` | active | transport: `//web/e2e:connect_conformance_test`; transport: `//web/e2e:connect_fake_test` |
| `005-NFR-layout` | active | browser: `web/e2e/stories/signin.spec.mjs`; browser: `web/e2e/stories/privacy.spec.mjs`; browser: `web/e2e/stories/persistence.spec.mjs`; browser: `web/e2e/stories/faults.spec.mjs`; browser: `web/e2e/stories/backend.spec.mjs`; nfr: `//web/e2e:story_registry_test` |
| `009-FR-002` | active | image: `//bff/cmd/bff:image_test` |
| `009-IMG-14` | active | image: `tools/checks/image_runtime.sh`; image: `//:image_runtime_test` |
| `012-FR-016` | active + blocked | browser: `web/e2e/stories/signin.spec.mjs`; transport: `//web/e2e:signin_e2e_test`; nfr: `//web/app:bundle_test`; browser: blocked (specs/012-hosted-example T017 (live hosted journey); template operator (recorded operator gate)) |
| `012-FR-015` | active | browser: `web/e2e/stories/privacy.spec.mjs`; transport: `//bff/cmd:binaries_test` |
| `012-FR-022` | active | browser: `web/e2e/stories/persistence.spec.mjs`; transport: `//bff/adapters/store/local:local_test`; transport: `//web/e2e:local_stack_e2e_test` |
| `012-FR-014` | blocked | browser: blocked (specs/012-hosted-example T017 (live hosted journey); template operator (recorded operator gate)); image: blocked (specs/012-hosted-example T017 (deployed digest readback); template operator (recorded operator gate)) |
| `013-FR-004` | active | browser: `web/e2e/stories/persistence.spec.mjs`; transport: `//web/e2e:cli_web_roundtrip_e2e_test` |
| `013-FR-006` | blocked | browser: blocked (issues #30-#32; template operator (recorded operator gate)) |

`web/e2e/playwright.stories.config.mjs` defines both projects; `web/e2e/BUILD.bazel` defines
`//web/e2e:stories_e2e_test`, `//web/e2e:story_registry_test`, and
`//web/e2e:story_controls_test`, enrolled in `tools/checks/required_tests.txt`. Static checks and the
execution reporter reject missing, skipped, duplicate, orphaned or unbound executions; controls
exercise forged and late evidence (`docs/quality/story-suite.md`, registry gate section). This is a
structural and execution gate, not independent semantic certification of every clause. The suite's
five files contain six stories: signed-out refusal and sign-in/create/reload/open
(`web/e2e/stories/signin.spec.mjs`); two-account privacy (`privacy.spec.mjs`); local-store restart
(`persistence.spec.mjs`); fault outcomes (`faults.spec.mjs`); and gRPC backend restart
(`backend.spec.mjs`). Those last four paths are in `web/e2e/stories/`. The sign-in story checks both
title and body after a reload at lines 66–72. The local issuer is a protocol fixture, not a live
provider. Browser emulation is not a real mobile device.

The harness (`web/e2e/stories/harness.mjs`) observes errors and requests before navigation and uses
material-state checkpoints, per-journey origins, overflow and 44px phone controls. Its documented
quiet period is bounded, so events after that observation window are not established
(`docs/quality/story-suite.md`, The harness). Layout checks alone do not prove unclipped text,
unobscured touch/keyboard interaction, focus or other breakpoints.

## Additional obligations and gaps

The registry's active entries do not imply acceptance of every clause in the underlying specs.
`docs/quality/story-suite.md` identifies unregistered clauses, including 001-FR-002, 004-FR-003,
FR-005, FR-007 and 005-FR-014 without browser stories; the last has transport witnesses in the
registry. Reconcile all approved spec clauses and acceptance-matrix rows before claiming completeness.

| Obligation | Evidence or gap on main |
| --- | --- |
| 009-US4 image descriptor closure, platform, entrypoint, digest and actual runtime | `specs/009-bff-image/spec.md` US4 and `specs/009-bff-image/acceptance-matrix.md` IMG-12–IMG-16; `//bff/cmd/bff:image_test` and `tools/checks/image_runtime.sh` are named witnesses. Matrix says actual same-artifact runtime and required CI qualification remain pending; source execution is not image qualification. |
| 012-US4 verified identity, non-default port, managed-store adapter contract and owner-only restart survival | `specs/012-hosted-example/spec.md` US4; FR-015–018 in `specs/012-hosted-example/acceptance-matrix.md`. Registry `012-FR-016` has active local witnesses and blocked live provider; managed-store and hosted proof remain separate. Its restart requirement and edge-case wording need reconciliation (spec 012 US4/edge cases); local-store restart is not managed-store proof. |
| 012-US5 print URLs, sign in, create/read, stop every process, restart/reset, configuration-only port change and reject bad configuration | `specs/012-hosted-example/spec.md` US5; `web/e2e/local-stack.spec.mjs` and `//tools/dev:dev_test` as cited by `specs/012-hosted-example/acceptance-matrix.md` FR-020–023. Check each acceptance clause separately; a local development identity is not real-provider sign-in. |
| 005 unknown-field browser rendering | `specs/005-browser-client/spec.md` edge cases; `web/client/errors.test.ts` is a unit witness, not a browser rendering witness. |
| 005 in-flight double submit and stale success | `web/e2e/notes.spec.mjs:238` counts observed requests after display without holding the first request or independent duplicate readback. At `:135` the 2.5-second wait does not recheck the newer body after the wait. Both remain gaps in the asserted race guarantees. |
| 005 open outcome | `web/e2e/notes.spec.mjs:38` checks title before open and body after; `web/e2e/same-origin-journey.mjs:38` creates as one subject then checks another's refusal, not owner reopen. `web/e2e/signin.spec.mjs:65` checks a heading after open without clearing the previous result. The newer `web/e2e/stories/signin.spec.mjs:66` clears it via reload and checks title and body. |
| 005 deadline on actual image | `web/e2e/runtime.spec.mjs:102` plants a broken RPC and seeds a session; its 504 is a useful negative control, not a normal signed-in production deadline journey. |
| timing | `web/e2e/notes.spec.mjs:146`, `web/e2e/signin.spec.mjs:136`, and `web/e2e/same-origin-journey.mjs:103` use fixed waits or timers; deterministic completion signals or controlled clocks remain desirable. |

## Preservation and replacement ledger

No test or evidence pipeline is proposed for deletion in Phase 1. This is a preservation inventory,
not a completed replacement map. Before any later retirement, enumerate every assertion, negative
control, fixture and publication behavior across browser, transport, image, lifecycle and evidence
layers; for each identify executable replacement(s), required configuration, CI gate, fault sensitivity
and non-skipped passing execution on main, or a reviewed redundancy rationale. Mappings may be
many-to-many. Until then every row below remains in force.

| Existing obligation and witness | Required preservation / replacement work |
| --- | --- |
| Revision/build provenance, matched before/after state and mobile captures; malformed media rejection | `specs/005-browser-client/acceptance-matrix.md` FR-015 and `//web/e2e:video_evidence_test`; retain exact provenance, state, viewport and media validation controls. |
| Failure-safe publication and successful bounded representative media; CI parity | Same matrix FR-016, `//:web_video_evidence_script_test`, `//:ci_parity_test`, `tools/checks/web_video_evidence.sh` and `.github/workflows/ci.yml`; keep successful media as well as failure behavior. Failure-only traces are not a replacement. |
| gRPC HTTP/2 owner identity, CLI refusal, outage and restart recovery | `//web/e2e:grpc_save_reopen_e2e_test` and `web/e2e/grpc-save-reopen.mjs`; retain all wire, process, negative and recovery assertions, not only UI text. |
| Owner/foreign/absent privacy and transport ledger | `//web/e2e:notes_privacy_e2e_test` and `web/e2e/notes-privacy.spec.mjs`; preserve each control and ledger assertion. |
| Story evidence envelope | `tools/ci/story_evidence.py`, `tools/ci/tests/test_story_evidence.py`, `specs/007-ci-parity-evidence/acceptance-matrix.md` SE-001 and `specs/007-ci-parity-evidence/tasks.md` T030: preserve revision, digest and ledger checks and their failure behavior; hosted artifact inspection remains pending. Integrity checks do not prove story content: the solid-white fixture accepted in the test demonstrates that boundary. |
| Image and same-origin controls | `//web/e2e:image_runtime`, `web/e2e/runtime.spec.mjs`, `web/e2e/same-origin-journey.mjs`; retain image and source variants and each negative control until their equivalence is demonstrated. |
| Fixture lifecycle | `web/e2e/notes.spec.mjs`, `web/e2e/cli-web-roundtrip.spec.mjs`, `web/e2e/grpc-save-reopen.spec.mjs`: preserve cleanup and startup-failure assertions even if moved. |

The mocked recording's mutations below establish insensitivity of that flow to the particular
faults, not redundancy of the real gRPC journeys, media pipeline or all recording assertions.
`web/e2e/connect-fake.test.mjs` alone tests the fake against its own expectations. Main now also has
`web/e2e/connect-conformance.test.mjs`, run by `//web/e2e:connect_conformance_test`, with shared
success, validation, privacy, authentication and unavailable cases against fake and real Go BFF
(`specs/005-browser-client/acceptance-matrix.md` FR-014). This is scoped parity for those cases,
not proof of universal equivalence.

## Conditional suite direction

Build additively on the existing registry and harness. Reconcile authoritative requirements to
scenario-level assertions and multiple layered witnesses, including negative and boundary cases;
review clause-to-assertion bindings and use representative red-before-green faults with provenance and
remaining untested clauses. Do not equate filenames, one mutation, or registry presence with complete
coverage. Keep role-appropriate isolated identity state, real process/wire/image checks and explicit
blocked live-provider/deployment witnesses. Live-provider cases need an owner, environment, cadence,
required cases and evidence before they can be claimed; no live run is implied here.

At each material screen collect continuous errors and requests, enforce allowed origins and layout,
and test real pointer and keyboard interaction, focus, hit testing and applicable visual properties.
Use controlled barriers and clocks for races; reauthenticate where needed and independently read back
owner state and isolation. Role/label locators improve semantics but still couple to markup and copy;
retain necessary geometry and visual assertions. Both configured viewports are emulations, not a
substitute for other required widths or native devices.

Existing FR-015/016 media requirements remain active. A future revision-bound evidence result would
need approved storage, fork access and identity, retention/quota, fail-closed upload and verified
retrieval/readback, media validation, revision and tested-merge SHA, build/image digest, run/attempt,
scenario counts and hashes. The storage and supersession decision remains blocked on operator/product
authority; neither an off-site receipt nor a main-only walkthrough proves a PR's media. Phase 2 may
expand coverage and implement a verified contract; Phase 3 may retire witnesses only after the ledger
and approval gates above. The template/pilot owner must resolve the disposition of fake parity and
wire/restart/image witnesses; until then preserve them.

## Historical proof by breaking

The following results are retained from the original audit, performed on its earlier base. They were
not rerun against the main revision identified above. Their scope is the named targets and injected
faults only; they do not prove full story coverage or justify deleting a witness.

Each break was made in the working tree of a local branch `scratch/break-proof`, cut from this
branch's base `a3f2fa0`. Each was reverted before the next break. The branch was deleted afterwards
and nothing from it was pushed. The host has no usable Docker daemon, so `image_runtime` was not run.

Control, on the unmodified tree:

```text
$ tools/bootstrap/bazel.sh test --config=weak-isolation //web/e2e:notes_e2e_test //web/e2e:video_evidence_test --test_output=errors
//web/e2e:notes_e2e_test                                                 PASSED in 5.7s
//web/e2e:video_evidence_test                                            PASSED in 5.0s
Executed 2 out of 2 tests: 2 tests pass.
```

### 4.1 005-US1.2: the opened note shows its body

```diff
--- a/web/app/App.tsx
+++ b/web/app/App.tsx
@@ -39,7 +39,7 @@ function Outcome({ view }: { view: View }): ReactElement | null {
         <section data-testid="note" aria-live="polite">
           <h2>{view.note.title}</h2>
           <p data-testid="note-name">{view.note.name}</p>
-          <p data-testid="note-body">{view.note.body}</p>
+          <p data-testid="note-body">{view.note.title}</p>
         </section>
```

```text
$ tools/bootstrap/bazel.sh test --config=weak-isolation //web/e2e:notes_e2e_test //web/e2e:video_evidence_test --test_output=errors
  ✘   1 web/e2e/notes.spec.mjs:38:1 › creates a note and opens it by name (5.4s)
  ✘  15 web/e2e/notes.spec.mjs:135:1 › a newer open supersedes a hanging one, whose outcome never shows (5.3s)
  ✘  17 web/e2e/notes.spec.mjs:171:1 › the keyboard alone creates a note and opens it, with focus visible throughout (5.2s)
    Error: expect(locator).toHaveText(expected) failed
    Expected: "milk"
    Received: "Shopping"
//web/e2e:video_evidence_test                                            PASSED in 5.5s
//web/e2e:notes_e2e_test                                                 FAILED in 12.8s
Executed 2 out of 2 tests: 1 test passes and 1 fails locally.
```

Result: `notes_e2e_test` catches the break by its visible text. **`video_evidence_test` passes and is
insensitive to this particular fault.** Its "reloaded-opened" step only waits for `note-body` to exist
(`web/e2e/record-notes-video.mjs:73`).

### 4.2 005-US2.2 / 004-US1.3: another person's note reads as not found

```diff
--- a/bff/adapters/memory/store.go
+++ b/bff/adapters/memory/store.go
@@ -44,6 +44,11 @@ func (s *Store) Get(ctx context.Context, owner, id string) (ports.Note, error) {
     s.mu.RLock()
     defer s.mu.RUnlock()
     note, ok := s.notes[key{owner, id}]
+	for k, n := range s.notes {
+		if k.id == id {
+			note, ok = n, true
+		}
+	}
     if !ok {
```

```text
$ tools/bootstrap/bazel.sh test --config=weak-isolation //web/e2e:notes_e2e_test //web/e2e:video_evidence_test //web/e2e:hosted_e2e_test //web/e2e:local_stack_e2e_test --test_output=errors
  ✘   8 web/e2e/notes.spec.mjs:84:1 › another principal's note reads as not found (5.3s)
    Locator: getByTestId('failure')
    Expected: "Not found."
    Error: element(s) not found
//web/e2e:hosted_e2e_test                                                PASSED in 3.9s
//web/e2e:local_stack_e2e_test                                           PASSED in 2.0s
//web/e2e:video_evidence_test                                            PASSED in 5.7s
//web/e2e:notes_e2e_test                                                 FAILED in 9.3s
Executed 4 out of 4 tests: 3 tests pass and 1 fails locally.

$ tools/bootstrap/bazel.sh query 'somepath(//web/e2e:video_evidence_test, //bff/adapters/memory)'
(empty: no dependency path)
```

Result: exactly one browser test catches the break. Two of the passes are explained, not tautological:

- `hosted_e2e_test` has no cross-owner scenario.
- `local_stack_e2e_test` runs `--store=local`, a different adapter, although it does depend on the
  memory package.

**The video flow's "cross-subject-denied" step passes**, and the empty `somepath` shows that it cannot
depend on the server's isolation at all. That makes it insensitive to this particular fault.

### 4.3 005-US2.3: unavailable reads as "try again"

```diff
--- a/web/client/errors.ts
+++ b/web/client/errors.ts
@@ -62,7 +62,7 @@ export function toFailure(reason: unknown): Failure {
     case Code.Unauthenticated:
       return { kind: "unauthenticated" };
     case Code.Unavailable:
-      return { kind: "unavailable" };
+      return { kind: "not_found" };
     case Code.DeadlineExceeded:
       return { kind: "deadline" };
```

```text
$ tools/bootstrap/bazel.sh test --config=weak-isolation //web/e2e:notes_e2e_test //web/e2e:video_evidence_test //web/e2e:hosted_e2e_test //web/e2e:grpc_save_reopen_e2e_test //web/client:client_unit_test --test_output=errors
  ✘  1 web/e2e/grpc-save-reopen.spec.mjs:20:1 › seeded user saves via browser, reads via CLI, sees unavailable during owner stop, and reopens after restart (6.8s)
  ✘  10 web/e2e/notes.spec.mjs:101:1 › storage unavailable on create (5.2s)
    Expected: "The service is unavailable. Try again."
    Received: "Not found."
  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:
    actual: 'not_found',
    expected: 'unavailable',
//web/e2e:hosted_e2e_test                                                PASSED in 3.9s
//web/e2e:video_evidence_test                                            PASSED in 6.0s
//web/client:client_unit_test                                            FAILED in 0.4s
//web/e2e:grpc_save_reopen_e2e_test                                      FAILED in 8.5s
//web/e2e:notes_e2e_test                                                 FAILED in 9.5s
Executed 5 out of 5 tests: 2 tests pass and 3 fail locally.
```

Result: the break is caught by the store-fault browser test and the gRPC-owner browser test, and by the
unit test. `web/e2e/notes.spec.mjs:126` (stopped server) still passes, as it should. A refused
connection reaches the page as a `TypeError`, which `web/client/errors.ts:55` maps separately, so that
test covers a different path. The same applies to `:252`. **The video flow's "service-unavailable"
step passes while showing "Not found."** (`web/e2e/record-notes-video.mjs:86-88`), so it is tautological
for this story.


## Review response (Codex adversarial brief)

| Finding | Change in this file |
| --- | --- |
| 1 | **Preservation and replacement ledger** retains and maps transport, privacy, lifecycle and evidence obligations; no deletion is proposed. |
| 2 | **Current registry and story suite** and **Additional obligations and gaps** enumerate registry witnesses and the omitted 009/012 obligations; completeness requires clause review. |
| 3 | **Additional obligations and gaps** qualifies reopen, production, double-submit and stale-result assertions and identifies the newer reload witness. |
| 4 | **Additional obligations and gaps** labels the seeded image deadline a negative control. |
| 5 | **Preservation and replacement ledger** and **Conditional suite direction** retain successful media and publication controls, explain integrity limits and block unapproved storage migration. |
| 6 | **Preservation and replacement ledger** distinguishes fake-only tests from the newer shared fake/Go conformance cases and scopes parity. |
| 7 | **Current registry and story suite**, **Additional obligations and gaps**, and **Conditional suite direction** specify layout/interaction limits, emulation, locator coupling and deterministic timing. |
