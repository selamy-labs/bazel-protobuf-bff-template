# BFF Template — Decision Register

Durable product and architecture decisions for `selamy-labs/bazel-protobuf-bff-template`. Each decision is tracked in a `decision`-labelled GitHub issue. IDs use the `BPBT-DEC` prefix.

## BPBT-DEC-001 — Template shows CLI, web, mobile (and ideally desktop) consumers of one BFF

- **Status:** Adopted as an aspiration (Patrick; ledger row 65; tracked in [#83](https://github.com/selamy-labs/bazel-protobuf-bff-template/issues/83))
- **Date:** 2026-11-22
- **Decision:** The BFF template should demonstrate CLI, web and mobile consumers, and ideally desktop templates, of one BFF.
- **Reason:** One BFF contract consumed by every client type is the template's purpose. The same one-core, many-clients convention appears in `PF-DEC-016` (Software Factory, ledger row 36).
- **Consequences:**
  - Reference clients are consumers of the single Notes BFF, not separate backends.
  - Mobile approach is not fixed here. VeinRoute mobile later settled on Expo clients of the same BFF (`VR-DEC-043`, `selamy-labs/veinroute`; ledger row 44). Whether the template follows is open.
- **Current layout differs:** On `origin/main` (`e13955e`) the template ships web (`web/`) and Python CLI/TUI clients (`clients/python`). There is no mobile or desktop consumer. Related open issues: [#30](https://github.com/selamy-labs/bazel-protobuf-bff-template/issues/30) (Android), [#31](https://github.com/selamy-labs/bazel-protobuf-bff-template/issues/31) (iOS), [#32](https://github.com/selamy-labs/bazel-protobuf-bff-template/issues/32) (desktop), [#34](https://github.com/selamy-labs/bazel-protobuf-bff-template/issues/34) (TUI). Code is not changed by this record; reconciliation is tracked in [#84](https://github.com/selamy-labs/bazel-protobuf-bff-template/issues/84) (`decision-followup`).
- **Source:** Patrick (Codex transcript, 11-22); ledger row 65, see also row 44.
