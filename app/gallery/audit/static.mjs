// File-local TypeScript syntax and conservative string evidence. Browser checks cover effects,
// focus and layout. No imports from the application or requests to deployment URLs.
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = fileURLToPath(new URL("../../", import.meta.url));
const uiCode = /\.(?:[cm]?[jt]sx?|html)$/;
const ignored = /^(?:node_modules|dist(?:-.*)?|\.cache|gallery\/(?:reports|screenshots))$/;

async function* files(dir = "") {
  const entries = await readdir(root + dir, { withFileTypes: true });
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name, "en"))) {
    const name = dir + entry.name;
    if (entry.isDirectory()) {
      if (!ignored.test(entry.name) && !ignored.test(name)) yield* files(name + "/");
      continue;
    }
    if (!entry.isFile() || !/\.(?:[cm]?[jt]sx?|css|html|md|json)$/.test(name) || name.endsWith("package-lock.json")) {
      continue;
    }
    const role = name.endsWith(".md")
      ? "Docs"
      : /^(?:test\/|gallery\/(?:test|unit)\.)|(?:_test|\.test)\./.test(name)
      ? "Tests"
      : name.startsWith("i18n/")
      ? "Catalogs"
      : /^(?:build\.ts|gallery\/(?:bench|a11y|audit)\/|gallery\/(?:server|browser)\.)/.test(name) ||
          name.endsWith(".json")
      ? "Tools"
      : name.startsWith("gallery/")
      ? "Gallery"
      : "App";
    const text = await readFile(root + name, "utf8");
    const loc = (pos) => "app/" + name + ":" + text.slice(0, pos).split("\n").length;
    yield { name, text, role, loc };
  }
}

