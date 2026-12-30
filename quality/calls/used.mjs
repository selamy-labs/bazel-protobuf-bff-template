// Prints the calls a production web client uses: each call, a tab and where it is used.
//
//   used.mjs <tsconfig.json> <entry point>...
//
// TypeScript's own language service resolves each use, so a call is matched by its generated declaration and
// never by its name. Only files an entry point reaches are read, so a use in a test does not count. Paths are
// relative to the working directory, and `typescript` (5 or 6; 7 has no such interface) resolves from there.
// CALLS_TYPESCRIPT names another package, for a host that has 7 and installs 6 under an alias.
//
// Exit 0 prints the uses, and 2 means they could not be judged.
import { createRequire } from "node:module";
import path from "node:path";

function refuse(message) {
  console.error(`used-calls: ${message}`);
  process.exit(2);
}

const root = process.cwd();
const ts = createRequire(path.join(root, "resolve.js"))(
  process.env.CALLS_TYPESCRIPT ?? "typescript",
);
if (typeof ts.createLanguageService !== "function") {
  refuse(
    `TypeScript ${ts.version} has no language service interface; set CALLS_TYPESCRIPT to a package that holds 5 or 6`,
  );
}
const [config, ...entries] = process.argv.slice(2);
if (config === undefined || entries.length === 0) {
  refuse("expected a tsconfig and at least one entry point");
}

const relative = (file) => path.relative(root, file);
const text = (diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, " ");

function compilerOptions() {
  const { config: json, error } = ts.readConfigFile(config, ts.sys.readFile);
  if (error) {
    refuse(text(error));
  }
  const parsed = ts.convertCompilerOptionsFromJson(
    json.compilerOptions,
    path.dirname(path.resolve(config)),
  );
  if (parsed.errors.length > 0) {
    refuse(parsed.errors.map(text).join("; "));
  }
  return { ...parsed.options, noEmit: true };
}

function languageService() {
  const options = compilerOptions();
  const files = entries.map((entry) => path.resolve(entry));
  return ts.createLanguageService({
    ...ts.sys,
    getCompilationSettings: () => options,
    getCurrentDirectory: () => root,
    getDefaultLibFileName: (settings) => ts.getDefaultLibFilePath(settings),
    getScriptFileNames: () => files,
    getScriptSnapshot: (file) =>
      ts.sys.fileExists(file) ? ts.ScriptSnapshot.fromString(ts.sys.readFile(file)) : undefined,
    getScriptVersion: () => "0",
    useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
  });
}

const service = languageService();
const program = service.getProgram();
const checker = program.getTypeChecker();

// A type that does not resolve becomes `any`, which would hide a use.
const errors = ts
  .getPreEmitDiagnostics(program)
  .filter((d) => d.category === ts.DiagnosticCategory.Error);
if (errors.length > 0) {
  refuse(
    `the client does not type-check: ${errors
      .slice(0, 5)
      .map((d) => `${d.file ? relative(d.file.fileName) : config}: ${text(d)}`)
      .join("; ")}`,
  );
}

const sources = program
  .getSourceFiles()
  .filter((file) => !file.isDeclarationFile && !file.fileName.includes("/node_modules/"));

function walk(node, visit) {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}

/** The call a generated member stands for: protoc-gen-es tags each with `@generated from rpc <service>.<method>`. */
function generatedCall(node) {
  if (!ts.isPropertySignature(node)) {
    return undefined;
  }
  for (const tag of ts.getJSDocTags(node)) {
    const match = /^from rpc (\S+)\.(\w+)$/.exec(
      (ts.getTextOfJSDocComment(tag.comment) ?? "").trim(),
    );
    if (tag.tagName.text === "generated" && match) {
      return `/${match[1]}/${match[2]}`;
    }
  }
  return undefined;
}

const generatedCalls = new Map();
const names = new Set();
const generatedFiles = new Set();
for (const file of sources) {
  walk(file, (node) => {
    const call = generatedCall(node);
    if (call !== undefined) {
      generatedCalls.set(node, call);
      names.add(node.name.text);
      generatedFiles.add(file.fileName);
    }
  });
}
if (generatedCalls.size === 0) {
  refuse("no entry point reaches a generated service");
}

