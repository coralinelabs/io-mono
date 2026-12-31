// Zero-dependency, content-addressed HTML & string i18n pipeline for Io's public website.
// Extracts translatable segments with numbered tag placeholders (`<1>...</1>`, `[[2]]`) so:
// 1. Translators never touch URLs, CSS classes, SVGs, or Mustache `{{vars}}`.
// 2. Applying a translation is XSS-proof by construction (only trusted English tags re-hydrate).
// 3. Reordering/moving English copy preserves existing translations automatically via SHA-256 hash.
import { EN_STRINGS } from "./strings.en.ts";

export interface TagSpec {
  readonly kind: "pair" | "opaque";
  readonly raw?: string;
  readonly open?: string;
  readonly close?: string;
}

export interface ExtractedSegment {
  readonly key: string;
  readonly source: string;
  readonly en: string;
  readonly hash: string;
  readonly attr?: boolean;
  readonly tags?: Record<string, TagSpec>;
}

export interface LocaleEntry {
  en: string;
  hash: string;
  text: string;
  stale?: boolean;
  prevEn?: string;
}

export interface LocaleCatalog {
  version: 1;
  locale: string;
  entries: Record<string, LocaleEntry>;
}

export interface PendingItem {
  key: string;
  source: string;
  en: string;
  hash: string;
  reason: "missing" | "stale";
  prevEn?: string;
  prevText?: string;
  notes?: string;
}

export interface PendingBundle {
  version: 1;
  locale: string;
  glossary: string[];
  instructions: string;
  items: PendingItem[];
}

const VOID_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

const SKIP_CONTENT_TAGS = new Set(["svg", "pre", "script", "style", "output", "noscript-skip"]);

// Tags kept inline inside a sentence/paragraph run. Interactive/block containers (`button`, `label`, `p`, `li`, etc.)
// are intentionally NOT in this set so each button/label extracts as its own crisp segment.
const INLINE_TAGS = new Set([
  "a",
  "abbr",
  "b",
  "bdi",
  "br",
  "cite",
  "code",
  "em",
  "i",
  "input",
  "kbd",
  "mark",
  "q",
  "s",
  "small",
  "span",
  "strong",
  "sub",
  "sup",
  "svg",
  "time",
  "u",
  "var",
  "wbr",
]);

const OPAQUE_INLINE_TAGS = new Set(["svg", "br", "input", "i", "bdi", "img", "wbr"]);

const TRANSLATABLE_ATTRS = new Set(["aria-label", "title", "placeholder", "alt"]);

// Exact literal strings that are non-translatable sample identifiers or ASCII subdomain hints.
const NON_TRANSLATABLE_EXACT = new Set([
  "you",
  "Y",
  "io-palette",
  "kiln-and-clay",
  "lisbon-trip",
  "taxes-2026",
  "Palette.html",
  "Firefox",
  "Chrome",
  "ZIP",
  "EN",
  "RU",
]);

const enc = new TextEncoder();

