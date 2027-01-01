/// <reference types="node" />

import assert from "node:assert/strict";
import { test } from "node:test";

import { create, toBinary } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";

import {
  FieldPathSchema,
  ViolationSchema,
  ViolationsSchema,
} from "../../proto/buf/validate/validate_pb.js";
import { describe, shouldRetainCreateKey, toFailure } from "./errors.js";

function invalid(path: string[], message: string): ConnectError {
  const violations = create(ViolationsSchema, {
    violations: [
      create(ViolationSchema, {
        field: create(FieldPathSchema, {
          elements: path.map((fieldName) => ({ fieldName })),
        }),
        message,
      }),
    ],
  });
  return new ConnectError("the request is invalid", Code.InvalidArgument, undefined, [
    { desc: ViolationsSchema, value: violations },
  ]);
}

test("each contract code is one distinct outcome", () => {
  const cases: [Code, string][] = [
    [Code.NotFound, "not_found"],
    [Code.Unauthenticated, "unauthenticated"],
    [Code.Unavailable, "unavailable"],
    [Code.DeadlineExceeded, "deadline"],
    [Code.Canceled, "cancelled"],
    [Code.Internal, "internal"],
    [Code.PermissionDenied, "unknown"],
  ];
  for (const [code, kind] of cases) {
    assert.equal(toFailure(new ConnectError("x", code)).kind, kind);
  }
  const texts = cases.map(([code]) => describe(toFailure(new ConnectError("x", code))));
  assert.equal(new Set(texts.slice(0, 5)).size, 5);
});

test("a violation lands on its field", () => {
  assert.deepEqual(toFailure(invalid(["note", "title"], "title is required")), {
    kind: "fields",
    fields: { "note.title": "title is required" },
    general: [],
  });
});

test("a violation on a field with no input stays visible", () => {
  const failure = toFailure(invalid(["note", "other"], "other is wrong"));
  assert.deepEqual(failure, {
    kind: "fields",
    fields: {},
    general: ["other is wrong"],
  });
  assert.equal(describe(failure), "other is wrong");
});

test("an invalid response without violations still shows something", () => {
  const failure = toFailure(new ConnectError("bad request", Code.InvalidArgument));
  assert.equal(describe(failure), "bad request");
});

test("an internal failure shows only the correlation id", () => {
  const failure = toFailure(new ConnectError("internal error, correlation id 00ff", Code.Internal));
  assert.equal(describe(failure), "Something went wrong. Reference: 00ff");
  const other = toFailure(new ConnectError("planted detail", Code.Internal));
  assert.equal(describe(other), "Something went wrong.");
});

test("a fetch that never reached a server is unavailable", () => {
  assert.equal(toFailure(new TypeError("Failed to fetch")).kind, "unavailable");
  const wrapped = new ConnectError(
    "x",
    Code.Unknown,
    undefined,
    undefined,
    new TypeError("Failed to fetch"),
  );
  assert.equal(toFailure(wrapped).kind, "unavailable");
});

test("the violations fixture really encodes", () => {
  assert.ok(toBinary(ViolationsSchema, create(ViolationsSchema)).length === 0);
});

// Found by the property test: a thrown value whose toString is not callable made the mapping itself throw.
test("a value that cannot be described is still a failure", () => {
  assert.deepEqual(toFailure({ toString: "" }), { kind: "unknown" });
  assert.deepEqual(toFailure(Object.create(null)), { kind: "unknown" });
});

test("shouldRetainCreateKey keeps keys only for uncertain outcomes and drops clear refusals", () => {
  assert.equal(shouldRetainCreateKey({ toString: "" }), true);
  assert.equal(shouldRetainCreateKey(new TypeError("Failed to fetch")), true);
  assert.equal(
    shouldRetainCreateKey(
      new ConnectError("x", Code.InvalidArgument, undefined, undefined, new TypeError("net")),
    ),
    true,
  );
  for (const code of [
    Code.Unavailable,
    Code.DeadlineExceeded,
    Code.Canceled,
    Code.Internal,
    Code.Unknown,
  ]) {
    assert.equal(shouldRetainCreateKey(new ConnectError("transient", code)), true);
  }
  for (const code of [
    Code.InvalidArgument,
    Code.Unauthenticated,
    Code.PermissionDenied,
    Code.AlreadyExists,
    Code.NotFound,
    Code.FailedPrecondition,
  ]) {
    assert.equal(shouldRetainCreateKey(new ConnectError("refused", code)), false);
  }
});

test("shouldRetainCreateKey retains an existing key on 401/Unauthenticated while dropping fresh 401 and other refusals", () => {
  // Arrange
  const cases: { name: string; code: Code; existed: boolean; retain: boolean }[] = [
    {
      name: "existing pending key refused with Unauthenticated is retained",
      code: Code.Unauthenticated,
      existed: true,
      retain: true,
    },
    {
      name: "fresh initial key refused with Unauthenticated is cleared",
      code: Code.Unauthenticated,
      existed: false,
      retain: false,
    },
    {
      name: "existing key refused with InvalidArgument is cleared",
      code: Code.InvalidArgument,
      existed: true,
      retain: false,
    },
    {
      name: "existing key refused with AlreadyExists is cleared",
      code: Code.AlreadyExists,
      existed: true,
      retain: false,
    },
    {
      name: "existing key refused with PermissionDenied is cleared",
      code: Code.PermissionDenied,
      existed: true,
      retain: false,
    },
  ];

  // Act
  const actual = cases.map(({ name, code, existed }) => ({
    name,
    retain: shouldRetainCreateKey(new ConnectError("refused", code), existed),
  }));

  // Assert
  assert.deepEqual(
    actual,
    cases.map(({ name, retain }) => ({ name, retain })),
  );
});
