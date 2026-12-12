# Story-level browser coverage audit

Scope: which user stories in this repository are proven by a browser or real-image test in CI, how
strongly, and what the suite should look like if the story list were the suite. This page records an
audit only. It adds no tests and changes no product or test code. All file and line citations refer to
the tree this page was committed on. Every claim about a test was read from the source, and the three
proof-by-breaking runs in section 4 were executed locally.

Verdict in one paragraph: the browser stories of specs 001, 004 and 005 have strong witnesses. Those
witnesses assert user-visible text in a real browser against the real Go server, and each of the three
breaks below was caught by at least one of them. **No browser test runs at 1440x900 or at 375x812.** Every Playwright
target uses the default 1280x720, because `web/e2e/playwright.config.mjs` sets no viewport. The only
narrow-width capture (390x844) is the video recorder, and that recorder drives the web client against a
JavaScript Connect fake that **replaces** the server. It asserts no outcome text. It passed all three
breaks, so it is tautological as story evidence.

## 0. Terms

- **Real stack**: the built web bundle is served by `web/serve/serve.mjs`, and a real browser (the pinned
  `chrome-headless-shell`) talks to a real Go server binary. The only fakes are ones the server itself
  calls: the store, fault injection, or the gRPC Notes owner. The test uses no HTTP fake and no browser
  network interception.
- Stack letters used in the map:
  - **D**: `//web/app:dist_dev` with `//bff/cmd/bff-dev`. This is the real Go server in its development
    composition: the memory store, the `test-identity.*` bearer, and `fault-*` subjects that inject store
    failures behind the server. The page and the server run on two origins. Started by
    `web/e2e/stack.mjs:102`.
  - **P**: `//web/app:dist` (the production bundle) with `//bff/cmd/bff` (the production binary), whose
    verifier points at the local OIDC issuer fixture `web/e2e/issuer.mjs`. The browser does visit the
    issuer's page, because the sign-in redirect requires it. That makes the issuer the one fake the
    browser reaches outside the server. Started by `web/e2e/stack.mjs:121`, or same-origin with
    `--web-root` in `web/e2e/single-origin.spec.mjs:83`.
  - **I**: the actual OCI image from `//bff/cmd/bff:image_archive`, loaded into a local Docker daemon. It
    uses the same issuer fixture plus a discard OTLP receiver (`web/e2e/runtime.spec.mjs:12`).
  - **L**: the one-command launcher `//tools/dev` (`bff-dev` with `--store=local`, plus `web/serve`).
  - **G**: `bff-dev` with a gRPC store, backed by the stateful fake Notes gRPC owner
    `//bff/testing/grpcstore/cmd:fake-notes-grpc` (behind the server), plus the Python CLI.
  - **V**: `//web/app:dist_dev` against `web/e2e/connect-notes-fake.mjs`, a Node HTTP server that speaks
    the Connect protocol **in place of the Go server**. This is a mocked server, so it is not a real stack.
- **CI**: every target below runs in the `e2e` job (`.github/workflows/ci.yml:70`). The verifier selects
  them by `tools/verify.sh --shard=e2e` (`.github/workflows/ci.yml:100`) from
  `tools/checks/required_tests.txt`. The real-image run is `tools/checks/image_runtime.sh`
  (`.github/workflows/ci.yml:111`, target `//web/e2e:image_runtime`). The video recorder is
  `tools/checks/web_video_evidence.sh` (`.github/workflows/ci.yml:112`, target
  `//web/e2e:record_video_evidence`).
- Enrollment lines in `tools/checks/required_tests.txt`:
  - `browser_smoke_test` :43
  - `defect_e2e_test` :44
  - `local_stack_e2e_test` :45
  - `notes_e2e_test` :46
  - `hosted_e2e_test` :47
  - `signin_e2e_test` :48
  - `same_origin_e2e_test` :49
  - `connect_fake_test` :50
  - `video_evidence_test` :51
  - `cli_web_roundtrip_e2e_test` :86
  - `grpc_save_reopen_e2e_test` :99
  - `notes_privacy_e2e_test` :100