export async function hashText(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(text));
  return [...new Uint8Array(digest).slice(0, 6)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function decodeEntities(s: string): string {
  return s
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

function escapeHtmlText(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function escapeAttrValue(s: string): string {
  return escapeHtmlText(s).replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

interface TextNode {
  kind: "text";
  raw: string;
}
interface CommentNode {
  kind: "comment";
  raw: string;
}
interface MustacheTokenNode {
  kind: "mustache";
  raw: string;
}
interface AttrInfo {
  name: string;
  quote: '"' | "'" | "";
  value: string;
  start: number; // offset inside openTag
  end: number; // offset inside openTag
}
interface ElementNode {
  kind: "element";
  tag: string;
  openTag: string;
  closeTag: string;
  selfClosing: boolean;
  attrs: AttrInfo[];
  children: HtmlNode[];
}
type HtmlNode = TextNode | CommentNode | MustacheTokenNode | ElementNode;

function parseAttrs(openTag: string): AttrInfo[] {
  const attrs: AttrInfo[] = [];
  // Skip `<tagname`
  let i = openTag.indexOf(" ");
  const tab = openTag.indexOf("\t");
  const nl = openTag.indexOf("\n");
  for (const cand of [tab, nl]) {
    if (cand >= 0 && (i < 0 || cand < i)) i = cand;
  }
  if (i < 0) return attrs;
  const endLimit = openTag.endsWith("/>") ? openTag.length - 2 : openTag.length - 1;
  while (i < endLimit) {
    while (i < endLimit && /\s/.test(openTag[i])) i++;
    if (i >= endLimit) break;
    // Skip inline mustache blocks inside tags, e.g. download{{#next}}="..."{{/next}}
    if (openTag.startsWith("{{", i)) {
      const close = openTag.indexOf("}}", i + 2);
      if (close < 0) break;
      i = close + 2;
      continue;
    }
    const nameStart = i;
    while (i < endLimit && !/[\s=/>{]/.test(openTag[i])) i++;
    const name = openTag.slice(nameStart, i).toLowerCase();
    if (!name) {
      i++;
      continue;
    }
    while (i < endLimit && /\s/.test(openTag[i])) i++;
    if (openTag[i] !== "=") continue;
    i++;
    while (i < endLimit && /\s/.test(openTag[i])) i++;
    if (i >= endLimit) break;
    const q = openTag[i];
    if (q === '"' || q === "'") {
      const valStart = i + 1;
      const valEnd = openTag.indexOf(q, valStart);
      if (valEnd < 0 || valEnd > endLimit) break;
      attrs.push({ name, quote: q, value: openTag.slice(valStart, valEnd), start: valStart, end: valEnd });
      i = valEnd + 1;
    } else {
      const valStart = i;
      while (i < endLimit && !/[\s/>]/.test(openTag[i])) i++;
      attrs.push({ name, quote: "", value: openTag.slice(valStart, i), start: valStart, end: i });
    }
  }
  return attrs;
}

/** Lossless recursive HTML5 fragment parser supporting Mustache `{{...}}` tags and comments. */
function parseHtml(src: string): HtmlNode[] {
  const root: HtmlNode[] = [];
  const stack: { node: ElementNode; list: HtmlNode[] }[] = [];
  const cur = () => stack.length ? stack[stack.length - 1].list : root;
  let i = 0;

  const pushText = (s: string) => {
    if (!s) return;
    const list = cur();
    const prev = list.at(-1);
    if (prev && prev.kind === "text") prev.raw += s;
    else list.push({ kind: "text", raw: s });
  };

  while (i < src.length) {
    // Handle raw-content elements (<svg>, <script>, <style>) cleanly as opaque raw blocks
    if (src.startsWith("<!--", i)) {
      const end = src.indexOf("-->", i + 4);
      const stop = end < 0 ? src.length : end + 3;
      cur().push({ kind: "comment", raw: src.slice(i, stop) });
      i = stop;
      continue;
    }
    if (src.startsWith("{{", i)) {
      const end = src.indexOf("}}", i + 2);
      if (end >= 0) {
        const tok = src.slice(i, end + 2);
        // Keep partials `{{> name}}` as standalone mustache nodes so they never merge into adjacent text runs
        if (tok.startsWith("{{>")) {
          cur().push({ kind: "mustache", raw: tok });
        } else {
          pushText(tok);
        }
        i = end + 2;
        continue;
      }
    }
    if (src[i] === "<") {
      // Closing tag
      if (src[i + 1] === "/") {
        const end = src.indexOf(">", i + 2);
        if (end >= 0) {
          const closeTag = src.slice(i, end + 1);
          const tag = src.slice(i + 2, end).trim().toLowerCase();
          // Pop matching open element
          let idx = stack.length - 1;
          while (idx >= 0 && stack[idx].node.tag !== tag) idx--;
          if (idx >= 0) {
            stack[idx].node.closeTag = closeTag;
            stack.splice(idx);
          } else {
            pushText(closeTag);
          }
          i = end + 1;
          continue;
        }
      }
      // Opening tag (must start with ASCII letter)
      if (/[A-Za-z]/.test(src[i + 1] ?? "")) {
        let j = i + 1;
        let quote: string | null = null;
        while (j < src.length) {
          const c = src[j];
          if (quote) {
            if (c === quote) quote = null;
          } else if (c === '"' || c === "'") {
            quote = c;
          } else if (c === ">") {
            break;
          }
          j++;
        }
        if (j < src.length && src[j] === ">") {
          const openTag = src.slice(i, j + 1);
          const tagMatch = /^<([A-Za-z][A-Za-z0-9-]*)/.exec(openTag)!;
          const tag = tagMatch[1].toLowerCase();
          const selfClosing = openTag.endsWith("/>") || VOID_TAGS.has(tag);
          const elem: ElementNode = {
            kind: "element",
            tag,
            openTag,
            closeTag: "",
            selfClosing,
            attrs: parseAttrs(openTag),
            children: [],
          };
          cur().push(elem);
          i = j + 1;
          if (!selfClosing) {
            if (tag === "svg" || tag === "script" || tag === "style") {
              const closeRe = new RegExp(`</${tag}\\s*>`, "i");
              const rest = src.slice(i);
              const m = closeRe.exec(rest);
              if (m) {
                if (m.index > 0) elem.children.push({ kind: "text", raw: rest.slice(0, m.index) });
                elem.closeTag = m[0];
                i += m.index + m[0].length;
              } else {
                if (rest) elem.children.push({ kind: "text", raw: rest });
                i = src.length;
              }
            } else {
              stack.push({ node: elem, list: elem.children });
            }
          }
          continue;
        }
      }
    }
    pushText(src[i]);
    i++;
  }
  return root;
}

function serializeNode(n: HtmlNode): string {
  if (n.kind === "text" || n.kind === "comment" || n.kind === "mustache") return n.raw;
  return n.openTag + n.children.map(serializeNode).join("") + n.closeTag;
}

/** Whether a string contains actual human words worth translating (not just Mustache vars, punctuation, or filenames). */
function hasTranslatableWords(text: string): boolean {
  const stripped = text
    .replace(/\{\{[#/]?(?:next|stable)\}\}/g, "")
    .replace(/\{\{[^}]+\}\}/g, "")
    .replace(/\[\[\d+\]\]/g, "")
    .replace(/<\/?\d+>/g, "")
    .trim();
  if (!stripped) return false;
  if (NON_TRANSLATABLE_EXACT.has(stripped)) return false;
  // Skip bare paths, file extensions, URLs, or single-token technical identifiers (e.g. "about:debugging...")
  if (/^(?:https?:\/\/|chrome:\/\/|about:|\/[\w./-]+$)/.test(stripped)) return false;
  if (/^[a-z0-9._-]+\.(?:html|zip|json|sh|js|css|ts)$/i.test(stripped)) return false;
  return /[A-Za-z]{2,}/.test(stripped);
}

/** True if an element is an inline node allowed inside a text run (respecting button/a.btn boundaries). */
function isInlineNode(n: HtmlNode, parentTag?: string): boolean {
  if (n.kind === "text") return true;
  if (n.kind !== "element") return false;
  if (!INLINE_TAGS.has(n.tag)) return false;
  // Top-level action links inside layout containers (e.g., <div class="packages"><a class="btn">...</a></div>
  // or <section><a class="text-link">...</a></section> or <div class="access"><a class="download">...</a></div>)
  // are cleaner as standalone segments rather than concatenated into one multi-button run.
  if (n.tag === "a" && (parentTag === "div" || parentTag === "section" || parentTag === "nav" || parentTag === "article")) {
    return false;
  }
  // Any inline tag that itself contains block children cannot be part of an inline run.
  if (!n.selfClosing && n.children.some((c) => !isInlineNode(c, n.tag))) return false;
  return true;
}

function hasVisibleText(nodes: HtmlNode[]): boolean {
  for (const n of nodes) {
    if (n.kind === "text") {
      const s = n.raw.replace(/\{\{[#/]?(?:next|stable)\}\}/g, "").trim();
      if (s.length > 0) return true;
    } else if (n.kind === "element" && !OPAQUE_INLINE_TAGS.has(n.tag) && hasVisibleText(n.children)) {
      return true;
    }
  }
  return false;
}

/** Splits off any outer leading/trailing whitespace or outer block-level `{{#next}}`/`{{#stable}}` wrappers. */
function trimRun(nodes: HtmlNode[]): { lead: string; core: HtmlNode[]; trail: string } {
  const core = nodes.map((n) => n.kind === "text" ? { ...n } : n);
  let lead = "";
  let trail = "";
  while (core.length) {
    const first = core[0];
    if (first.kind !== "text") break;
    const m = /^(\s*(?:\{\{(?:#next|#stable|\/next|\/stable)\}\}\s*)*)/.exec(first.raw);
    if (!m || !m[1]) break;
    // Only strip outer conditional open/close if it isn't paired inside this exact run
    const wsOnly = /^\s*/.exec(first.raw)![0];
    lead += wsOnly;
    first.raw = first.raw.slice(wsOnly.length);
    if (!first.raw) core.shift();
    else break;
  }
  while (core.length) {
    const last = core[core.length - 1];
    if (last.kind !== "text") break;
    const wsOnly = /\s*$/.exec(last.raw)![0];
    trail = wsOnly + trail;
    last.raw = last.raw.slice(0, last.raw.length - wsOnly.length);
    if (!last.raw) core.pop();
    else break;
  }
  // If the run starts with an orphan closing `{{/next}}` or `{{/stable}}` (left over from a multi-block conditional),
  // peel it into `lead` so the translatable segment stays clean and balanced.
  if (core.length && core[0].kind === "text") {
    const m = /^(\{\{\/(?:next|stable)\}\}\s*)/.exec(core[0].raw);
    if (m) {
      lead += m[1];
      core[0].raw = core[0].raw.slice(m[1].length);
      if (!core[0].raw) core.shift();
    }
  }
  // Similarly peel an orphan opening `{{#next}}` or `{{#stable}}` at the very start ONLY if there's no matching close in the run.
  const fullText = core.map(serializeNode).join("");
  if (core.length && core[0].kind === "text") {
    const m = /^(\{\{#(next|stable)\}\}\s*)/.exec(core[0].raw);
    if (m && !fullText.includes(`{{/${m[2]}}}`)) {
      lead += m[1];
      core[0].raw = core[0].raw.slice(m[1].length);
      if (!core[0].raw) core.shift();
    }
  }
  if (core.length && core[core.length - 1].kind === "text") {
    const lastText = core[core.length - 1] as TextNode;
    const m = /(\s*\{\{#(next|stable)\}\})$/.exec(lastText.raw);
    if (m) {
      trail = m[1] + trail;
      lastText.raw = lastText.raw.slice(0, lastText.raw.length - m[1].length);
      if (!lastText.raw) core.pop();
    }
  }
  if (core.length && core[core.length - 1].kind === "text") {
    const lastText = core[core.length - 1] as TextNode;
    const m = /(\s*\{\{\/(next|stable)\}\})$/.exec(lastText.raw);
    if (m && !core.map(serializeNode).join("").includes(`{{#${m[2]}}}`)) {
      trail = m[1] + trail;
      lastText.raw = lastText.raw.slice(0, lastText.raw.length - m[1].length);
      if (!lastText.raw) core.pop();
    }
  }
  // Re-trim pure whitespace after peeling conditional boundaries
  while (core.length && core[0].kind === "text") {
    const ws = /^\s*/.exec(core[0].raw)![0];
    if (!ws) break;
    lead += ws;
    core[0].raw = core[0].raw.slice(ws.length);
    if (!core[0].raw) core.shift();
    else break;
  }
  while (core.length && core[core.length - 1].kind === "text") {
    const lastText = core[core.length - 1] as TextNode;
    const ws = /\s*$/.exec(lastText.raw)![0];
    if (!ws) break;
    trail = ws + trail;
    lastText.raw = lastText.raw.slice(0, lastText.raw.length - ws.length);
    if (!lastText.raw) core.pop();
    else break;
  }
  return { lead, core, trail };
}

/** Masks inline HTML tags into `<1>...</1>` and `[[2]]`, preserving exact original open/close/opaque markup. */
function maskInline(nodes: HtmlNode[], nextId: () => string, tags: Record<string, TagSpec>): string {
  let out = "";
  for (const n of nodes) {
    if (n.kind === "text") {
      out += decodeEntities(n.raw);
    } else if (n.kind === "comment" || n.kind === "mustache") {
      const id = nextId();
      tags[id] = { kind: "opaque", raw: n.raw };
      out += `[[${id}]]`;
    } else {
      if (n.selfClosing || OPAQUE_INLINE_TAGS.has(n.tag) || !hasVisibleText(n.children)) {
        const id = nextId();
        tags[id] = { kind: "opaque", raw: serializeNode(n) };
        out += `[[${id}]]`;
      } else {
        const id = nextId();
        tags[id] = { kind: "pair", open: n.openTag, close: n.closeTag };
        out += `<${id}>${maskInline(n.children, nextId, tags)}</${id}>`;
      }
    }
  }
  return out;
}

/** Re-hydrates a translated masked string back into trusted HTML, escaping all literal text safely. */
export function renderMasked(translated: string, tags?: Record<string, TagSpec>, attr = false): string {
  if (attr) return escapeAttrValue(translated);
  if (!tags || Object.keys(tags).length === 0) return escapeHtmlText(translated);
  const tokenRe = /\[\[(\d+)\]\]|<(\d+)>|<\/(\d+)>/g;
  let out = "";
  let last = 0;
  for (const m of translated.matchAll(tokenRe)) {
    const idx = m.index!;
    if (idx > last) out += escapeHtmlText(translated.slice(last, idx));
    if (m[1]) {
      const spec = tags[m[1]];
      if (!spec || spec.kind !== "opaque") throw new Error(`unknown opaque placeholder [[${m[1]}]]`);
      out += spec.raw!;
    } else if (m[2]) {
      const spec = tags[m[2]];
      if (!spec || spec.kind !== "pair") throw new Error(`unknown opening tag <${m[2]}>`);
      out += spec.open!;
    } else if (m[3]) {
      const spec = tags[m[3]];
      if (!spec || spec.kind !== "pair") throw new Error(`unknown closing tag </${m[3]}>`);
      out += spec.close!;
    }
    last = idx + m[0].length;
  }
  if (last < translated.length) out += escapeHtmlText(translated.slice(last));
  return out;
}

/** Validates that a translated string preserves all Mustache vars, channels, and numbered tag placeholders cleanly. */
export function validateTranslation(seg: Pick<ExtractedSegment, "key" | "en" | "tags">, translated: string): string | undefined {
  if (typeof translated !== "string" || !translated.trim()) return `${seg.key}: empty translation`;
  // deno-lint-ignore no-control-regex -- reject invisible control characters
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(translated)) return `${seg.key}: contains control characters`;
  // Reject raw HTML tags other than numbered `<N>` / `</N>`
  if (/<(?!\/?\d+>)[A-Za-z!]/.test(translated)) return `${seg.key}: contains disallowed raw HTML markup`;
  if (/javascript:/i.test(translated)) return `${seg.key}: contains disallowed javascript: URI`;

  // Check exact multiset of `{{...}}` Mustache tokens
  const mustaches = (s: string) => (s.match(/\{\{[^}]+\}\}/g) ?? []).sort();
  const enM = mustaches(seg.en);
  const trM = mustaches(translated);
  if (enM.length !== trM.length || enM.some((v, idx) => v !== trM[idx])) {
    return `${seg.key}: Mustache tokens mismatch (expected ${enM.join(", ") || "none"}, got ${trM.join(", ") || "none"})`;
  }

  // Check opaque `[[N]]` placeholders
  const opaques = (s: string) => (s.match(/\[\[\d+\]\]/g) ?? []).sort();
  const enO = opaques(seg.en);
  const trO = opaques(translated);
  if (enO.length !== trO.length || enO.some((v, idx) => v !== trO[idx])) {
    return `${seg.key}: placeholder mismatch (expected ${enO.join(", ") || "none"}, got ${trO.join(", ") || "none"})`;
  }

  // Check paired `<N>...</N>` balance & exact tag set
  const stack: string[] = [];
  const seenOpen: string[] = [];
  for (const m of translated.matchAll(/<(\/?)(\d+)>/g)) {
    const closing = m[1] === "/";
    const id = m[2];
    if (!closing) {
      stack.push(id);
      seenOpen.push(id);
    } else {
      const top = stack.pop();
      if (top !== id) return `${seg.key}: mismatched closing tag </${id}> (expected </${top ?? "none"}>)`;
    }
  }
  if (stack.length > 0) return `${seg.key}: unclosed tag <${stack[stack.length - 1]}>`;
  const enOpen = [...seg.en.matchAll(/<(\d+)>/g)].map((m) => m[1]).sort();
  const trOpen = [...seenOpen].sort();
  if (enOpen.length !== trOpen.length || enOpen.some((v, idx) => v !== trOpen[idx])) {
    return `${seg.key}: inline tag set mismatch (expected ${enOpen.join(",") || "none"}, got ${trOpen.join(",") || "none"})`;
  }

  // Verify re-hydration succeeds if tags are attached
  if (seg.tags) {
    try {
      renderMasked(translated, seg.tags, false);
    } catch (e) {
      return `${seg.key}: ${(e as Error).message}`;
    }
  }
  return undefined;
}

export interface TransformResult {
  html: string;
  segments: ExtractedSegment[];
}

/**
 * Extracts all translatable segments from an HTML page or partial AND optionally applies translations in one pass.
 * When `translate` is omitted, returns the exact English HTML alongside extracted segments.
 */
export async function processHtml(
  source: string,
  rawHtml: string,
  translate?: (seg: ExtractedSegment) => string | undefined,
): Promise<TransformResult> {
  const segments: ExtractedSegment[] = [];
  const counts = new Map<string, number>();
  const nextKey = (prefix: string) => {
    const n = counts.get(prefix) ?? 0;
    counts.set(prefix, n + 1);
    return `${source}:${prefix}.${n}`;
  };

  // Optional frontmatter comment (`<!--\ntitle: ...\ndescription: ...\n-->\n`)
  let headPrefix = "";
  let bodySrc = rawHtml;
  const headMatch = /^<!--\n([\s\S]*?)\n-->\n/.exec(rawHtml);
  if (headMatch) {
    const lines = headMatch[1].split("\n");
    const outLines: string[] = [];
    for (const line of lines) {
      const colon = line.indexOf(":");
      if (colon > 0) {
        const k = line.slice(0, colon).trim();
        const v = line.slice(colon + 1).trim();
        if ((k === "title" || k === "description") && v) {
          const seg: ExtractedSegment = {
            key: `${source}:meta.${k}`,
            source,
            en: v,
            hash: await hashText(v),
          };
          segments.push(seg);
          const tr = translate?.(seg);
          outLines.push(`${k}: ${tr ?? v}`);
          continue;
        }
      }
      outLines.push(line);
    }
    headPrefix = `<!--\n${outLines.join("\n")}\n-->\n`;
    bodySrc = rawHtml.slice(headMatch[0].length);
  }

  const ast = parseHtml(bodySrc);

  async function processElementAttrs(el: ElementNode): Promise<void> {
    if (!el.attrs.length) return;
    // Apply replacements from end to start so offsets remain exact
    const edits: { start: number; end: number; value: string }[] = [];
    for (const attr of el.attrs) {
      if (!TRANSLATABLE_ATTRS.has(attr.name)) continue;
      const decoded = decodeEntities(attr.value);
      if (!hasTranslatableWords(decoded)) continue;
      const key = nextKey(`attr.${el.tag}.${attr.name}`);
      const seg: ExtractedSegment = {
        key,
        source,
        en: decoded,
        hash: await hashText(decoded),
        attr: true,
      };
      segments.push(seg);
      const tr = translate?.(seg);
      if (tr !== undefined) {
        edits.push({ start: attr.start, end: attr.end, value: escapeAttrValue(tr) });
      }
    }
    for (let k = edits.length - 1; k >= 0; k--) {
      const e = edits[k];
      el.openTag = el.openTag.slice(0, e.start) + e.value + el.openTag.slice(e.end);
    }
  }

  async function walkInlineAttrs(nodes: HtmlNode[]): Promise<void> {
    for (const n of nodes) {
      if (n.kind !== "element") continue;
      if (n.tag !== "svg") await processElementAttrs(n);
      if (!SKIP_CONTENT_TAGS.has(n.tag)) await walkInlineAttrs(n.children);
    }
  }

  async function walkContainer(nodes: HtmlNode[], parentTag?: string, scopeHint?: string): Promise<string> {
    let out = "";
    let i = 0;
    while (i < nodes.length) {
      if (isInlineNode(nodes[i], parentTag)) {
        const run: HtmlNode[] = [];
        while (i < nodes.length && isInlineNode(nodes[i], parentTag)) {
          run.push(nodes[i]);
          i++;
        }
        await walkInlineAttrs(run);
        const { lead, core, trail } = trimRun(run);
        if (core.length > 0) {
          let tagCounter = 0;
          const tags: Record<string, TagSpec> = {};
          const masked = maskInline(core, () => String(++tagCounter), tags);
          if (hasTranslatableWords(masked)) {
            const label = scopeHint ?? parentTag ?? "text";
            const seg: ExtractedSegment = {
              key: nextKey(label),
              source,
              en: masked,
              hash: await hashText(masked),
              ...(Object.keys(tags).length ? { tags } : {}),
            };
            segments.push(seg);
            const tr = translate?.(seg);
            if (tr !== undefined) {
              out += lead + renderMasked(tr, tags, false) + trail;
            } else {
              out += run.map(serializeNode).join("");
            }
            continue;
          }
        }
        out += run.map(serializeNode).join("");
        continue;
      }

      const n = nodes[i++];
      if (n.kind !== "element") {
        out += serializeNode(n);
        continue;
      }
      if (n.tag !== "svg") await processElementAttrs(n);
      if (n.selfClosing || SKIP_CONTENT_TAGS.has(n.tag)) {
        out += serializeNode(n);
      } else {
        const idAttr = n.attrs.find((a) => a.name === "id")?.value;
        const nextScope = idAttr && /^[a-z0-9-]+$/i.test(idAttr) ? `${n.tag}#${idAttr}` : n.tag;
        const inner = await walkContainer(n.children, n.tag, nextScope);
        out += n.openTag + inner + n.closeTag;
      }
    }
    return out;
  }

  const renderedBody = await walkContainer(ast);
  return { html: headPrefix + renderedBody, segments };
}

/** Ordered list of all canonical English site HTML sources (pages + partials). */
export const SITE_HTML_SOURCES: readonly string[] = [
  "pages/index.html",
  "partials/access.html",
  "partials/workspace.html",
  "partials/showcase.html",
  "partials/story.html",
  "partials/guide.html",
  "partials/crossing.html",
  "partials/install.html",
  "partials/setup-link.html",
  "partials/sums.html",
  "pages/open-source.html",
  "pages/cyber.html",
  "pages/teams.html",
  "partials/economics.html",
  "docs/index.html",
  "showcase/index.html",
  "compare/index.html",
  "pages/download.html",
  "pages/extension.html",
  "pages/recover.html",
  "pages/app.html",
  "pages/privacy.html",
  "pages/terms.html",
  "pages/404.html",
];

/** Extracts the complete canonical English catalog from `strings.en.ts` + all site HTML pages & partials. */
export async function extractAllEnglish(siteIoDir: string): Promise<ExtractedSegment[]> {
  const all: ExtractedSegment[] = [];
  for (const [key, en] of Object.entries(EN_STRINGS)) {
    all.push({ key, source: "strings.en.ts", en, hash: await hashText(en) });
  }
  for (const rel of SITE_HTML_SOURCES) {
    const raw = await Deno.readTextFile(`${siteIoDir}/${rel}`);
    const { segments } = await processHtml(rel, raw);
    all.push(...segments);
  }
  return all;
}

export interface SyncResult {
  catalog: LocaleCatalog;
  pending: PendingItem[];
  stats: {
    total: number;
    reusedExact: number;
    reusedMoved: number;
    stale: number;
    missing: number;
    pruned: number;
  };
}

/**
 * Incrementally synchronizes an existing target-language catalog against the current English segments:
 * - Keeps unchanged `(key, hash)` translations with zero work.
 * - Auto-migrates moved keys whose exact English `hash` matches an orphaned previous translation.
 * - Marks changed English copy `stale` (keeping `prevEn` & previous translation for diff-based updates).
 * - Drops removed English keys cleanly.
 */
export function syncLocaleCatalog(
  locale: string,
  enSegments: readonly ExtractedSegment[],
  existing?: LocaleCatalog,
): SyncResult {
  const oldEntries = existing?.entries ?? {};
  const currentKeys = new Set(enSegments.map((s) => s.key));

  // Build hash -> entry map from orphaned/existing valid translations for automatic move carryover
  const byHash = new Map<string, LocaleEntry>();
  for (const [k, entry] of Object.entries(oldEntries)) {
    if (!entry.stale && entry.text && !currentKeys.has(k) && !byHash.has(entry.hash)) {
      byHash.set(entry.hash, entry);
    }
  }
  // Also allow hash reuse from any valid non-stale entry with identical English text
  for (const entry of Object.values(oldEntries)) {
    if (!entry.stale && entry.text && !byHash.has(entry.hash)) {
      byHash.set(entry.hash, entry);
    }
  }

  const entries: Record<string, LocaleEntry> = {};
  const pending: PendingItem[] = [];
  let reusedExact = 0, reusedMoved = 0, stale = 0, missing = 0;

  for (const seg of enSegments) {
    const prev = oldEntries[seg.key];
    if (prev && prev.hash === seg.hash && !prev.stale && prev.text && !validateTranslation(seg, prev.text)) {
      entries[seg.key] = { en: seg.en, hash: seg.hash, text: prev.text };
      reusedExact++;
      continue;
    }
    const moved = byHash.get(seg.hash);
    if (moved && !validateTranslation(seg, moved.text)) {
      entries[seg.key] = { en: seg.en, hash: seg.hash, text: moved.text };
      reusedMoved++;
      continue;
    }
    if (prev && prev.text) {
      entries[seg.key] = { en: seg.en, hash: seg.hash, text: prev.text, stale: true, prevEn: prev.prevEn ?? prev.en };
      stale++;
      pending.push({
        key: seg.key,
        source: seg.source,
        en: seg.en,
        hash: seg.hash,
        reason: "stale",
        prevEn: prev.prevEn ?? prev.en,
        prevText: prev.text,
      });
    } else {
      missing++;
      pending.push({
        key: seg.key,
        source: seg.source,
        en: seg.en,
        hash: seg.hash,
        reason: "missing",
      });
    }
  }

  let pruned = 0;
  for (const k of Object.keys(oldEntries)) {
    if (!currentKeys.has(k)) pruned++;
  }

  return {
    catalog: { version: 1, locale, entries },
    pending,
    stats: { total: enSegments.length, reusedExact, reusedMoved, stale, missing, pruned },
  };
}

/** Builds a clean translator delta file containing ONLY missing & stale segments plus glossary instructions. */
export function makePendingBundle(locale: string, items: PendingItem[]): PendingBundle {
  return {
    version: 1,
    locale,
    glossary: [
      "Keep product & brand names verbatim: Io, Io Next, Cora, Neon, coralinelabs, Ganymede, Io Palette, Palette.html.",
      "Keep technical names verbatim: GitHub, Firefox, Chrome, Edge, Brave, Linux, KVM, Debian, Apache 2.0, SHA-256, SHA256SUMS, ZIP, OpenStreetMap, ODbL 1.0, Poly Haven, swisstopo, IGN, LiDAR HD, Blender.",
      "Preserve EVERY Mustache variable (`{{client}}`, `{{domain}}`, `{{root}}`, `{{version}}`, `{{buildVersion}}`, `{{zipPrefix}}`, `{{browser}}`, `{{wait}}`, `{{color}}`, `{{#next}}...{{/next}}`, `{{#stable}}...{{/stable}}`) verbatim.",
      "Preserve EVERY numbered inline tag (`<1>...</1>`, `<2>...</2>`) and opaque placeholder (`[[1]]`, `[[2]]`) verbatim and balanced.",
      "Match Io's calm, direct, concise, human tone (no hype, no marketing fluff, no em dashes where natural punctuation fits).",
    ],
    instructions:
      "Return a JSON object mapping each `key` to its translated string (`{ \"key\": \"translated text\" }`), then run `deno task i18n:apply <locale> <file.json>`.",
    items,
  };
}
