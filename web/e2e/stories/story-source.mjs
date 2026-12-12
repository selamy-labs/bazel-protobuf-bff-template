// The story sources' closed world, checked on their syntax tree (the TypeScript compiler's parser), not their
// text. A story may only reach what the harness gives it: it takes `test` from ./harness.mjs and uses it only to
// declare a story or to extend it with fixtures of its own; each story takes the journeys fixture and nothing the
// story does not own; and nothing in a story reaches Playwright, the runner, the process, the file system, the
// network, the test's metadata or a value it cannot name. registry.mjs applies this to every story source
// statically; gate-reporter.mjs applies it again to every file that ran, and to every story module it imports.
import path from "node:path";

import ts from "typescript";

/**
 * The modules outside story code that a story may import, by path from the stories directory, and the names it
 * may import from each (null: any name the module exports).
 */
const STORY_IMPORTS = {
  "harness.mjs": null,
  "../stack.mjs": ["startProductionStack", "startStack"],
  "controls/page-server.mjs": ["visitPage"],
};

/** Files under the stories directory that are the gate's own machinery, not story code. */
const INFRASTRUCTURE = new Set([
  "controls/controls.config.mjs",
  "controls/controls.test.mjs",
  "controls/page-server.mjs",
  "gate-reporter.mjs",
  "harness.mjs",
  "registry.mjs",
  "registry.test.mjs",
  "story-source.mjs",
  "witness.mjs",
]);

/** Names a story may not reach, whether as a global, a declaration or a shorthand property. */
const FORBIDDEN_NAMES = new Set([
  "Function",
  "Object",
  "Proxy",
  "Reflect",
  "WebSocket",
  "XMLHttpRequest",
  "__dirname",
  "__filename",
  "createRequire",
  "eval",
  "exports",
  "fetch",
  "global",
  "globalThis",
  "module",
  "process",
  "require",
  "testInfo",
]);

/** Properties a story may not read or name, by any spelling. */
const FORBIDDEN_PROPERTIES = new Set([
  "__defineGetter__",
  "__defineSetter__",
  "__lookupGetter__",
  "__proto__",
  "annotations",
  "constructor",
  "prototype",
]);

/** Fixture names a story's own fixtures may not take: the harness's and Playwright's. */
const RESERVED_FIXTURES = new Set([
  "acceptDownloads",
  "baseURL",
  "browser",
  "browserName",
  "bypassCSP",
  "channel",
  "colorScheme",
  "connectOptions",
  "context",
  "contextOptions",
  "defaultBrowserType",
  "deviceScaleFactor",
  "extraHTTPHeaders",
  "geolocation",
  "hasTouch",
  "headless",
  "httpCredentials",
  "ignoreHTTPSErrors",
  "isMobile",
  "javaScriptEnabled",
  "journeys",
  "launchOptions",
  "locale",
  "navigationTimeout",
  "offline",
  "page",
  "permissions",
  "playwright",
  "proxy",
  "request",
  "screenshot",
  "serviceWorkers",
  "storageState",
  "testIdAttribute",
  "timezoneId",
  "trace",
  "userAgent",
  "video",
  "viewport",
]);

const literalText = (node) =>
  ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isNumericLiteral(node)
    ? node.text
    : null;

const hasDeclaredPropertyName = (node) =>
  ts.isPropertyAssignment(node) ||
  ts.isShorthandPropertyAssignment(node) ||
  ts.isMethodDeclaration(node) ||
  ts.isPropertyDeclaration(node) ||
  ts.isGetAccessorDeclaration(node) ||
  ts.isSetAccessorDeclaration(node);

const isFunction = (node) =>
  node !== undefined && (ts.isArrowFunction(node) || ts.isFunctionExpression(node));

const isTopLevel = (statement) =>
  statement.parent !== undefined && ts.isSourceFile(statement.parent);