- **Viewport**: Playwright's default 1280x720 unless stated. `web/e2e/playwright.config.mjs:17-21` sets
  no `viewport`, and no spec overrides it except the two gRPC recordings, which set 1280x720
  explicitly (`web/e2e/grpc-save-reopen.mjs:383`, `web/e2e/notes-privacy.spec.mjs:380`).
  `web/e2e/video-evidence.mjs:25-26` defines 1280x720 and 390x844. Neither 1440x900 nor 375x812
  appears in any test, fixture or config file.

## 1. Stories

IDs are formed as spec number, story number and, where needed, scenario number. For example, 005-US2.3
is specs/005 User Story 2, scenario 3. They are stable as long as the spec headings are stable. Only
stories with a browser-observable or running-image outcome are listed. The others are listed at the end
of this section with the reason they are out of scope.

| ID | Source | Actor | Goal | Observable outcome |
| --- | --- | --- | --- | --- |
| 001-US1 | `specs/001-bff-template-foundation/spec.md:72` | new developer | clone, bootstrap, run the example | valid item stored and shown (.2, :90); field-specific validation message (.3, :92); distinct not-found (.4, :95); retryable unavailable within deadline (.5, :97); a broken error class fails the e2e test, naming the scenario (.6, :99) |
| 004-US1 | `specs/004-go-bff/spec.md:21` | identified caller | store and read own notes | server-assigned name and time; another caller's note is indistinguishable from an absent one |
| 004-US2 | `specs/004-go-bff/spec.md:41` | caller | typed failures that leak nothing | `invalid_argument` with fields; `unavailable`; `internal` with only a correlation ID; a panic gives the same shape and the server keeps serving |
| 004-US4 | `specs/004-go-bff/spec.md:82` | caller / operator | identity fails closed | no credential, a cookie or a malformed credential gives `unauthenticated`; production refuses to start with a test identity or no verifier |
| 004-US5 | `specs/004-go-bff/spec.md:104` | browser on some origin | only the configured origin is allowed | exact origin echoed with no credentials; other origins get no allow-origin header |
| 005-US1 | `specs/005-browser-client/spec.md:20` | person in a browser | create a note, then open it by name | page shows the new name and stored title (.1, :31); page shows the note (.2, :33) |
| 005-US2 | `specs/005-browser-client/spec.md:37` | person in a browser | each failure reads as what happened | field message (.1, :49); same not-found text for absent and foreign notes (.2, :51); "retry" for unavailable or stopped (.3, :52); "took too long" (.4, :53); authentication required (.5, :54); correlation ID only (.6, :55) |
| 005-US3 | `specs/005-browser-client/spec.md:59` | page on another origin | browser boundary holds | call blocked (.1, :70); a cookie-only credentialed request is blocked, and the same request outside CORS gives `unauthenticated` (.2, :71) |
| 005-US4 | `specs/005-browser-client/spec.md:76` | developer | one command runs the app | page and server on local addresses, page labeled as test identity (.1, :86); production build has no test identity (.2, :88) |
| 005-EDGE | `specs/005-browser-client/spec.md:92-96` | person in a browser | edge behavior | no duplicate on a double submit (:92); a stale outcome is cleared (:93); field messages clear (:94); an unknown-field violation shows a general message (:95); a missing browser library fails loudly (:96) |
| 009-US2 | `specs/009-bff-image/spec.md:31` | adopter | image refuses with no verifier | exit 1 with the exact refusal, serves nothing |
| 009-US4 | `specs/009-bff-image/spec.md:106` | adopter | one image serves UI and Connect on one origin | UI assets and a successful plus a typed-failure journey on that artifact; wrong image, missing assets, wrong `PORT` or broken RPC fail acceptance (:134-137) |
| 012-US4 | `specs/012-hosted-example/spec.md:63` | visitor | real identity, store and port | verified subject; wrong issuer, audience, expiry or signature refused (.1, :73); bundle has no test identity and has a sign-in path (.2, :74); a note survives a restart for its owner only (.3, :75) |
| 012-US5 | `specs/012-hosted-example/spec.md:77` | developer | whole stack locally with one command | URLs printed, sign in, create, read (.1, :87); a bad port or profile fails first (.2, :88); stop, restart persistence, reset (.3, :89) |
| 013-US1 | `specs/013-reference-clients/spec.md:29` | CLI user and browser user | share notes across clients | CLI-to-web and web-to-CLI round trip; restart persistence; `bob` gets a typed `not_found` in both clients; invalid input, unauthenticated and unavailable in the CLI |

