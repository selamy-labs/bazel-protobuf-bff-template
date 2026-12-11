# Interactive story suite

The story suite drives the real page against a real server at two viewports. The story registry,
[`specs/story-matrix.json`](../../specs/story-matrix.json), says which clause each story witnesses.
This is Row 135, phase 1. The requirements are FR-017 and FR-018 of spec 005.

## What runs

`//web/e2e:stories_e2e_test` runs `web/e2e/playwright.stories.config.mjs`. Its settings:

- Two projects: `desktop-1440x900` and `mobile-375x812` (phone metrics, touch).
- `retries: 0`.
- `trace: "retain-on-failure"` under `TEST_UNDECLARED_OUTPUTS_DIR`.
- Screenshots and video off.
- A JSON report at `stories-report.json`.

### Topology

Every process is a real one on a kernel-chosen `127.0.0.1` port; nothing sits between the browser and
the server, and nothing between the server and its store or backend.

- **Page.** The built bundles (`vite build` outputs, `//web/app:dist` and `//web/app:dist_dev`),
  served by the repository's static server (`web/serve/serve.mjs`) on their own origin. No Vite
  development server runs.
- **Server.** The Go BFF binary on a second origin: `//bff/cmd/bff` (production) or
  `//bff/cmd/bff-dev` (development identity, `faults.Store`). The page calls it with the generated
  Connect client.
- **Behind the server.** One of: the server's in-process store (`--store=memory`,
  `--store=local --data-dir=…`); or the stateful fake Notes gRPC owner
  (`//bff/testing/grpcstore/cmd:fake-notes-grpc`), a process of its own, which the server reaches
  over loopback TCP with `--store=grpc --grpc-endpoint=…`. The server holds the backend's caller
  token (`BFF_GRPC_TOKEN`); the browser never sees it, and the backend's port is never one of a
  journey's allowed origins.
- **Identity.** The production stories sign in through a local OIDC issuer (`web/e2e/issuer.mjs`)
  on a third origin, behind a redirect. The development stories type a subject into the page's own
  test-identity control.

| Story file | Stack | What it proves |
| --- | --- | --- |
| `web/e2e/stories/signin.spec.mjs` | `startProductionStack`: production bundle, `//bff/cmd/bff`, the local issuer behind a redirect | A signed-out visitor is refused by the server (`401`, `Not signed in.`) in a context of its own. A visitor signs in through the issuer's page, creates a note, reloads, and opens it. |
| `web/e2e/stories/privacy.spec.mjs` | `startProductionStack` | Two accounts sign in, each in its own browser context. The second gets `404` / `Not found.` for the first account's note, and the owner still reads it. |
| `web/e2e/stories/persistence.spec.mjs` | `startStack` with `--store=local --data-dir=…` | A note is created and the server restarts on a new port. A fresh context with no identity is refused (`401`). Another identity is refused (`404`). The owner identifies again and reads the note back. |
| `web/e2e/stories/backend.spec.mjs` | `startStack` with `backend: "grpc"`: `//bff/cmd/bff-dev --store=grpc` in front of `fake-notes-grpc` | A note is created and read back after a reload. The backend stops: the page shows `The service is unavailable. Try again.` (`503`). The backend restarts on the same port over the same state, and the note opens again. The backend's own ledger shows every call came over HTTP/2 gRPC, as the owner. |
| `web/e2e/stories/faults.spec.mjs` | `startStack` (the server wraps its store in `faults.Store`) | An unavailable store gives `503` and the page's message. An internal error gives `500` and a reference: the planted detail is in the server log, never on the page. The page then recovers. |

No story intercepts or routes a request (no `page.route`), and none sets a credential in the browser.
Each story signs in through the issuer's page, or types its development identity into the page's own
control. The JavaScript
Connect fake is a contract witness (`connect_fake_test`, `connect_conformance_test`), never story
evidence.

## The harness

`web/e2e/stories/harness.mjs` opens every story page in its own browser context, at the project's
viewport. Before the first navigation it attaches `console`, `pageerror`, `request`,
`requestfailed` and `response` observers. It throws if a page has already navigated.

A story declares each failure it provokes with `expectFailure(page, method, status)`. Any other
error response, console error, page error or failed request fails the story. So does a declared
failure that never happens.

When a story's body returns, the `journeys` fixture closes the observation window before its
verdict. It waits until no request is in flight and every page has been quiet for `QUIET_MS`
(750 ms) since the later of its last activity and the end of the body, at most 10 s. Then it
closes every context, and only then checks everything the pages reported. An error that arrives
after the last checkpoint therefore still fails the story. One that arrives later than that quiet
window is not seen.

`checkpointScreen(page, allowedOrigins, label)` runs at every material state and after every
navigation. It checks:

- the page and every request so far stay within the journey's origins;
- nothing undeclared went wrong;
- `scrollWidth <= clientWidth`;
- at the phone viewport, every visible control is at least 44 × 44 CSS pixels;
- no non-production wording (Row 115): demo, test identity, development only, fake, mock,
  placeholder, staging, and similar.

The development bundle's declared test-identity control is the one wording exception. It applies
only where a journey sets `devIdentityControl`, and only to that control. Production journeys assert
the control is absent. The issuer's page is another party's surface: its origin and errors are
checked, but its layout is not.

### Evidence

