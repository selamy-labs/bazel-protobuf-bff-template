# Tasks: Browser Client and End-to-End Tests (M4)

**Input**: [spec.md](spec.md), [plan.md](plan.md), [research.md](research.md),
[acceptance-matrix.md](acceptance-matrix.md)

This ledger, the plan and the matrix were committed before any `web/` code. Each commit names its
tasks. Boxes are ticked only when the named witness passes in the verifier.

- [x] T001 Pin Chromium and its library closure. **Spec** FR-006. **Parent** T030, FR-025. **Witness** `//web/e2e:browser_smoke_test`
- [x] T002 Pin React, Vite, connect-web, Playwright. **Spec** FR-006. **Parent** T039. **Witness** `lock_fixture.sh`
- [x] T003 `web/client`: transport, credentials, error mapping, tests. **Needs** T002. **Spec** FR-001, FR-003, FR-004. **Parent** T031, T039, FR-001. **Witness** `//web/client:client_unit_test` (Superseded (2026-12-08): target landed as `//web/client:client_unit_test`)
- [x] T004 `web/app`: form, lookup, builds. **Needs** T003. **Spec** FR-001, FR-008. **Parent** T039, FR-001. **Witness** `//web/e2e:notes_e2e_test`, `//web/app:bundle_test`
- [x] T005 `web/serve` static server. **Needs** T004. **Spec** FR-005. **Parent** T039. **Witness** `//web/e2e:notes_e2e_test`
- [x] T006 Specs for every scenario. **Needs** T001, T005. **Spec** FR-002, FR-004, FR-005. **Parent** T032, FR-008. **Witness** `//web/e2e:notes_e2e_test`
- [x] T007 Broken-mapping witness. **Needs** T006. **Spec** FR-007. **Parent** T041, SC-002. **Witness** `//web/e2e:defect_e2e_test`
- [x] T008 `//:dev` runner. **Needs** T005. **Spec** FR-009. **Parent** T040. **Witness** `//tools/dev:dev_test`
- [x] T009 Inventories, docs, provenance, parent ledger. **Needs** T006–T008. **Spec** FR-010. **Parent** T025, T042. **Witness** `test-inventory`, `fresh_clone.sh`
- [x] T010 Review regression: the omitted-cookie scenario gets a same-origin control and requires a successful POST. **Needs** T006. **Spec** FR-005. **Parent** T032, FR-008. **Witness** `the client omits a cookie the browser would send` in `notes_e2e_test`
- [x] T011 Quote tool paths, because Bazel resolves some inside the checkout. **Needs** T009. **Spec** FR-010. **Parent** T042, FR-025. **Witness** `//:verify_body_test`, `fresh_clone.sh`
- [x] T012 Enforce the Linux glibc floor in the preflight; a below-floor or unknown libc fails early. **Needs** T001. **Spec** FR-011. **Parent** T030, FR-025. **Witness** `//:preflight_test`
- [x] T013 Stop detecting a host C compiler; Go builds with cgo off. **Needs** T001. **Spec** FR-012. **Parent** FR-025. **Witness** `compiler-fixture` in `toolchain-fixtures`, `bazelrc-policy`
- [x] T014 Pin the browser's fonts and font configuration in its tree; the smoke paints text. **Needs** T001. **Spec** FR-006, FR-013. **Parent** T030, FR-025. **Witness** `//web/e2e:browser_smoke_test`
- [x] T015 Add conforming stateful Protobuf/Connect fake with Unicode code-point bounds, persistence, denial, and unavailability faults (#27). **Needs** T003. **Spec** FR-014. **Parent** T031, T032. **Witness** `//web/e2e:connect_fake_test`
- [x] T016 Pin static Playwright FFmpeg (`1013`) in testonly browser tooling and add reusable video evidence config, recorder, WebM/PNG validator, negative controls, and derivative adoption test (#27). **Needs** T014, T015. **Spec** FR-006, FR-008, FR-015. **Parent** T030, T032. **Witness** `//web/e2e:video_evidence_test`, `//web/app:bundle_test`
- [x] T017 Wire staged-then-publish `tools/checks/web_video_evidence.sh` into `.github/workflows/ci.yml` (`e2e` leg), CI parity policy/mutations, provenance, and docs (#27; `#29` downstream acceptance separate). **Needs** T016. **Spec** FR-010, FR-016. **Parent** T042. **Witness** `//:web_video_evidence_script_test`, `//:ci_parity_test`, `//:inventory_test`

- [x] T018 Run shared positive and negative Connect cases against the fake and real Go BFF. **Spec** FR-002, FR-014. **Witness** `//web/e2e:connect_conformance_test`
- [x] T019 Add `specs/story-matrix.json` reconciling specs 001, 004, 005, 009, 012 and 013 with layered witnesses and explicit `blocked` Tier-B entries, and its static and execution-level gate (Row 135). **Spec** FR-018. **Witness** `//web/e2e:story_registry_test`, `//web/e2e:stories_e2e_test`
- [x] T020 Add the dual-viewport story config and shared harness: observers before the first navigation, `checkpointScreen` at every material state (Row 135, Row 115 wording). Ship a same-origin stylesheet so controls meet 44px at `375x812`. **Needs** T019. **Spec** FR-017. **Witness** `//web/e2e:stories_e2e_test`, `//bff/cmd/bff:image_test`
- [x] T021 Add the sign-in, privacy, local-store persistence and store-fault stories against real servers, and record red-before-green mutations (Row 135). **Needs** T020. **Spec** FR-017. **Witness** `//web/e2e:stories_e2e_test`
- [x] T022 Close the review findings on the story gate and harness (Row 135): checkpoint evidence signed by the harness per run and bound to test, viewport and attempt; stories that bypass the `journeys` fixture refused statically and at execution; duplicate executions by file, `describe` path, title and viewport refused and each record checked; the fixture drains and closes pages before its final check; a backend story with `bff-dev --store=grpc` in front of the fake Notes gRPC owner. **Needs** T021. **Spec** FR-017, FR-018. **Witness** `//web/e2e:story_controls_test`, `//web/e2e:story_registry_test`, `//web/e2e:stories_e2e_test`

## Execution record

The ledger came first, as planned. Tests were written with the code, not before it. Two later
findings changed the plan:

- Bundling from `index.html` fails under Bazel's sandbox links, so the entry is a script and
  `index.html` is a static file. Plain compiled JavaScript needs no Vite plugin, so
  `@vitejs/plugin-react` was dropped. Chromium's library set gained snapshot mirrors, because the main
  Debian pool drops superseded versions.
- `bundle_test`'s first version read nothing: `grep -r` skips symlinked files. Its positive control
  caught that, and it now uses `grep -R`.

- The fresh-clone witness failed at `25d67de`: `quality/proto/buf.yaml` resolves inside the checkout,
  and a path with parentheses broke the sourced tool list. A test in the verifier now covers this.
- Independent review found that the original no-cookie scenario never seeded a cookie, so it could
  not fail. T010 replaced it. That test earned no credit before then.
- An independent run at `c334119` on a host with glibc 2.35 failed all three browser targets with
  `GLIBC_2.36' not found`, loading the pinned `libexpat`. The other 28 targets passed. The host was
  unsupported, so this is neither a product failure nor a sandbox result. The verifier had let an
  unsupported host run for minutes before failing. T012 makes it stop first. Reading the version
  needs of all 67 pinned ELF files confirmed the floor: `libexpat` and `libstdc++` need 2.36, and
  nothing needs newer. The pins and isolation did not change.
- A qualified run at `902aaf6`, on Debian 12 with glibc 2.36 and no C compiler, stopped in 24 s with
  `Cannot find gcc or CC`, before any test or receipt. This was a real defect, against the documented
  prerequisites. rules_go asks for an optional C++ toolchain on every Go target, which runs Bazel's
  host detection, and `pure` does not stop that. Hosts with `gcc` had hidden it: there the Go binaries
  were built with `CGO_ENABLED=1` and linked to the host's libc, so the result depended on the host.
  T013 turns detection off. They are now static with `CGO_ENABLED=0`. With compilers hidden from
  repository rules, actions and tests, all 32 required tests passed locally.
- A qualified run at `8f602bf` on the same compiler-free image passed 28 of 32 targets. Two failures
  came from that image having no passwd record for its user, which is a test-environment matter. The
  other two were real: `notes_e2e_test` and `defect_e2e_test` crashed in Skia on pages with form
  controls, because the host had no font data. The pinned browser carries its own fontconfig, so no
  shared-library closure could show this. The old smoke only ran JavaScript, and authoring hosts had
  `/etc/fonts`, so nothing caught it. T014 gives the browser a fontconfig sysroot in its own tree.
  `FONTCONFIG_FILE` was not enough: a trace showed the browser still reading host `/etc/fonts`. With
  the sysroot, the same trace touches no host font path.

Credit for the browser scenarios rests on `defect_e2e_test`, which is re-run on every verification.