Out of scope (no browser-observable outcome). Each is witnessed, if at all, by non-browser tests:

- 002 US1-5 (`specs/002-hermetic-skeleton/spec.md:21-126`)
- 003 US1-3 (`specs/003-notes-contract/spec.md:21-67`)
- 004-US3, deadline propagation to storage (`specs/004-go-bff/spec.md:64`). Its browser-visible half is
  005-US2.4.
- 006 US1-6 (`specs/006-quality-hooks/spec.md:12-92`)
- 001 US2-7 (`specs/001-bff-template-foundation/spec.md:104-232`)
- 009-US1 and 009-US3 (`specs/009-bff-image/spec.md:17`, `:44`)
- 010 US1-6 (`specs/010-release-readiness/spec.md:20-88`)
- 011 US1-4 (`specs/011-quality-baseline/spec.md:27-67`)
- 012 US1-3 (`specs/012-hosted-example/spec.md:33-57`)
- 013 US2-3 (`specs/013-reference-clients/spec.md:36-42`)

### OPEN (records disagree or the story is unclear; not resolved here)

- **O1, 012-US4.3 against its own edge case.** `specs/012-hosted-example/spec.md:65` and `:75` say a note
  survives a revision change because the store is a managed service. `:95` says persistence is in-memory
  today and notes do not survive a revision change. No test can be mapped to this scenario until the spec
  picks one.
- **O2, "usable local sign-in" in 012-US5.1.** `specs/012-hosted-example/spec.md:79` and `:87` say "signs
  in". `docs/local-demo.md:10` and `:25` describe typing any subject into the development identity field.
  `web/e2e/local-stack.spec.mjs:102` does the latter. Whether that counts as sign-in is a spec question.
- **O3, two browser journeys with no spec story.** `web/e2e/grpc-save-reopen.spec.mjs:20` and
  `web/e2e/notes-privacy.spec.mjs:335` cite GitHub issue numbers in their headers and evidence payloads.
  No `specs/*/spec.md` story or `acceptance-matrix.md` row names `grpc_save_reopen_e2e_test` or
  `notes_privacy_e2e_test`, which `AGENTS.md` requires. Their behavior overlaps 005-US2.3 and 013-US1.
- **O4, 009-US2 against 009-US4.** `specs/009-bff-image/spec.md:100-104` supersedes the refusal-only
  acceptance of US2 but keeps the missing-verifier refusal. Both are listed. US2 is now one scenario of
  US4's acceptance, not a story of its own.

## 2. Map

"Real?": **yes** means the real web client, the real Go server, and fakes only behind the server.
**prod** means the same, plus the production bundle and binary. **image** means the same, plus the
actual container. **no** is explained in the row. The viewport is 1280x720 in every row, so the
viewport column is omitted. No story has a witness at 1440x900 or 375x812.