/** The names an object binding pattern takes, or null if it renames, defaults, nests or collects the rest. */
function plainNames(pattern) {
  if (!ts.isObjectBindingPattern(pattern)) {
    return null;
  }
  const names = [];
  for (const element of pattern.elements) {
    if (
      element.dotDotDotToken ||
      element.propertyName ||
      element.initializer ||
      !ts.isIdentifier(element.name)
    ) {
      return null;
    }
    names.push(element.name.text);
  }
  return names;
}

/** Is this identifier a name in a property position (a.name, { name: v }, { name: v } = x), not a reference? */
function isPropertyName(node) {
  const parent = node.parent;
  return (
    ((ts.isPropertyAccessExpression(parent) || ts.isPropertyAssignment(parent)) &&
      parent.name === node) ||
    (ts.isBindingElement(parent) && parent.propertyName === node) ||
    ((ts.isMethodDeclaration(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isGetAccessorDeclaration(parent) ||
      ts.isSetAccessorDeclaration(parent)) &&
      parent.name === node) ||
    isImportOrExportName(parent)
  );
}

function isImportOrExportName(parent) {
  return (
    ts.isImportSpecifier(parent) ||
    ts.isExportSpecifier(parent) ||
    ts.isImportClause(parent) ||
    ts.isNamespaceImport(parent)
  );
}

const resolveImport = (file, specifier) =>
  specifier.startsWith(".")
    ? path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier))
    : null;

class StoryModule {
  constructor(file, source, isStory) {
    this.file = file;
    this.isStory = isStory;
    this.sourceFile = ts.createSourceFile(
      file,
      source,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.JS,
    );
    this.problems = [];
    this.stories = []; // { title, fixtures: [names] }
    this.helpers = []; // story modules this one imports, by path from the stories directory
    this.testNames = new Set(); // local names bound to the harness's test or an extension of it
    this.ownFixtures = new Set(); // fixtures this file's extensions declare
    this.takesHarnessTest = false;
  }

  problem(node, what) {
    const { line } = this.sourceFile.getLineAndCharacterOfPosition(node.getStart(this.sourceFile));
    this.problems.push(`${this.file}:${line + 1}: ${what}`);
  }

  check() {
    for (const diagnostic of this.sourceFile.parseDiagnostics ?? []) {
      this.problems.push(
        `${this.file}: does not parse: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, " ")}`,
      );
    }
    for (const statement of this.sourceFile.statements) {
      if (ts.isImportDeclaration(statement)) {
        this.checkImport(statement);
      }
    }
    const visit = (node) => {
      this.checkNode(node);
      ts.forEachChild(node, visit);
    };
    visit(this.sourceFile);
    if (this.isStory) {
      if (!this.takesHarnessTest) {
        this.problems.push(`${this.file}: does not take its test from ./harness.mjs`);
      }
      if (this.stories.length === 0) {
        this.problems.push(`${this.file}: declares no story`);
      }
    }
    return this;
  }

  checkImport(statement) {
    const specifier = statement.moduleSpecifier.text;
    const target = resolveImport(this.file, specifier);
    const clause = statement.importClause;
    if (target === null || (target.startsWith("../") && !Object.hasOwn(STORY_IMPORTS, target))) {
      this.problem(
        statement,
        `imports ${specifier}: a story reaches only the harness and its own modules`,
      );
      return;
    }
    if (INFRASTRUCTURE.has(target) && !Object.hasOwn(STORY_IMPORTS, target)) {
      this.problem(statement, `imports ${specifier}, the gate's own machinery`);
      return;
    }
    if (clause === undefined || clause.name !== undefined || clause.isTypeOnly) {
      this.problem(statement, `imports ${specifier} other than by named bindings`);
      return;
    }
    if (clause.namedBindings === undefined || !ts.isNamedImports(clause.namedBindings)) {
      this.problem(statement, `imports all of ${specifier} as one value`);
      return;
    }
    this.checkImportBindings(clause.namedBindings, target, specifier);
  }

