// The ESLint policy (spec 006 FR-017). Inline configuration is off, so a directive in a comment
// cannot change a result, and the suppression ban rejects it as well.
import { readFileSync } from "node:fs";

import tseslint from "typescript-eslint";

// The cyclomatic ceiling (spec 011 FR-004, FR-005) is the complexity budgets' `typescript` section, one policy
// input beside the Go ceilings, so the base's comparator judges its direction (`complexity-from-base`): it only
// ever falls. Bazel names the file; outside Bazel it is the repository's own.
const budgets =
  process.env.COMPLEXITY_BUDGETS ??
  new URL("../../quality/complexity_budgets.json", import.meta.url);
export const ceiling = JSON.parse(readFileSync(budgets, "utf8")).typescript.ceilings.cyclomatic;

const externalOriginPattern = "/^(https?:|wss?:|\\/\\/)/i";

const bffOnlyClientRules = {
  "no-restricted-globals": [
    "error",
    {
      name: "XMLHttpRequest",
      message: "Clients must call the BFF via generated Connect clients.",
    },
    {
      name: "WebSocket",
      message: "Clients must call the BFF via generated Connect clients.",
    },
    {
      name: "EventSource",
      message: "Clients must call the BFF via generated Connect clients.",
    },
  ],
  "no-restricted-properties": [
    "error",
    {
      object: "navigator",
      property: "sendBeacon",
      message: "Non-BFF beacon calls are forbidden.",
    },
    {
      object: "navigator",
      property: "serviceWorker",
      message: "Service workers are forbidden in BFF-only clients.",
    },
    {
      object: "window",
      property: "fetch",
      message: "Use generated Connect clients, not window.fetch.",
    },
    {
      object: "globalThis",
      property: "fetch",
      message: "Use generated Connect clients, not globalThis.fetch.",
    },
    {
      object: "window",
      property: "XMLHttpRequest",
      message: "XMLHttpRequest is forbidden.",
    },
    {
      object: "globalThis",
      property: "XMLHttpRequest",
      message: "XMLHttpRequest is forbidden.",
    },
    {
      object: "window",
      property: "WebSocket",
      message: "WebSocket is forbidden.",
    },
    {
      object: "globalThis",
      property: "WebSocket",
      message: "WebSocket is forbidden.",
    },
    {
      object: "window",
      property: "EventSource",
      message: "EventSource is forbidden.",
    },
    {
      object: "globalThis",
      property: "EventSource",
      message: "EventSource is forbidden.",
    },
  ],
  "no-restricted-syntax": [
    "error",
    {
      selector: `CallExpression[callee.name='fetch'][arguments.0.type='Literal'][arguments.0.value=${externalOriginPattern}]`,
      message: "Client fetch calls to non-same-origin URLs are forbidden; talk only to the BFF.",
    },
    {
      selector: `CallExpression[callee.name='fetch'][arguments.0.type='TemplateLiteral'][arguments.0.quasis.0.value.raw=${externalOriginPattern}]`,
      message: "Client fetch calls to non-same-origin URLs are forbidden; talk only to the BFF.",
    },
    {
      selector: `JSXAttribute[name.name=/^(src|href|action)$/][value.type='Literal'][value.value=${externalOriginPattern}]`,
      message: "External-origin asset or script URLs are forbidden; self-host on the BFF origin.",
    },
    {
      selector: `JSXAttribute[name.name=/^(src|href|action)$/][value.expression.type='Literal'][value.expression.value=${externalOriginPattern}]`,
      message: "External-origin asset or script URLs are forbidden; self-host on the BFF origin.",
    },
    {
      selector: `JSXAttribute[name.name=/^(src|href|action)$/][value.expression.type='TemplateLiteral'][value.expression.quasis.0.value.raw=${externalOriginPattern}]`,
      message: "External-origin asset or script URLs are forbidden; self-host on the BFF origin.",
    },
  ],
};

// Raw fetch() is forbidden across client code except the same-origin config.json bootstrap.
const rawFetchBanRule = {
  "no-restricted-syntax": [
    "error",
    ...bffOnlyClientRules["no-restricted-syntax"].slice(1),
    {
      selector: "CallExpression[callee.name='fetch']:not([arguments.0.value='config.json'])",
      message:
        "Raw fetch() is forbidden in client code; call the BFF through a generated Connect client.",
    },
  ],
};

// web/client/transport.ts may only wrap fetch() inside createConnectTransport({ fetch }) to force credentials: "omit".
const transportFetchBanRule = {
  "no-restricted-syntax": [
    "error",
    ...bffOnlyClientRules["no-restricted-syntax"].slice(1),
    {
      selector:
        "CallExpression[callee.name='fetch']:not(CallExpression[callee.name='createConnectTransport'][arguments.length=1] > ObjectExpression.arguments > Property[computed=false][key.name='fetch'] > ArrowFunctionExpression[async=false][params.length=2][params.0.type='Identifier'][params.0.name='input'][params.1.type='Identifier'][params.1.name='init'] > CallExpression[callee.name='fetch'][arguments.length=2][arguments.0.type='Identifier'][arguments.0.name='input'][arguments.1.type='ObjectExpression'][arguments.1.properties.length=2][arguments.1.properties.0.type='SpreadElement'][arguments.1.properties.0.argument.type='Identifier'][arguments.1.properties.0.argument.name='init'][arguments.1.properties.1.type='Property'][arguments.1.properties.1.computed=false][arguments.1.properties.1.key.name='credentials'][arguments.1.properties.1.value.type='Literal'][arguments.1.properties.1.value.value='omit'])",
      message:
        "Raw fetch() is forbidden in client code; call the BFF through a generated Connect client.",
    },
  ],
};

export default tseslint.config(
  {
    linterOptions: {
      noInlineConfig: true,
      reportUnusedDisableDirectives: "off",
    },
  },
  ...tseslint.configs.recommended,
  { rules: { complexity: ["error", ceiling] } },
  {
    files: ["**/web/app/**/*.{ts,tsx}", "**/web/client/**/*.ts"],
    ignores: ["**/*.test.ts"],
    rules: bffOnlyClientRules,
  },
  {
    files: ["**/web/client/**/*.ts", "**/web/app/**/*.{ts,tsx}"],
    ignores: ["**/*.test.ts", "**/web/client/transport.ts"],
    rules: rawFetchBanRule,
  },
  {
    files: ["**/web/client/transport.ts"],
    rules: transportFetchBanRule,
  },
);