| Story | Witness (file:line, test title) | Target | Stack | Real? |
| --- | --- | --- | --- | --- |
| 001-US1.2 / 005-US1 | `web/e2e/notes.spec.mjs:38` "creates a note and opens it by name"; `:171` keyboard-only variant | `notes_e2e_test` | D | yes |
| 005-US1 (production) | `web/e2e/signin.spec.mjs:65`; `web/e2e/same-origin-journey.mjs:29` | `signin_e2e_test`; `same_origin_e2e_test`; `image_runtime` | P; P; I | prod / image |
| 001-US1.3 / 005-US2.1 | `web/e2e/notes.spec.mjs:50`, `:56`, `:61`, `:67` | `notes_e2e_test` | D | yes |
| 001-US1.4 / 005-US2.2 | `web/e2e/notes.spec.mjs:79` "not found", `:84` "another principal's note reads as not found" | `notes_e2e_test` | D | yes |
| 005-US2.2 (production) | `web/e2e/signin.spec.mjs:65` (bob refused); `web/e2e/same-origin-journey.mjs:29` | `signin_e2e_test`; `same_origin_e2e_test`; `image_runtime` | P; P; I | prod / image |
| 001-US1.5 / 005-US2.3 | `web/e2e/notes.spec.mjs:101` (store fault), `:126` (stopped server) | `notes_e2e_test` | D | yes |
| 005-US2.3 (gRPC owner down) | `web/e2e/grpc-save-reopen.mjs:395-396`, called from `web/e2e/grpc-save-reopen.spec.mjs:20` | `grpc_save_reopen_e2e_test` | G | yes |
| 005-US2.4 | `web/e2e/notes.spec.mjs:107`; `web/e2e/hosted.spec.mjs:107`; `web/e2e/runtime.spec.mjs:102` (planted RPC deadline) | `notes_e2e_test`; `hosted_e2e_test`; `image_runtime` | D; D; I | yes / image |
| 005-US2.5 / 004-US4.1 | `web/e2e/notes.spec.mjs:95`; `web/e2e/signin.spec.mjs:60`; `web/e2e/same-origin-journey.mjs:19` | `notes_e2e_test`; `signin_e2e_test`; `image_runtime` | D; P; I | yes / prod / image |
| 005-US2.6 / 004-US2.3-4 | `web/e2e/notes.spec.mjs:115-116` (`fault-secret`, `fault-panic`) | `notes_e2e_test` | D | yes (the "keeps serving" half is only implied by later tests in the same worker) |
| 001-US1.6 | `web/e2e/defect.mjs:12-41`: the whole `notes.spec.mjs` run against a server with not-found mapped to internal; exactly the two not-found titles must fail | `defect_e2e_test` | D (mutated) | yes |
| 005-US3.1 / 004-US5 | `web/e2e/notes.spec.mjs:252`; `web/e2e/hosted.spec.mjs:98`; preflight headers `web/e2e/hosted.spec.mjs:56` | `notes_e2e_test`; `hosted_e2e_test` | D | yes |
| 005-US3.2 / 004-US4.1 cookie | `web/e2e/notes.spec.mjs:261`, `:294` | `notes_e2e_test` | D | yes (the second half is an API request, not the browser) |
| 005-US4.1 | `web/e2e/local-stack.spec.mjs:117` (starts and completes the flow); label text only in `web/e2e/notes.spec.mjs:176` | `local_stack_e2e_test`; `notes_e2e_test` | L; D | yes |
| 005-US4.2 / 012-US4.2 | `web/e2e/signin.spec.mjs:53`; `web/e2e/same-origin-journey.mjs:19` | `signin_e2e_test`; `same_origin_e2e_test`; `image_runtime` | P; P; I | prod / image |
| 005-EDGE :92 | `web/e2e/notes.spec.mjs:238` | `notes_e2e_test` | D | yes |
| 005-EDGE :93 | `web/e2e/notes.spec.mjs:84` (note count 0 after failure), `:135` | `notes_e2e_test` | D | yes |
| 005-EDGE :94 | `web/e2e/notes.spec.mjs:72`, `:201` | `notes_e2e_test` | D | yes |
| 005-EDGE :95 | **none in a browser** (unit only: `web/client/errors.test.ts:57`) | — | — | — |
| 005-EDGE :96 | `web/e2e/smoke.mjs:68-74` | `browser_smoke_test` | browser only | n/a |
| 009-US2 | `web/e2e/runtime.spec.mjs:142` | `image_runtime` | I | image |
| 009-US4 | `web/e2e/runtime.spec.mjs:66` (shared journey, 4 tests), `:67` missing assets, `:88` wrong `PORT`, `:102` broken RPC; source composition `web/e2e/single-origin.spec.mjs:142`, `:154` | `image_runtime`; `same_origin_e2e_test` | I; P | image / prod |
| 012-US4.1 | `web/e2e/same-origin-journey.mjs:56`; `web/e2e/signin.spec.mjs:142`; expiry `web/e2e/signin.spec.mjs:129` | `image_runtime`; `signin_e2e_test` | I; P | image / prod (refusals are API requests, not browser flows) |
| 012-US4.3 | **none**: OPEN O1 | — | — | — |
| 012-US5.1 / .3 | `web/e2e/local-stack.spec.mjs:117` | `local_stack_e2e_test` | L | yes (identity per O2) |
| 012-US5.2 | **none in a browser**; `docs/local-demo.md:66` names `//tools/dev:dev_test` | — | — | — |
| 013-US1 | `web/e2e/cli-web-roundtrip.spec.mjs:327` | `cli_web_roundtrip_e2e_test` | L + CLI | yes (invalid, unauthenticated and unavailable are CLI-only) |
| 013-US1-like (O3) | `web/e2e/grpc-save-reopen.spec.mjs:20`; `web/e2e/notes-privacy.spec.mjs:335` | `grpc_save_reopen_e2e_test`; `notes_privacy_e2e_test` | G | yes |
| 005-US1/US2 "evidence" | `web/e2e/record-notes-video.mjs:49-91`, run by `web/e2e/video-evidence.test.mjs:85` and by `tools/checks/web_video_evidence.sh` | `video_evidence_test`; `record_video_evidence` | V | **no**: the Connect fake replaces the server. 1280x720 and 390x844 |

