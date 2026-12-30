# Every call is served and used

This check compares three lists, and reports each call as not served, not used, or both.

| List             | Where it comes from                                                                                                                                                      |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| The contract     | `contract_descriptor` (`defs.bzl`) builds the schemas into a descriptor set with the pinned buf                                                                          |
| Served           | The host's test composes its real handler. The check sends every call an empty message and reads the answer. A generated `Unimplemented` method answers `unimplemented`  |
| Used by the page | `used.mjs` asks TypeScript's language service for each use, from the page's entry point. A test is not reachable from there, so a call that only a test uses is not used |

A reply that proves nothing, such as `unauthenticated` or `internal`, is reported as "cannot tell".

## Turn it on

`bff/server` and `web/calls` in this repository are the working example.

1. Use `public_contract` in the API package to discover its schemas outside `testdata/`.
2. Copy `web/calls/BUILD.bazel`, and name the entry point and sources used by the production build. TypeScript 5 or 6 is needed. With 7,
   install 6 under an alias and name the alias in `CALLS_TYPESCRIPT`.
3. Copy `TestEveryCallIsServedAndUsed` and its `go_test`. Give it your handler and a credential it accepts.
   Keep `tags = ["external"]`, or a cached pass can outlive an exception.
4. Add the policy file:

   ```json
   {
     "required": false,
     "known": [{ "call": "/pkg.v1.Service/Method", "gap": "not-used" }],
     "exceptions": [
       {
         "call": "/pkg.v1.Service/Other",
         "gap": "not-served",
         "issue": "#12",
         "until": "2030-01-31"
       }
     ]
   }
   ```

   Run the test with `--test_output=all` to see the report, and put today's gaps in `known`. A gap is
   `not-served`, `not-used` or `unjudged`.

5. Set `required` to `true` to make it fail. It then fails on a gap that is not listed, on an exception past its
   `until` day (UTC), and on an entry whose gap is closed.

`known` may only shrink. Bind the host's policy path in its registry and widen a push whenever that
path changes. The example uses the standard trusted-base adapter, which builds the comparator from
the accepted base's own module and toolchain. The first rollout on a base that predates the
comparator and policy reports that there is nothing to compare.

```textproto
escalate: "^bff/server/calls_policy\\.json$"
checks {
  id: "calls-from-base"
  shard: "policy"
  stages: [STAGE_FULL]
  classification: CLASSIFICATION_GUARANTEE
  kind: KIND_NATIVE
  timeout_seconds: 900
  exclusive: true
  needs_base: true
  summary: true
  command: ["{FROM_BASE}", "{base}", "{root}", "{isolation}", "bff/server/calls_policy.json", "{bazel}", "calls"]
  witness: "@bff_template_quality//runner:runner_test"
}
```

## Limits

- Only the web client counts as a user. A call that only another client makes needs an exception.
- A use in a function that nothing calls still counts. Knip finds an unused export.
- A structural member with both generated and unrelated implementations cannot prove use.
- A stream must send an envelope. A silent timeout leaves service indeterminate.
- `client[name]` with a computed name is not seen, so its calls are reported as not used.
- A server that turns `unimplemented` into another public error hides a gap.