Each checkpoint, and the fixture's clean close, is recorded as an annotation signed by
`web/e2e/stories/harness-evidence.mjs`. The record is an HMAC-SHA256 over the test's id, its
project, its attempt and the checkpoint. The story config makes a random key per run in the runner
before any worker starts. Workers inherit the key, and the gate reporter verifies with it. A plain
`{ type: "checkpoint" }` annotation, a record signed with another key, or a record copied from another
test, viewport or attempt is not evidence. The key is in the workers' environment, so the static
gate refuses any story source that names it, imports the signer or `node:crypto`, touches
`annotations`, `attach` or `test.info`, or imports `@playwright/test` directly.

The 44px rule needed a stylesheet. `web/app/public/styles.css` is served from the page's own origin
(`style-src 'self'`) and ships in the image (`image_test` lists it).

## The registry gate

The gate is fail-closed and works in both directions:

- **Static**, `//web/e2e:story_registry_test`: the matrix covers specs 001, 004, 005, 009, 012 and
  013, and names exactly the two viewports. Every active browser witness is a story declared in
  `web/e2e/stories`, and every declared story is in the matrix. No story source uses
  `skip`/`fixme`/`only`/`fail`/`slow` or a `describe` block. Each story source takes `test` from
  `./harness.mjs`, and each story takes the `journeys` fixture. No title is declared twice. Every other active witness names a test in
  `tools/checks/required_tests.txt` or a command `.github/workflows/ci.yml` runs. Every `blocked`
  witness has an `owner`, `target` and `reason`. Negative controls cover each refusal.
- **Execution**, the gate reporter `web/e2e/stories/gate-reporter.mjs` inside `stories_e2e_test`:
  every registered story ran in both projects and passed on its only attempt. An execution's
  identity is its file, its enclosing `describe` titles, its title and its project. Two records with
  one identity are a duplicate: the gate refuses the duplicate and checks every record on its own,
  so a passed copy cannot hide a skipped one. Each execution carries at least one harness-signed
  checkpoint and exactly one signed clean close from the `journeys` fixture, and their counts agree.
  Nothing unregistered ran. A passing run left no media. Playwright alone scores a skipped story as a
  pass; the gate does not.
- **Controls**, `//web/e2e:story_controls_test`: a real Playwright run of three control stories
  through the real harness and gate reporter (`web/e2e/stories/controls`). An honest story passes
  Playwright and the gate. A plain test that pushes `{ type: "checkpoint" }` itself passes
  Playwright, and the gate refuses it (`a bare checkpoint annotation is not evidence`,
  `no checkpointScreen ran`, `did not run through the journeys fixture`). A story whose page throws
  300 ms after its last checkpoint fails in the fixture's final check.

Blocked Tier-B witnesses (owner: the template operator, behind a recorded operator gate):

- the live hosted journey with a real external OIDC provider and the deployed digest readback
  (spec 012 T017);
- native clients (issues #30–#32).

## Frames for review

`STORY_FRAMES_DIR`, set by hand for a local review, makes `checkpointScreen` keep a full-page PNG of
each checkpoint under `<dir>/<story>/<title>/<viewport>/`. CI never sets it, so CI runs keep no media,
and frames are never committed.

```sh
bazel test --config=weak-isolation //web/e2e:stories_e2e_test \
  --test_env=STORY_FRAMES_DIR=/absolute/path --cache_test_results=no
```

## Red before green

Each fault was injected into clean code and the suite run, then the code was restored and the
suite run again. All runs used `bazel test --config=weak-isolation`.

| Injected fault | Target clause | Expected failing assertion | Baseline | Mutated |
| --- | --- | --- | --- | --- |
| `local.Open` removes its directory (`bff/adapters/store/local/store.go`) | 012-FR-022, 013-FR-004 | `persistence.spec.mjs`: `getByRole('heading', { name: 'Garden' })` visible after restart | 10/10 passed | persistence story failed at both viewports (2 failed, 8 passed); gate: 2 problems |
| Memory store `Get` ignores the owner (`bff/adapters/memory/store.go`) | 004-FR-004, 012-FR-015 | `privacy.spec.mjs:45`: `expect(response.status()).toBe(404)`, received `200` | 10/10 passed | privacy story failed at both viewports (2 failed, 8 passed) |
| Stylesheet link removed (`web/app/public/index.html`) | 005-NFR-layout | `checkpointScreen`: `tap targets under 44px` | 10/10 passed | all 5 mobile stories failed; desktop passed |
| Quiet window set to 0 (`QUIET_MS`, `web/e2e/stories/harness.mjs`): the final check runs as the body returns | 005-FR-017 | `story_controls_test`: the late-error control must fail with `a late failure after the last checkpoint` | 4/4 controls passed | late-error control passed in Playwright; `story_controls_test` failed |
| `extended.skip(` on the fault story | FR-018 gate | gate: `expected status skipped`, `annotated skip`, `empty` | 10/10 passed, registry passed | Playwright: 8 passed, 2 skipped; both gates failed |

Clauses without a browser story yet (`remaining_untested_clauses`): every clause of specs 001,
004, 005, 009, 012 and 013 that the registry does not name. That includes 001-FR-002 (an e2e
scenario per RPC beyond these stories), 004-FR-003, FR-005 and FR-007 (validation, code mapping and
deadlines, which `transport_test` covers), and 005-FR-014 (contract only). 009 has image witnesses
but no browser story. 012-FR-014 and 013-FR-006 are blocked. Their witnesses stay in each spec's
acceptance matrix.
