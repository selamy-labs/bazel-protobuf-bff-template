// BFF-only static lint and built-bundle gate witness (Row 109 Part 3):
// proves ESLint rejects non-BFF network calls and external assets in client code,
// and verifies the built production and development bundles contain no non-BFF URLs or transports.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { ESLint } from "eslint";

import config from "./eslint.config.mjs";

const eslint = new ESLint({ overrideConfigFile: true, overrideConfig: config });

const ALLOWED_BUNDLE_URLS = new Set([
  "http://www.w3.org/1998/Math/MathML",
  "http://www.w3.org/1999/xlink",
  "http://www.w3.org/2000/svg",
  "http://www.w3.org/XML/1998/namespace",
  "https://react.dev/errors/",
]);

const FORBIDDEN_BUNDLE_APIS = [
  "XMLHttpRequest",
  "WebSocket",
  "EventSource",
  "sendBeacon",
  "serviceWorker",
];

function scanHtmlForExternalOrigins(html) {
  const matches = html.match(/(?:https?:|wss?:|\/\/)[^\s"'<>)]+/gi) ?? [];
  return matches.filter((u) => !ALLOWED_BUNDLE_URLS.has(u));
}

function scanBundleForNonBffCalls(js) {
  const findings = [];
  for (const api of FORBIDDEN_BUNDLE_APIS) {
    if (new RegExp(`\\b${api}\\b`).test(js)) {
      findings.push(`forbidden transport API: ${api}`);
    }
  }
  const urls = js.match(/(?:https?:|wss?:)\/\/[^\s"'`<>)]+/gi) ?? [];
  for (const url of new Set(urls)) {
    if (!ALLOWED_BUNDLE_URLS.has(url)) {
      findings.push(`unexpected external URL: ${url}`);
    }
  }
  return findings;
}

async function lintErrors(code, filePath) {
  const [result] = await eslint.lintText(code, { filePath });
  return result.messages.filter((m) => m.severity === 2);
}

test("ESLint refuses non-BFF network APIs and external URLs in client source", async () => {
  const violations = [
    [
      "external fetch literal",
      'export const x = () => fetch("https://api.example.invalid/v1");',
      "web/app/App.tsx",
    ],
    [
      "external http fetch",
      'export const x = () => fetch("http://127.0.0.1:9090/owner");',
      "web/app/signin/oidc.ts",
    ],
    [
      "protocol-relative fetch",
      'export const x = () => fetch("//cdn.example.invalid/data");',
      "web/app/App.tsx",
    ],
    [
      "template literal external fetch",
      "export const x = (p: string) => fetch(`https://api.example.invalid/${p}`);",
      "web/app/App.tsx",
    ],
    [
      "raw relative non-config fetch",
      'export const x = () => fetch("/rest/notes");',
      "web/app/App.tsx",
    ],
    [
      "raw relative fetch in nested web/app subdirectory",
      'export const x = () => fetch("/.well-known/openid-configuration");',
      "web/app/signin/SignIn.tsx",
    ],
    [
      "raw fetch in web/client",
      'export const x = () => fetch("/rest/notes");',
      "web/client/transport.ts",
    ],
    [
      "window.fetch bypass",
      'export const x = () => window.fetch("config.json");',
      "web/app/App.tsx",
    ],
    [
      "globalThis.fetch bypass",
      'export const x = () => globalThis.fetch("config.json");',
      "web/client/transport.ts",
    ],
    [
      "Connect transport fetch wrapper with non-omit credentials",
      'export const t = createConnectTransport({ baseUrl: "", fetch: (input, init) => fetch(input, { ...init, credentials: "include" }) });',
      "web/client/transport.ts",
    ],
    [
      "Connect transport fetch wrapper with trailing spread override",
      'export const t = createConnectTransport({ baseUrl: "", fetch: (input, init) => fetch(input, { ...init, credentials: "omit", ...extra }) });',
      "web/client/transport.ts",
    ],
    [
      "Connect transport fetch wrapper with duplicate credentials override",
      'export const t = createConnectTransport({ baseUrl: "", fetch: (input, init) => fetch(input, { ...init, credentials: "omit", credentials: "include" }) });',
      "web/client/transport.ts",
    ],
    [
      "Connect transport fetch wrapper with spread after credentials",
      'export const t = createConnectTransport({ baseUrl: "", fetch: (input, init) => fetch(input, { credentials: "omit", ...init }) });',
      "web/client/transport.ts",
    ],
    [
      "Connect transport fetch wrapper with mismatched identifier",
      'export const t = createConnectTransport({ baseUrl: "", fetch: (input, init) => fetch(otherUrl, { ...init, credentials: "omit" }) });',
      "web/client/transport.ts",
    ],
    [
      "Connect transport fetch wrapper nested inside helper",
      'export const t = createConnectTransport(wrap({ fetch: (input, init) => fetch(input, { ...init, credentials: "omit" }) }));',
      "web/client/transport.ts",
    ],
    [
      "Connect transport fetch wrapper outside transport.ts",
      'export const t = createConnectTransport({ baseUrl: "", fetch: (input, init) => fetch(input, { ...init, credentials: "omit" }) });',
      "web/app/App.tsx",
    ],
    ["XMLHttpRequest", "export const x = () => new XMLHttpRequest();", "web/app/App.tsx"],
    [
      "WebSocket",
      'export const x = () => new WebSocket("wss://ws.example.invalid");',
      "web/app/App.tsx",
    ],
    ["EventSource", 'export const x = () => new EventSource("/events");', "web/app/App.tsx"],
    [
      "navigator.sendBeacon",
      'export const x = () => navigator.sendBeacon("/t", "1");',
      "web/app/App.tsx",
    ],
    [
      "navigator.serviceWorker",
      'export const x = () => navigator.serviceWorker.register("/sw.js");',
      "web/app/main.tsx",
    ],
    [
      "external JSX img src",
      'export const C = () => <img src="https://cdn.example.invalid/a.png" />;',
      "web/app/App.tsx",
    ],
    [
      "external JSX script src",
      'export const C = () => <script src="//cdn.example.invalid/sdk.js" />;',
      "web/app/App.tsx",
    ],
  ];
  for (const [label, code, filePath] of violations) {
    const errors = await lintErrors(code, filePath);
    assert.ok(errors.length > 0, `expected ESLint refusal for ${label}`);
  }
});

test("ESLint permits same-origin config.json bootstrap and clean Connect client code", async () => {
  const cleanMain =
    'export async function boot(): Promise<Response> { return fetch("config.json"); }\n';
  const cleanClient = "export function ping(x: string): string { return x; }\n";
  assert.deepEqual(await lintErrors(cleanMain, "web/app/main.tsx"), []);
  assert.deepEqual(await lintErrors(cleanClient, "web/client/transport.ts"), []);
  const omitTransport =
    'export const t = createConnectTransport({ baseUrl: "", fetch: (input, init) => fetch(input, { ...init, credentials: "omit" }) });\n';
  assert.deepEqual(await lintErrors(omitTransport, "web/client/transport.ts"), []);
});

test("built production and development bundles contain zero external origins or forbidden APIs", () => {
  for (const envVar of ["WEB_DIST_PROD", "WEB_DIST_DEV"]) {
    const dir = process.env[envVar];
    assert.ok(dir, `${envVar} must be set`);
    const html = readFileSync(path.join(dir, "index.html"), "utf8");
    const js = readFileSync(path.join(dir, "main.js"), "utf8");
    assert.deepEqual(
      scanHtmlForExternalOrigins(html),
      [],
      `${envVar} index.html has external URLs`,
    );
    assert.deepEqual(scanBundleForNonBffCalls(js), [], `${envVar} main.js has non-BFF calls`);
  }
});

test("bundle and HTML scanners fail closed on planted external origins and forbidden APIs", () => {
  assert.ok(
    scanHtmlForExternalOrigins('<script src="https://cdn.example.invalid/app.js"></script>')
      .length > 0,
  );
  assert.ok(
    scanHtmlForExternalOrigins('<link rel="stylesheet" href="//fonts.example.invalid/a.css">')
      .length > 0,
  );
  assert.ok(scanBundleForNonBffCalls('fetch("https://thirdparty.example.invalid/api")').length > 0);
  assert.ok(scanBundleForNonBffCalls("new XMLHttpRequest()").length > 0);
  assert.ok(scanBundleForNonBffCalls('new WebSocket("wss://ws.example.invalid")').length > 0);
  assert.ok(scanBundleForNonBffCalls("navigator.sendBeacon('/x','y')").length > 0);
});