  checkImportBindings(bindings, target, specifier) {
    const allowed = Object.hasOwn(STORY_IMPORTS, target) ? STORY_IMPORTS[target] : null;
    for (const element of bindings.elements) {
      const imported = (element.propertyName ?? element.name).text;
      if (allowed !== null && !allowed.includes(imported)) {
        this.problem(element, `imports ${imported} from ${specifier}`);
      }
      if (target === "harness.mjs" && imported === "test") {
        this.takesHarnessTest = true;
        this.testNames.add(element.name.text);
      }
    }
    if (!Object.hasOwn(STORY_IMPORTS, target)) {
      this.helpers.push(target);
    }
  }

  // const extended = test.extend({ stack: async ({}, use) => { ... } }): fixtures of the story's own, none of
  // which may replace the harness's or Playwright's.
  collectExtension(statement) {
    if (!ts.isVariableStatement(statement)) {
      return;
    }
    for (const declaration of statement.declarationList.declarations) {
      const call = declaration.initializer;
      if (
        !ts.isIdentifier(declaration.name) ||
        call === undefined ||
        !ts.isCallExpression(call) ||
        !ts.isPropertyAccessExpression(call.expression) ||
        call.expression.name.text !== "extend" ||
        !ts.isIdentifier(call.expression.expression) ||
        !this.testNames.has(call.expression.expression.text)
      ) {
        continue;
      }
      if ((statement.declarationList.flags & ts.NodeFlags.Const) === 0) {
        this.problem(
          declaration,
          `extends the harness's test into a binding that can be reassigned`,
        );
      }
      this.testNames.add(declaration.name.text);
      this.checkFixtures(call);
    }
  }

  checkFixtures(call) {
    const [fixtures, ...rest] = call.arguments;
    if (rest.length > 0 || fixtures === undefined || !ts.isObjectLiteralExpression(fixtures)) {
      this.problem(call, "extends the harness's test other than with one object of fixtures");
      return;
    }
    for (const property of fixtures.properties) {
      if (!ts.isPropertyAssignment(property) || !ts.isIdentifier(property.name)) {
        this.problem(
          property,
          "declares a fixture other than as `name: async ({ ... }, use) => { ... }`",
        );
        continue;
      }
      this.checkFixture(property);
    }
  }

  checkFixture(property) {
    const name = property.name.text;
    if (RESERVED_FIXTURES.has(name)) {
      this.problem(property, `overrides the ${name} fixture`);
      return;
    }
    const fixture = property.initializer;
    const params = isFunction(fixture) ? fixture.parameters : [];
    const taken = params.length > 0 ? plainNames(params[0].name) : null;
    if (
      !isFunction(fixture) ||
      params.length !== 2 ||
      taken === null ||
      !ts.isIdentifier(params[1].name)
    ) {
      this.problem(
        property,
        `declares the ${name} fixture other than as \`async ({ ... }, use) => { ... }\``,
      );
      return;
    }
    for (const other of taken.filter((t) => RESERVED_FIXTURES.has(t))) {
      this.problem(property, `the ${name} fixture takes ${other}`);
    }
    this.ownFixtures.add(name);
  }

  // extended("title", async ({ journeys, stack }) => { ... }) as a statement of its own at the top of the file.
  checkStory(call) {
    if (!this.isStory) {
      this.problem(call, "declares a story outside a story file");
    }
    const [title, body, ...rest] = call.arguments;
    const text = title === undefined ? null : literalText(title);
    if (text === null || rest.length > 0 || !isFunction(body)) {
      this.problem(
        call,
        'declares a story other than as `test("title", async ({ journeys }) => { ... })`',
      );
      return;
    }
    const taken = body.parameters.length === 1 ? plainNames(body.parameters[0].name) : null;
    if (taken === null) {
      this.problem(body, `"${text}" takes something other than its fixtures, by name`);
      this.stories.push({ title: text, fixtures: [] });
      return;
    }
    for (const name of taken.filter((t) => t !== "journeys" && !this.ownFixtures.has(t))) {
      this.problem(
        body,
        `"${text}" takes the ${name} fixture, which is neither journeys nor its own`,
      );
    }
    this.stories.push({ title: text, fixtures: taken });
  }