## 3. Gaps

### 3.1 Untested or under-tested stories

1. **Every story at 1440x900 and 375x812.** No test sets either size. No real-stack test runs at any
   narrow width. The one mobile-sized capture (390x844, `web/e2e/video-evidence.mjs:26`) is against the
   mocked server and asserts no text.
2. **005-EDGE :95** (an unknown-field violation shows a general message) has only a unit witness. No
   browser test sees the general message rendered.
3. **012-US4.3** has no witness and contradicts its own edge case (O1).
4. **012-US5.2** (a bad port or profile fails first) has no browser witness. Its witness is a shell test.
   That is acceptable, but this story is not proven in a browser.
5. **004-US2.4** (a panic does not stop the server) is never asserted after the panic in the same test.
   `web/e2e/notes.spec.mjs:115` checks only the correlation text.
6. **001-US1.6** is witnessed for a single mutation only: not-found mapped to internal in
   `web/e2e/BUILD.bazel:182-189`. Sections 4.2 and 4.3 show that other single-line breaks are caught by
   ordinary tests. A defect witness for the client side of the mapping does not exist.
7. **Production-bundle variants** of 005-US2.1, .3, .4 and .6 run only on stack D. The production bundle
   and binary are exercised only for sign-in, unauthenticated, not-found and deadline.
8. **The real image** (`image_runtime`) cannot run on a host without a reachable Docker daemon. Its
   witness exists only in CI. This audit did not execute it locally.

### 3.2 Tests tied to no story

These are harness self-tests: valuable, but not story tests.

- `web/e2e/notes.spec.mjs:321` "concurrent stack shutdown requests both settle". It tests
  `web/e2e/stack.mjs`, not the product, and it inflates the count that `web/e2e/defect.mjs:37` pins to 24.
- `web/e2e/cli-web-roundtrip.spec.mjs:402` and `:467` test process-group teardown of the launcher fixture.
- `web/e2e/grpc-save-reopen.spec.mjs:41` tests fixture cleanup when the server cannot start.

These have no spec story: O3 above, plus the following.

- `web/e2e/notes.spec.mjs:151` (render-error boundary) and `:171`, `:201`, `:218` (keyboard, focus,
  accessibility tree) are good tests. However, no user story or acceptance-matrix row in
  `specs/005-browser-client/` names render errors, keyboard use or accessibility.
- `//web/e2e:video_evidence_test` and `//web/e2e:record_video_evidence` validate a recording pipeline,
  not product behavior.

### 3.3 Weakness check of every browser test in `web/e2e/`

Rated **outcome** when the test asserts the story's user-visible result, **partial** when it asserts it
only in part, and **render/seeded** when it asserts mainly that something rendered or was recorded.