function members(type, name) {
  return type.getProperty(name)?.declarations ?? [];
}

const inputs = new Map();
const unknown = Symbol("unknown implementation");

// A narrower declaration proves an RPC only if all its observed inputs trace back to that RPC.
function connectMembers(from, to, name) {
  const sources = from.flags & ts.TypeFlags.Any ? [unknown] : members(from, name);
  for (const target of members(to, name)) {
    const others = sources.filter((source) => source !== target);
    if (others.length > 0) {
      const incoming = inputs.get(target) ?? new Set();
      others.forEach((source) => incoming.add(source));
      inputs.set(target, incoming);
    }
  }
}

for (const file of sources) {
  walk(file, (node) => {
    const expected = ts.isExpression(node) ? checker.getContextualType(node) : undefined;
    if (expected !== undefined) {
      const from = checker.getTypeAtLocation(node);
      const to = checker.getNonNullableType(expected);
      names.forEach((name) => connectMembers(from, to, name));
    }
  });
}

function provenCall(declaration) {
  const pending = new Set([declaration]);
  let call;
  for (const source of pending) {
    const generated = generatedCalls.get(source);
    if (generated !== undefined && call !== undefined && call !== generated) {
      return undefined;
    }
    call ??= generated;
    const incoming = inputs.get(source);
    if (incoming === undefined && generated === undefined) {
      return undefined;
    }
    incoming?.forEach((input) => pending.add(input));
  }
  return call;
}

const proven = new Map();
for (const declaration of new Set([...generatedCalls.keys(), ...inputs.keys()])) {
  const call = provenCall(declaration);
  if (call !== undefined) {
    proven.set(declaration, call);
  }
}

function tokenAt(file, position) {
  let found = file;
  walk(file, (node) => {
    if (node.getStart(file) <= position && position < node.getEnd()) {
      found = node;
    }
  });
  return found;
}

/** A type, or a member being defined, names a call without using it. */
function isUse(token) {
  const { parent } = token;
  const defines =
    ts.isPropertySignature(parent) ||
    ts.isMethodSignature(parent) ||
    ts.isPropertyDeclaration(parent) ||
    ts.isPropertyAssignment(parent) ||
    ts.isMethodDeclaration(parent);
  if (defines && parent.name === token) {
    return false;
  }
  for (let node = token; node !== undefined; node = node.parent) {
    if (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node)) {
      return false;
    }
  }
  return true;
}

function matchesReceiver(token, call) {
  const { parent } = token;
  const propertyAccess = ts.isPropertyAccessExpression(parent) && parent.name === token;
  const elementAccess = ts.isElementAccessExpression(parent) && parent.argumentExpression === token;
  if (!propertyAccess && !elementAccess) {
    return true;
  }
  const receiver = checker.getNonNullableType(checker.getTypeAtLocation(parent.expression));
  const declarations = members(receiver, token.text);
  return (
    declarations.length > 0 && declarations.every((declaration) => proven.get(declaration) === call)
  );
}

const lines = new Set();
for (const [declaration, call] of proven) {
  const origin = declaration.getSourceFile();
  const found = service.findReferences(origin.fileName, declaration.name.getStart(origin)) ?? [];
  for (const { fileName, textSpan } of found.flatMap((symbol) => symbol.references)) {
    const file = program.getSourceFile(fileName);
    if (generatedFiles.has(fileName) || !sources.includes(file)) {
      continue;
    }
    const token = tokenAt(file, textSpan.start);
    if (!isUse(token) || !matchesReceiver(token, call)) {
      continue;
    }
    const { line } = file.getLineAndCharacterOfPosition(textSpan.start);
    lines.add(`${call}\t${relative(fileName)}:${line + 1}`);
  }
}
process.stdout.write(
  [...lines]
    .sort()
    .map((line) => `${line}\n`)
    .join(""),
);