  checkNode(node) {
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      this.problem(node, "imports a module at run time (import())");
    } else if (ts.isMetaProperty(node)) {
      this.problem(node, "reads import.meta");
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined) {
      this.problem(node, "re-exports another module");
    } else {
      this.checkValueNode(node);
    }
  }

  checkValueNode(node) {
    if (ts.isElementAccessExpression(node)) {
      this.checkElementAccess(node);
    } else if (ts.isPropertyAccessExpression(node)) {
      this.checkProperty(node, node.name.text);
    } else if (ts.isBindingElement(node)) {
      this.checkBinding(node);
    } else if (ts.isComputedPropertyName(node)) {
      this.checkNamedProperty(node, node);
    } else if (hasDeclaredPropertyName(node)) {
      if (!ts.isComputedPropertyName(node.name)) this.checkNamedProperty(node, node.name);
    } else if (ts.isIdentifier(node)) {
      this.checkIdentifier(node);
    } else if (ts.isDeleteExpression(node)) {
      this.problem(node, "deletes a property");
    } else if (isAssignment(node) && !ts.isIdentifier(unwrap(assignmentTarget(node)))) {
      this.problem(node, "assigns to a property of a value it did not make");
    }
  }

  checkBinding(node) {
    const name = node.propertyName ?? node.name;
    if (!ts.isObjectBindingPattern(name)) this.checkNamedProperty(node, name);
  }

  checkNamedProperty(node, name) {
    if (ts.isComputedPropertyName(name)) {
      const key = literalText(name.expression);
      if (key === null) this.problem(node, "reads a property by a computed name");
      else this.checkProperty(node, key);
    } else if (ts.isIdentifier(name)) {
      this.checkProperty(node, name.text);
    } else {
      const key = literalText(name);
      if (key !== null) this.checkProperty(node, key);
    }
  }

  checkElementAccess(node) {
    const key = literalText(node.argumentExpression);
    if (key === null) {
      this.problem(node, "reads a property by a computed name");
    } else {
      this.checkProperty(node, key);
    }
  }

  checkProperty(node, name) {
    if (FORBIDDEN_PROPERTIES.has(name)) {
      this.problem(node, `reads ${name}`);
    }
  }

  checkIdentifier(node) {
    if (isPropertyName(node)) {
      return;
    }
    const name = node.text;
    if (FORBIDDEN_NAMES.has(name)) {
      this.problem(node, `reaches for ${name}`);
      return;
    }
    if (this.testNames.has(name)) {
      this.checkTestReference(node);
      return;
    }
    if (name === "expect" && isDeclaration(node)) {
      this.problem(node, "declares its own expect");
    }
    if (name === "journeys") {
      this.checkJourneysReference(node);
    }
  }

  // The test may be called to declare a story, or extended once into a const; nothing else.
  checkTestReference(node) {
    const parent = node.parent;
    if (ts.isImportSpecifier(parent)) {
      return;
    }
    if (
      ts.isVariableDeclaration(parent) &&
      parent.name === node &&
      this.isExtensionDeclaration(parent)
    ) {
      return;
    }
    if (
      ts.isCallExpression(parent) &&
      parent.expression === node &&
      ts.isExpressionStatement(parent.parent) &&
      isTopLevel(parent.parent)
    ) {
      this.checkStory(parent);
      return;
    }
    if (this.isExtendReference(node)) {
      return;
    }
    const use =
      ts.isPropertyAccessExpression(parent) && parent.expression === node
        ? `.${parent.name.text}`
        : "";
    this.problem(
      node,
      `uses ${node.text}${use} other than to declare a story or extend it with fixtures of its own`,
    );
  }

  isExtendReference(node) {
    const parent = node.parent;
    return (
      ts.isPropertyAccessExpression(parent) &&
      parent.expression === node &&
      parent.name.text === "extend" &&
      ts.isCallExpression(parent.parent) &&
      parent.parent.expression === parent &&
      ts.isVariableDeclaration(parent.parent.parent) &&
      this.isExtensionDeclaration(parent.parent.parent)
    );
  }

  isExtensionDeclaration(declaration) {
    const statement = declaration.parent?.parent;
    return (
      statement !== undefined &&
      ts.isVariableStatement(statement) &&
      isTopLevel(statement) &&
      ts.isIdentifier(declaration.name) &&
      this.testNames.has(declaration.name.text) &&
      declaration.initializer !== undefined &&
      ts.isCallExpression(declaration.initializer) &&
      ts.isPropertyAccessExpression(declaration.initializer.expression) &&
      declaration.initializer.expression.name.text === "extend"
    );
  }

  // journeys is the harness's: a story opens pages through it or hands it on, and never makes or replaces one.
  checkJourneysReference(node) {
    const parent = node.parent;
    const storyParameter =
      ts.isBindingElement(parent) &&
      ts.isObjectBindingPattern(parent.parent) &&
      ts.isParameter(parent.parent.parent) &&
      this.isStoryBody(parent.parent.parent.parent);
    const opens =
      ts.isPropertyAccessExpression(parent) &&
      parent.expression === node &&
      parent.name.text === "open" &&
      ts.isCallExpression(parent.parent) &&
      parent.parent.expression === parent;
    const handedOn = ts.isCallExpression(parent) && parent.arguments.includes(node);
    if (!storyParameter && !opens && !handedOn) {
      this.problem(node, "uses journeys other than to open a page or hand it to a helper");
    }
  }

  isStoryBody(fn) {
    const call = fn?.parent;
    return (
      isFunction(fn) &&
      ts.isCallExpression(call) &&
      call.arguments[1] === fn &&
      ts.isIdentifier(call.expression) &&
      this.testNames.has(call.expression.text)
    );
  }
}