- **`web/e2e/notes.spec.mjs`: outcome.**
  - It asserts exact visible text through labels, roles and `data-testid`, never CSS classes.
  - `retries: 0` and `forbidOnly: true` (`web/e2e/playwright.config.mjs:6`, `:13`) mean nothing is
    retried away.
  - Weak points:
    - `:146` uses a fixed `waitForTimeout(2500)`, sized to the client's 2-second deadline
      (`web/app/main.tsx:15`). It proves absence by waiting, and it breaks silently if the deadline grows.
    - `:42` and `:88` read `note-name` through `textContent()`, which couples the test to the markup.
    - `:238` counts network requests (an implementation detail, though it is the only way to observe
      "no second create").
    - `fault-*` subjects are a test-only backdoor inside `bff-dev`. The faults sit behind the server, so
      this is allowed, but production never sees these paths.
    - One server per worker is shared across tests (`:10-17`).
- **`web/e2e/hosted.spec.mjs`: outcome, with two exceptions.**
  - `:40` asserts request paths, which fits a base-path story.
  - `:131` asserts server log contents, not anything user-visible.
- **`web/e2e/signin.spec.mjs`: outcome for the UI tests.**
  - `:136` waits a fixed 1.5 s for a 1 s token TTL (a sleep).
  - `:142` and `:219` (the issuer fetch half) are API-level and use no browser UI.
  - `:165` reads logs.
- **`web/e2e/same-origin-journey.mjs`: outcome.**
  - `:56` is API-level.
  - `:79` uses an in-page `setTimeout(25)` to wait for a CSP event.
- **`web/e2e/single-origin.spec.mjs`: outcome.** `:176` uses `page.route(...)`, which is browser network
  interception. It applies only to a planted off-origin image in the negative control, not to the
  product's traffic.
- **`web/e2e/runtime.spec.mjs`: partial.**
  - `:116-126` writes a session straight into `sessionStorage` under the key `signin.session`. That
    bypasses the sign-in UI and couples the test to the client's storage format.
  - `:67` and `:88` assert with Node `fetch`, not the browser.
  - Not runnable without Docker.
- **`web/e2e/local-stack.spec.mjs`: outcome, as one long test.**
  - `:117` covers start, create, reload, restart, a foreign read and reset in a single test. The first
    failure hides the rest.
  - The polling sleeps of 20 and 50 ms at `:77` and `:83` are bounded loops, not fixed waits.
  - It asserts that the test-identity element is visible, but not its label text.
- **`web/e2e/cli-web-roundtrip.spec.mjs`: outcome for `:327`.** Weak points:
  - `toContainText(/not found/i)` at `:399` is looser than the exact "Not found." used elsewhere.
  - `:402` and `:467` are harness tests (3.2).
- **`web/e2e/grpc-save-reopen.spec.mjs` with `web/e2e/grpc-save-reopen.mjs`: render/seeded at the spec
  level.**
  - The spec's own assertions (`:34-38`) are media metrics: frame count, a bright-pixel ratio and file
    sizes.
  - The story assertions live inside the helper (`web/e2e/grpc-save-reopen.mjs:213`, `:396`, `:420-421`).
  - Four fixed `waitForTimeout` calls of 450-600 ms exist only to make screenshots look settled
    (`:389`, `:397`, `:422`, `:449`).
  - `:274-286` replaces the app page with `page.setContent(...)`, a synthetic HTML "proof card" that is
    then recorded. That frame is not the product.
- **`web/e2e/notes-privacy.spec.mjs`: partial.**
  - The not-found refusals are asserted by exact text.
  - There are six fixed waits before screenshots (`:156`, `:169`, `:188`, `:213`, `:232`, `:405`).
  - It asserts media metrics.
  - It is one 60-second test.
- **`web/e2e/record-notes-video.mjs:49-91`, the video flow: render/seeded, and tautological.**
  - Every step is `locator.waitFor()`, which waits only for presence and never checks text.
  - The server is the Connect fake.
  - Section 4 shows that it passes with the note body replaced, with unavailable shown as "Not found.",
    and with owner isolation removed from the real store.