function anchors(html, loc, checks) {
  for (const match of html.matchAll(/<a\b([^>]*?)>/gi)) {
    const attr = match[1].match(/\bhref\s*=\s*(["'])(.*?)\1/i);
    if (!attr) checks.fail(loc(match.index), "Anchor without a destination");
    else checks.link(attr[2], loc(match.index));
  }
}

const esc = (s) => String(s).replaceAll("|", "\\|").replaceAll("\n", " ");
const slots = (s) => (s.match(/\{\w+\}/g) ?? []).sort().join();
const literal = (node) => node && ts.isStringLiteralLike(node) ? node.text : undefined;

// An explicitly removed listener (el.onclick = null) is not a handler. Resolve unique
// local function names as well as inline arrows, including blocks containing only comments.
function inert(node) {
  if (!node) return true;
  if (ts.isParenthesizedExpression(node)) return inert(node.expression);
  if (ts.isBlock(node)) return node.statements.every(inert);
  if (ts.isReturnStatement(node)) return inert(node.expression);
  if (ts.isVoidExpression(node)) return inert(node.expression);
  return ts.isEmptyStatement(node) || ts.isLiteralExpression(node) ||
    ts.isIdentifier(node) && node.text === "undefined" ||
    [ts.SyntaxKind.NullKeyword, ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword].includes(node.kind);
}

function inspectCode({ name, text, loc }, checks) {
  const tree = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
  const names = new Set(name === "src/lend.ts" ? ["label"] : []);
  const functions = new Map();
  const handlers = [];
  function visit(node) {
    if (ts.isImportDeclaration(node) && literal(node.moduleSpecifier)?.endsWith("/i18n.ts")) {
      for (const spec of node.importClause?.namedBindings?.elements ?? []) {
        if ((spec.propertyName ?? spec.name).text === "t") names.add(spec.name.text);
      }
    }
    if (ts.isFunctionDeclaration(node) || ts.isVariableDeclaration(node)) {
      const key = node.name?.getText();
      functions.set(key, functions.has(key) ? null : node.initializer ?? node);
    }
    if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) {
      if (/^[\w\s-]+$/.test(node.text)) {
        for (const token of node.text.trim().split(/\s+/)) checks.tokens.add(token);
      }
    }
    if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) {
      const markup = ts.isTemplateExpression(node)
        ? node.head.text + node.templateSpans.map((s) => "\${}" + s.literal.text).join("")
        : node.text;
      if (/<a\b/i.test(markup)) anchors(markup, (offset) => loc(node.getStart() + offset + 1), checks);
    }
    if (ts.isCallExpression(node)) {
      const [a, b] = node.arguments;
      const method = node.expression.getText();
      if (names.has(method)) {
        const collect = (expr) => {
          if (ts.isConditionalExpression(expr)) {
            collect(expr.whenTrue);
            collect(expr.whenFalse);
          } else if (literal(expr) !== undefined) checks.key(expr.text, loc(expr.getStart()));
          else checks.dynamic.push(loc(expr.getStart()));
        };
        if (a) collect(a);
      }
      if (
        method === "tr" && name.startsWith("gallery/") &&
        (node.arguments.length !== 3 || node.arguments.some((n) => literal(n)?.trim() === ""))
      ) {
        checks.fail(loc(node.getStart()), "Missing gallery translation");
      }
      if (method.endsWith("addEventListener") && b) handlers.push(b);
      if (method.endsWith(".setAttribute") && literal(a) === "href") checks.link(literal(b), loc(node.getStart()));
      if (name === "src/island.ts" && method === "button" && literal(a)) checks.go.set(a.text, loc(a.getStart()));
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const left = node.left.getText();
      if (/\.on(?:click|dblclick|input|change|submit|keydown|keyup|pointerdown|pointerup)$/i.test(left)) {
        handlers.push(node.right);
      }
      if (left.endsWith(".href")) checks.link(literal(node.right), loc(node.getStart()));
    }
    if (ts.isPropertyAssignment(node) && /^(?:onClick|onChange|onSubmit|act)$/i.test(node.name.getText())) {
      handlers.push(node.initializer);
    }
    if (ts.isJsxAttribute(node) && /^on[A-Z]/.test(node.name.getText()) && node.initializer?.expression) {
      handlers.push(node.initializer.expression);
    }
    if (ts.isSwitchStatement(node) && node.expression.getText().endsWith(".dataset.go")) {
      for (const clause of node.caseBlock.clauses) checks.cases.add(literal(clause.expression));
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  for (const node of handlers) {
    const fn = ts.isIdentifier(node) ? functions.get(node.text) : node;
    if (!fn?.body) continue;
    checks.handlers++;
    if (inert(fn.body)) checks.fail(loc(node.getStart()), "Empty event handler");
  }
}

function markers(file, counts, notes, fail) {
  const { role, text, loc } = file;
  const ui = ["App", "Gallery", "Catalogs"].includes(role);
  const row = counts.get(role);
  row[0]++;
  const reasons = new Map();
  for (const match of text.matchAll(/\b(?:TODO|FIXME|stub\w*|placeholders?|not[\s-]+implemented)\b/gi)) {
    const word = match[0].toLowerCase();
    const category = /^(todo|fixme)$/.test(word) ? 1 : word.startsWith("stub") ? 2 : word.startsWith("place") ? 3 : 4;
    row[category]++;
    if (!ui) continue;
    const pos = match.index;
    const before = text.slice(Math.max(0, pos - 24), pos);
    const after = text.slice(pos + word.length);
    let reason;
    if (category === 3) {
      if (before.endsWith("::")) reason = "Input hint selector";
      else if (/[\s.]$/.test(before) && /^\s*=/.test(after)) reason = "Input hint";
      else if (before.endsWith(".") || /(?:getAttribute\(|\[|,\s*)["']?$/.test(before)) reason = "Input hint lookup";
    }
    const where = loc(pos);
    if (!reason) fail(where, "Unclassified " + match[0] + " marker");
    else {
      if (!reasons.has(reason)) reasons.set(reason, new Set());
      reasons.get(reason).add(where.split(":").pop());
    }
  }
  for (const [reason, lines] of reasons) notes.push(reason + " · app/" + file.name + ":" + [...lines].join(", "));
}

export async function staticAudit() {
  const input = [];
  for await (const source of files()) input.push(source);
  const sources = input.filter((file) => ["App", "Gallery"].includes(file.role) && uiCode.test(file.name));
  const catalogs = input.filter((file) => file.role === "Catalogs").map((file) => ({
    ...file,
    data: JSON.parse(file.text),
  }));
  const en = catalogs.find((file) => file.name === "i18n/en.json").data;
  const failures = [], notes = [];
  const fail = (where, reason) => failures.push(where + " — " + reason);
  const counts = new Map(
    ["App", "Gallery", "Catalogs", "Tests", "Tools", "Docs"].map((role) => [role, [0, 0, 0, 0, 0]]),
  );
  const css = new Map(), markup = new Set(), keys = new Set();
  const all = sources.map((file) => file.text).join("\n");
  const ids = new Set([...all.matchAll(/\bid=["']([^"']+)["']/g)].map((m) => m[1]));
  const build = input.find((f) => f.name === "build.ts").text;
  const checks = {
    fail,
    handlers: 0,
    links: 0,
    runtimeLinks: 0,
    dynamic: [],
    tokens: new Set(),
    go: new Map(),
    cases: new Set(),
    key(key, where) {
      keys.add(key);
      if (!Object.hasOwn(en, key)) fail(where, "Unknown translation " + JSON.stringify(key));
    },
    link(value, where) {
      checks.links++;
      if (value === undefined || value.includes("\${")) {
        checks.runtimeLinks++;
        notes.push("Runtime link or download · " + where);
        return;
      }
      const href = value.trim();
      if (!href || href === "#" || /^javascript:/i.test(href)) fail(where, "Inert href");
      else if (href.startsWith("#")) {
        if (!ids.has(href.slice(1))) fail(where, "Unknown fragment " + href);
      } else if (!/^(?:[a-z]+:|\/\/)/i.test(href)) {
        const path = href.split(/[?#]/)[0].replace(/^\.?\//, "");
        if (
          path && !input.some((f) => f.name === path || f.name === "gallery/" + path) && !build.includes("/" + path)
        ) {
          fail(where, "Missing local link target " + href);
        }
      }
    },
  };

  const i18n = input.find((file) => file.name === "src/i18n.ts");
  for (const match of i18n.text.matchAll(/from "\.\.\/(i18n\/\w+\.json)"/g)) {
    if (!catalogs.some((file) => file.name === match[1])) fail(i18n.loc(match.index), "Missing catalog " + match[1]);
  }
  for (const file of input) {
    markers(file, counts, notes, fail);
    if (file.name.endsWith(".css")) {
      const clean = file.text.replace(/\/\*[^]*?\*\//g, (s) => " ".repeat(s.length));
      for (const selector of clean.matchAll(/[^{}]+\{/g)) {
        for (const match of selector[0].matchAll(/\.([a-zA-Z_-][\w-]*)/g)) {
          if (!css.has(match[1])) css.set(match[1], file.loc(selector.index + match.index));
        }
      }
    }
  }
  for (const file of catalogs) {
    for (const key of new Set([...Object.keys(en), ...Object.keys(file.data)])) {
      const value = file.data[key];
      if (!Object.hasOwn(en, key) || !value?.trim() || slots(key) !== slots(value)) {
        const pos = file.text.indexOf(JSON.stringify(key));
        fail(
          pos < 0 ? "app/" + file.name : file.loc(pos),
          "Missing, extra or malformed translation " + JSON.stringify(key),
        );
      }
    }
  }
  for (const { name, text, loc } of sources) {
    if (!name.endsWith(".html")) inspectCode({ name, text, loc }, checks);
    else anchors(text, loc, checks);
    for (const m of text.matchAll(/\bonclick\s*=\s*(?:(["'])\s*\1|\{\s*\([^)]*\)\s*=>\s*\{\s*\}\s*\})/gi)) {
      fail(loc(m.index), "Empty inline click handler");
    }
    if (name === "src/island.ts" || name === "index.html") {
      for (const m of text.matchAll(/\sdata-go=["']([\w-]+)["']/g)) checks.go.set(m[1], loc(m.index));
    }
    if (name === "index.html") {
      for (const m of text.matchAll(/\s(?:aria-label|title|placeholder)="([^"]+)"/g)) {
        if (m[1] === "Cora") notes.push("Default agent name · " + loc(m.index));
        else checks.key(m[1], loc(m.index));
      }
      for (const m of text.matchAll(/(?:class="cmd-filter"|id="(?:model-name|add-agent)")[^>]*>([^<]+)</g)) {
        checks.key(m[1], loc(m.index));
      }
    }
  }
  for (const [action, where] of checks.go) {
    if (!checks.cases.has(action)) fail(where, "Missing Island action " + action);
  }
  for (const attr of (all + "\n" + build).matchAll(/\bclass\s*=\s*["']([\w\s-]+)/g)) {
    for (const name of attr[1].trim().split(/\s+/)) markup.add(name);
  }
  const indirect = [];
  const generated = [...all.matchAll(/\bclass\s*=\s*["'][\w\s-]*?([\w-]+-)\$\{/g)].map((m) => m[1]);
  for (const [name, where] of css) {
    if (markup.has(name)) continue;
    if (checks.tokens.has(name)) indirect.push(name);
    else if (generated.some((prefix) => name.startsWith(prefix))) {
      notes.push("Possible generated class ." + name + " · " + where);
    } else fail(where, "Unreferenced CSS class ." + name);
  }
  const markdown = [
    "## Static review",
    "",
    "The scan covers application and extension sources, the gallery UI and the locale catalogs. Counts for tests, tooling and documentation are informational. Generated builds, lockfiles, dependencies, reports, screenshots and caches are excluded.",
    "",
    "| Scope | Files | TODO or FIXME | Stub | Placeholder | Not implemented |",
    "|---|---:|---:|---:|---:|---:|",
    ...[...counts].map(([role, values]) => "| " + role + " | " + values.join(" | ") + " |"),
    "",
    "- " + checks.handlers + " event callback bodies inspected. " + checks.go.size +
    " distinct Island actions checked against the dispatch switch.",
    "- " + checks.links + " anchor and download destinations inspected, including " + checks.runtimeLinks +
    " runtime expressions. External availability was not probed.",
    "- " + keys.size + " distinct literal translation keys checked. " + catalogs.length +
    " locale catalogs compared against " + Object.keys(en).length + " English keys and their substitution slots.",
    "- " + css.size + " distinct CSS class names checked. " + indirect.length +
    " have indirect evidence in string tokens, including dynamic class names. A matching token does not prove a selector is reachable.",
    "",
    "### Review notes",
    "",
    ...notes.map((line) => "- " + esc(line)),
    ...checks.dynamic.map((where) => "- Runtime translation argument · " + where),
    "",
    "### Static failures",
    "",
    ...(failures.length ? failures.map((line) => "- " + esc(line)) : ["No unclassified findings."]),
  ].join("\n");
  return { markdown, failures };
}