function isAssignment(node) {
  if (ts.isBinaryExpression(node)) {
    const kind = node.operatorToken.kind;
    return kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment;
  }
  return (
    (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
    (node.operator === ts.SyntaxKind.PlusPlusToken ||
      node.operator === ts.SyntaxKind.MinusMinusToken)
  );
}

const assignmentTarget = (node) => (ts.isBinaryExpression(node) ? node.left : node.operand);

function unwrap(node) {
  let current = node;
  while (ts.isParenthesizedExpression(current)) {
    current = current.expression;
  }
  return current;
}

function isDeclaration(node) {
  const parent = node.parent;
  return (
    (ts.isVariableDeclaration(parent) ||
      ts.isParameter(parent) ||
      ts.isBindingElement(parent) ||
      ts.isFunctionDeclaration(parent) ||
      ts.isClassDeclaration(parent)) &&
    parent.name === node
  );
}

/**
 * Checks one story source. file: its path from the stories directory (imports resolve against it). isStory: a
 * file Playwright runs (declares stories) rather than a module stories import. Returns { problems, stories:
 * [{ title, fixtures }], helpers: [story modules it imports, by path from the stories directory] }.
 */
export function analyzeStory(file, source, { isStory = true } = {}) {
  const module = new StoryModule(file, source, isStory).check();
  return { problems: module.problems, stories: module.stories, helpers: module.helpers };
}

/**
 * Checks a story file and every story module it imports, transitively. read(file) returns a source by its path
 * from the stories directory, or undefined if there is none.
 */
export function analyzeStoryTree(file, read) {
  const problems = [];
  const seen = new Set();
  const pending = [[file, true]];
  while (pending.length > 0) {
    const [next, isStory] = pending.shift();
    if (seen.has(next)) {
      continue;
    }
    seen.add(next);
    const source = read(next);
    if (source === undefined) {
      problems.push(`${next}: a story imports it, and it is not there`);
      continue;
    }
    const result = analyzeStory(next, source, { isStory });
    problems.push(...result.problems);
    pending.push(...result.helpers.map((helper) => [helper, false]));
  }
  return problems;
}