- **`web/e2e/smoke.mjs`: outcome for its own claim** (the pinned browser paints text). It is not a
  story test.
- **`web/e2e/defect.mjs`: outcome.** It couples to the exact test count (`:37`) and titles (`:33-36`), so
  any test added to or removed from `notes.spec.mjs` must edit it.

No test uses CSS-class selectors. No Playwright or Bazel retry or `flaky` attribute is set.

## 4. Proof by breaking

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
tautological for this story.** Its "reloaded-opened" step only waits for `note-body` to exist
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
depend on the server's isolation at all. That makes it tautological for this story.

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

Summary: across the three breaks, every real-stack browser test that was run and has a scenario for the
broken behavior failed on its visible text. The mocked-server video flow passed every time. Targets not
run for a break are not claimed. For example, `signin_e2e_test` was not run against 4.2, although its
bob-refused step at `web/e2e/signin.spec.mjs:83-86` would be expected to observe that break.

## 5. Proposal: make the story list the suite

1. **One spec file per story, named by the story ID** and kept under `web/e2e/`, for example a file
   named 005-US2.spec.mjs. Each Playwright test title begins with the scenario ID, such as
   "005-US2.3 storage unavailable reads as retry". A small check fails CI when a story in section 1 has
   no spec, or a spec names no story. The acceptance matrices then cite story IDs instead of free-text
   titles, and `web/e2e/defect.mjs` matches by ID prefix instead of a pinned count of 24.
2. **One shared fixture module for the stacks** (D, P, I, L and G above). It would grow out of
   `web/e2e/stack.mjs`, and every spec would select a stack by name. Fakes stay behind the server only:
   the fault store, the memory or local store, and the gRPC Notes owner. The Node Connect fake
   (`web/e2e/connect-notes-fake.mjs`) is removed from story evidence. It may remain as a contract
   conformance test (`connect_fake_test`) if wanted, but no story may cite it. `page.route` stays banned
   outside negative controls.
3. **Both widths are Playwright projects** in `web/e2e/playwright.config.mjs`: `desktop` at 1440x900 and
   `mobile` at 375x812 (with touch and a mobile user agent). Every story spec runs in both, so the story
   ID and project name identify a result. The defect witness then expects each broken scenario to fail
   at both widths.
4. **Assert the outcome, not the render.**
   - Use role and label locators plus exact text. Never assert with `waitFor()` alone.
   - Use no fixed `waitForTimeout`. Prove absence with `expect(...).toHaveCount(0)` after a
     deterministic server event, such as the fault store reporting that the hanging call ended.
   - Sign in through the UI. Do not seed `sessionStorage`.
5. **Recordings are a by-product, not a witness.** Turn on Playwright `video: "retain-on-failure"` and
   `trace: "retain-on-failure"` per project. Write them to `TEST_UNDECLARED_OUTPUTS_DIR`, and move them
   from the runner to an operator-owned object store keyed by revision and story ID, with only that
   location and digests in the receipt. The CI `upload-artifact` steps (`.github/workflows/ci.yml:113-121`)
   then carry receipts, not media. No test asserts frame counts or pixel ratios.
6. **Delete or fold in, once the per-story specs exist:**
   - `video_evidence_test`, `record_video_evidence`, `tools/checks/web_video_evidence.sh` and the
     recorder modules (`web/e2e/record-notes-video.mjs`, `web/e2e/video-evidence.mjs`,
     `web/e2e/grpc-media.mjs` and its test). They are tautological per section 4, and item 5 replaces
     them.
   - `grpc_save_reopen_e2e_test` and `notes_privacy_e2e_test`. Their assertions fold into 005-US2.3 on
     stack G and into 013-US1. The terminal "proof card" and the media metrics are dropped.
   - The duplicate same-origin journey: keep `web/e2e/same-origin-journey.mjs` on stack I and run it on
     P only if the image cannot run.
   - The harness self-tests in 3.2 move to a fixture unit test outside the story suite.

   This page proposes these deletions only. Each needs its own task and review.
