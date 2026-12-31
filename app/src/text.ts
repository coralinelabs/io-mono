// Words on screen: escaping, markdown for what agents say and for documents, code coloured a little, and which lines
// of a file changed since you last looked. Everything shown goes through `esc` once, here.
//
// The markdown is read from text nobody here wrote: a model's, or another person's agent's. So `md` makes markup by
// escaping and by writing tags of its own, never by letting anything through, and this is all it can make:
//
//   blocks       <p> <h1> to <h4> <ul> <ol> <li> <blockquote> <pre><code> <hr>
//                <div class="tbl"><table><thead><tbody><tr><th><td>
//   in a line    <em> <strong> <del> <code> <br> <a>
//   attributes   dir="auto" (p, h1 to h4, li, blockquote, th, td), dir="ltr" (pre, and code in a line);
//                start="digits" (ol); align="left|center|right" (th, td); class="tbl" (div);
//                href, title (the same address), target="_blank", rel="noopener noreferrer" (a);
//                and <span class="chg"> around what stands on a line the caller marked.
//
// In formatted previews and completed messages only, fenced code also gets empty, aria-hidden counters
// and syntax spans from a fixed vocabulary. Their contents are still plain escaped text.
//
// A tag in the text is text: `<` is always &lt;, and no entity is decoded. An address becomes a link only when it
// begins http://, https:// or mailto: exactly as written (so no spelling of another scheme arrives at one), names a
// host and nobody before it, and holds nothing a browser drops or a person cannot see; any other address is shown as
// code beside its words. No image is ever loaded: one is its words and its address, under the same rule.
//
// It differs from CommonMark where what agents write reads better for it: a fence is one at any indentation, there
// is no code by indentation alone and no heading by underline (`---` is always a rule), a line that is not indented
// under a list item or marked with `>` ends the list or the quote, a list under a numbered item may be indented by
// two, and a marker in a file's name or a path (*.txt, src/**/x, __init__.py) is never emphasis. A text that stops
// anywhere (an answer still being written) is a whole document: a fence or a list that is open is shown as far as it
// goes, a link or emphasis that is not finished as it was typed.
//
// Bounds, so that no text makes this slow or deep: lists and quotes go DEEP into each other and are text below
// that; a table has at most WIDE columns (a wider one is text), and a row is not filled up with cells it does not
// have; at most OPEN emphasis markers wait for their end at once, and a run of more than three is text (so emphasis
// is at most twice OPEN deep); an address has at most LONG characters and 32 open parentheses. Every line is read a
// bounded number of times: the work grows with the text, and with nothing else.
const DEEP = 8, WIDE = 32, OPEN = 16, LONG = 2000;

const ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };
export const esc = (s: unknown): string => String(s).replace(/[&<>"]/g, (c) => ESC[c]);

// ---- in a line: emphasis, code, links ----

// Where an address may go. The host is everything up to the first / ? or #, with a port in digits if it has one,
// and no @ in it: what stands before an @ is not where the link goes, and reads as if it were. No whitespace, no
// control or formatting character (a browser drops some of them, and none can be seen), no backslash (a browser
// reads it as a slash).
const ADDRESS =
  /^(?:https?:\/\/(?:\[[0-9a-f:.]+\]|[^\s\/?#@:\\<>"\[\]\p{C}\p{Z}]+)(?::\d{1,5})?(?:[\/?#][^\s\\<>"\p{C}\p{Z}]*)?|mailto:[^\s\\<>"\p{C}\p{Z}]+)$/iu;
const goes = (url: string): boolean => url.length <= LONG && ADDRESS.test(url);
const link = (url: string, words: string, title: boolean): string =>
  `<a href="${esc(url)}"${title ? ` title="${esc(url)}"` : ""} target="_blank" rel="noopener noreferrer">${words}</a>`;
const code = (text: string): string => `<code dir="ltr">${esc(text)}</code>`;
/** Words and the address they came with, each only if there is one. */
const beside = (words: string, address: string): string => !address ? words : !words ? address : `${words} (${address})`;

const NEXT = /[\\\n`*_~[<]|!\[|https?:\/\//gi; // where plain text ends
const TICKS = /`+/g, BRACKET = /\\.|`+|[[\]]/gs, ANGLE = /<((?:https?:\/\/|mailto:)[^\s<>]*)>/iy;
// An address written bare ends before whitespace, a quote, a bracket of a tag, a backtick or a backslash, and before
// punctuation that is not ASCII (a sentence in Chinese ends with one, and has no space after it).
const BARE = /https?:\/\/(?:[!#-;=?-\x5b\x5d-_a-~]|[^\p{ASCII}\s\p{P}\p{S}\p{C}\p{Z}])+/iuy;
const PUNCT = /[\p{P}\p{S}]/u, EAST = /[\u{2e80}-\u{9fff}\u{ac00}-\u{d7af}\u{f900}-\u{faff}]/u, ASCII_PUNCT = /[!-\/:-@[-`{-~]/;

/** A run of emphasis markers: how many of them are still text, and the tags it became on either side of those. */
interface Run {
  mark: string;
  left: number;
  of: number; // how long it was typed
  opens: boolean;
  closes: boolean;
  slot: number; // its place among the pieces
  shut: string; // closing tags, before what is left of it
  begun: string; // opening tags, after
}

/** Where each length of backtick run stands last: a code span ends only at a run as long as the one it began with. */
function lastTicks(s: string): Map<number, number> {
  const last = new Map<number, number>();
  TICKS.lastIndex = 0;
  for (let m: RegExpExecArray | null; (m = TICKS.exec(s));) last.set(m[0].length, m.index);
  return last;
}
/** The run of `len` backticks that ends a code span whose text begins at `from`, or -1 (known without looking for it). */
function codeEnd(s: string, last: Map<number, number>, from: number, len: number): number {
  if ((last.get(len) ?? -1) < from) return -1;
  TICKS.lastIndex = from;
  for (let m: RegExpExecArray | null; (m = TICKS.exec(s));) if (m[0].length === len) return m.index;
  return -1;
}
/** For each `[` that is closed, where: found once for the whole text, stepping over escapes and code. */
function brackets(s: string, last: Map<number, number>): Map<number, number> {
  const closed = new Map<number, number>(), waiting: number[] = [];
  BRACKET.lastIndex = 0;
  for (let m: RegExpExecArray | null; (m = BRACKET.exec(s));) {
    const c = m[0][0];
    if (c === "`") {
      const end = codeEnd(s, last, BRACKET.lastIndex, m[0].length);
      if (end >= 0) BRACKET.lastIndex = end + m[0].length;
    } else if (c === "[") waiting.push(m.index);
    else if (c === "]" && waiting.length) closed.set(waiting.pop()!, m.index);
  }
  return closed;
}
/** What stands in a link's parentheses from `at`: its address, and where the link ends. Nothing if it is not finished. */
function target(s: string, at: number): { url: string; end: number } | undefined {
  const gap = (i: number) => {
    while (s[i] === " " || s[i] === "\t" || s[i] === "\n") i++;
    return i;
  };
  let i = gap(at), e = i, url: string;
  const limit = Math.min(s.length, i + LONG + 2);
  if (s[i] === "<") {
    for (e++; e < limit && s[e] !== ">" && s[e] !== "<" && s[e] !== "\n";) e++;
    if (s[e] !== ">") return undefined;
    url = s.slice(i + 1, e), i = e + 1;
  } else {
    let deep = 0;
    for (; e < limit; e++) {
      const c = s[e];
      if (c === "\\") e++;
      else if (c === "(") {
        if (++deep > 32) return undefined;
      } else if (c === ")") {
        if (!deep) break;
        deep--;
      } else if (c <= " ") break;
    }
    if (deep) return undefined;
    url = s.slice(i, e).replace(/\\([!-\/:-@[-`{-~])/g, "$1"), i = e;
  }
  i = gap(i);
  // (a title in quotes after the address is stepped over: the title a link gets here is its address)
  const q = s[i], close = q === "(" ? ")" : q;
  if (q === '"' || q === "'" || q === "(") {
    const stop = Math.min(s.length, i + LONG);
    for (e = i + 1; e < stop && s[e] !== close;) e += s[e] === "\\" ? 2 : 1;
    if (s[e] !== close) return undefined;
    i = gap(e + 1);
  }
  return s[i] === ")" ? { url, end: i + 1 } : undefined;
}

/**
 * The text of a paragraph, a heading, a list item or a cell. Read once from left to right into pieces; a run of
 * emphasis markers is a piece that is decided when its other end comes, and is as typed if none does. `plain` is for
 * the words of a link: nothing in them becomes a link.
 */
export function inline(s: string, plain = false): string {
  const out: string[] = [], runs: Run[] = [], open: Run[] = [];
  let ticks: Map<number, number> | undefined, pairs: Map<number, number> | undefined, i = 0;
  // In the parentheses of a link that did not become one: a link half written, whose address stays as typed.
  const half = (at: number) => s[at - 1] === "(" && s[at - 2] === "]";
  while (i < s.length) {
    NEXT.lastIndex = i;
    const m = NEXT.exec(s), at = m ? m.index : s.length;
    if (at > i) out.push(esc(s.slice(i, at)));
    if (!m) break;
    i = at;
    const c = s[i];
    if (c === "\\") {
      // a backslash makes the punctuation after it plain, and a line's end a break
      const d = s[i + 1] ?? "", taken = d === "\n" || ASCII_PUNCT.test(d);
      out.push(d === "\n" ? "<br>\n" : taken ? esc(d) : "\\");
      i += taken ? 2 : 1;
    } else if (c === "\n") {
      out.push(s[i - 1] === " " && s[i - 2] === " " ? "<br>\n" : "\n");
      i++;
    } else if (c === "`") {
      // code: as written, nothing in it read; it ends at the next run of as many backticks
      let e = i + 1;
      while (s[e] === "`") e++;
      const len = e - i, end = codeEnd(s, ticks ??= lastTicks(s), e, len);
      if (end < 0) out.push(s.slice(i, e));
      else {
        const text = s.slice(e, end).replace(/\n/g, " ");
        out.push(code(text.length > 1 && text[0] === " " && text.endsWith(" ") && text.trim() ? text.slice(1, -1) : text));
      }
      i = end < 0 ? e : end + len;
    } else if (c === "*" || c === "_" || c === "~") {
      let e = i + 1;
      while (s[e] === c) e++;
      const len = e - i, before = s[i - 1] ?? " ", after = s[e] ?? " ";
      // Markers open emphasis where words begin after them and close it where words end before them: stars with
      // spaces on both sides do neither, nor does an underscore inside a word. (Beside a Chinese, Japanese or Korean
      // character a star counts as beside punctuation: those sentences have no spaces to go by.)
      const sb = /\s/.test(before), sa = /\s/.test(after);
      const pb = PUNCT.test(before) || (c !== "_" && EAST.test(before)), pa = PUNCT.test(after) || (c !== "_" && EAST.test(after));
      const l = !sa && (!pa || sb || pb), r = !sb && (!pb || sa || pa);
      const opens = c === "_" ? l && (!r || pb) : l, closes = c === "_" ? r && (!l || pa) : r;
      // In a file's name or a path a marker is the character itself, and is never lost to emphasis: a star before a
      // file's ending (*.txt) or between two slashes (src/**/x), underscores before an ending or a slash (__init__.py).
      const word = /[A-Za-z0-9]/.test(s[e + 1] ?? "");
      const named = c === "*" ? (len === 1 && after === "." && word) || (before === "/" && after === "/") : c === "_" && (after === "." || after === "/") && word;
      i = e;
      if (named || (c === "~" ? len !== 2 : len > 3) || !(opens || closes)) {
        out.push(s.slice(e - len, e));
        continue;
      }
      const run: Run = { mark: c, left: len, of: len, opens, closes, slot: out.length, shut: "", begun: "" };
      out.push("");
      runs.push(run);
      // It closes what the nearest run of the same marker opened; what was opened in between is given up. (When one
      // of the two could both open and close, they do not pair if their lengths add up to a multiple of three,
      // unless each length is one itself: markdown's rule, which makes `**a*b**` strong with a star in it.)
      for (let k = open.length - 1; closes && k >= 0 && run.left; k--) {
        const o = open[k];
        if (o.mark !== c || ((o.closes || opens) && (o.of + len) % 3 === 0 && (o.of % 3 !== 0 || len % 3 !== 0))) continue;
        const two = c === "~" || (o.left > 1 && run.left > 1), tag = c === "~" ? "del" : two ? "strong" : "em";
        o.begun = `<${tag}>${o.begun}`, run.shut += `</${tag}>`;
        o.left -= two ? 2 : 1, run.left -= two ? 2 : 1;
        open.length = o.left ? k + 1 : k;
        if (o.left) k++; // the same run again: it has markers left
      }
      if (opens && run.left) {
        if (open.length === OPEN) open.shift();
        open.push(run);
      }
    } else if (c === "[" || c === "!") {
      // [words](address), or ![words](address) for a picture, which is never loaded
      const picture = c === "!", from = picture ? i + 1 : i;
      const close = plain && !picture ? undefined : (pairs ??= brackets(s, ticks ??= lastTicks(s))).get(from);
      const to = close !== undefined && s[close + 1] === "(" ? target(s, close + 2) : undefined;
      if (!to) {
        out.push(picture ? "![" : "[");
        i = from + 1;
        continue;
      }
      const words = s.slice(from + 1, close), ok = !plain && goes(to.url);
      if (picture) out.push(beside(esc(words), ok ? link(to.url, esc(to.url), false) : to.url && code(to.url)));
      else if (ok) out.push(link(to.url, inline(words, true) || esc(to.url), words.trim() !== to.url));
      else out.push(words.trim() === to.url ? code(to.url) : beside(inline(words, true), to.url && code(to.url)));
      i = to.end;
    } else if (c === "<") {
      // <address>; any other < is the character
      ANGLE.lastIndex = i;
      const a = plain || half(i) ? null : ANGLE.exec(s), ok = !!a && goes(a[1]);
      out.push(ok ? link(a![1], esc(a![1]), false) : "&lt;");
      i += ok ? a![0].length : 1;
    } else {
      // An address written bare: at the start of a word. What ends the sentence after it is not part of it.
      BARE.lastIndex = i;
      const b = plain || /[A-Za-z0-9]/.test(s[i - 1] ?? "") || half(i) || (s[i - 1] === "<" && half(i - 1)) ? null : BARE.exec(s);
      if (!b) {
        out.push(esc(m[0]));
        i += m[0].length;
        continue;
      }
      let e = b[0].length, more = 0; // how many more ")" than "(" it holds
      for (let k = 0; k < e; k++) more += b[0][k] === ")" ? 1 : b[0][k] === "(" ? -1 : 0;
      for (;; e--) {
        const last = b[0][e - 1];
        if (last === ")" && more > 0) more--;
        else if (!".,:;!?*_~'".includes(last)) break;
      }
      const url = b[0].slice(0, e);
      out.push(goes(url) ? link(url, esc(url), false) : esc(url));
      i += e;
    }
  }
  for (const r of runs) out[r.slot] = r.shut + r.mark.repeat(r.left) + r.begun;
  return out.join("");
}

// ---- blocks: paragraphs, headings, code, lists, quotes, tables ----

const FENCE = /^(`{3,}|~{3,})(.*)$/, HEADING = /^#{1,6}(?=[ \t]|$)/, NUMBER = /^(\d{1,9})[.)](?=[ \t]|$)/;

/** How many spaces and tabs a line begins with. */
function lead(s: string): number {
  let i = 0;
  while (s[i] === " " || s[i] === "\t") i++;
  return i;
}
/** How far those `n` characters indent it: a tab reaches to the next multiple of four. */
function cols(s: string, n: number): number {
  let c = 0;
  for (let i = 0; i < n; i++) c += s[i] === "\t" ? 4 - c % 4 : 1;
  return c;
}
/** The line without its first `n` columns of indentation (it keeps what it has beyond them; with less, it loses that). */
function dedent(s: string, n: number): string {
  let i = 0, c = 0;
  for (; c < n && (s[i] === " " || s[i] === "\t"); i++) c += s[i] === "\t" ? 4 - c % 4 : 1;
  return c > n ? " ".repeat(c - n) + s.slice(i) : s.slice(i);
}
/** The fence a line (its indentation off) opens, or "". After backticks no other backtick: that is code in a sentence. */
function fence(b: string): string {
  const m = b[0] === "`" || b[0] === "~" ? FENCE.exec(b) : null;
  return m && !(m[1][0] === "`" && m[2].includes("`")) ? m[1] : "";
}
/** Whether a line closes the fence `f`: the same marker, at least as many, and nothing else. */
function shuts(line: string, f: string): boolean {
  const t = line.trim();
  return t.length >= f.length && (f[0] === "`" ? /^`+$/ : /^~+$/).test(t);
}
/** A rule: three or more of - * or _ and nothing else but spaces. */
const isRule = (b: string): boolean => /^(?:-{3,}|\*{3,}|_{3,})$/.test(b.replace(/[ \t]+/g, ""));
/** A list item's marker at the start of a line (its indentation off): its width, and its number (a bullet's is -1). */
function marker(b: string): [number, number] | undefined {
  const c = b[0];
  if (c === "-" || c === "*" || c === "+") return (b.length === 1 || b[1] === " " || b[1] === "\t") && !isRule(b) ? [1, -1] : undefined;
  const m = c >= "0" && c <= "9" ? NUMBER.exec(b) : null;
  return m ? [m[0].length, +m[1]] : undefined;
}
/** Whether a line (its indentation off) begins something that ends the paragraph above it. A numbered item does only as 1. */
function opens(b: string, depth: number): boolean {
  const c = b[0];
  if (c === "#") return HEADING.test(b);
  if (c === ">") return depth < DEEP;
  if (fence(b) || ((c === "-" || c === "*" || c === "_") && isRule(b))) return true;
  const m = depth < DEEP ? marker(b) : undefined;
  return !!m && (m[1] < 0 || m[1] === 1) && !!b.slice(m[0]).trim();
}
/** A table row's cells: split at each | that has no backslash before it, a | at either end being the row's edge. */
function cells(row: string): string[] {
  const parts = row.trim().split("|"), out: string[] = [];
  let cell = "";
  parts.forEach((p, k) => {
    let slashes = 0;
    while (p[p.length - 1 - slashes] === "\\") slashes++;
    if (slashes % 2 && k < parts.length - 1) cell += p.slice(0, -1) + "|";
    else out.push((cell + p).trim()), cell = "";
  });
  if (out.length > 1 && !out[0]) out.shift();
  if (out.length > 1 && !out[out.length - 1]) out.pop();
  return out;
}
/** If a table begins at line `i` (a row with a |, under it a row of dashes with as many cells): how each column is aligned. */
function tableAt(L: string[], i: number): string[] | undefined {
  const d = L[i + 1];
  if (d === undefined || !L[i].includes("|") || !d.includes("|") || !/^[ \t|:-]+$/.test(d)) return undefined;
  const dashes = cells(d);
  if (dashes.length > WIDE || dashes.length !== cells(L[i]).length || !dashes.every((c) => /^:?-+:?$/.test(c))) return undefined;
  return dashes.map((c) => c[0] === ":" ? (c.endsWith(":") ? "center" : "left") : c.endsWith(":") ? "right" : "");
}

/**
 * The blocks of some lines: `N` holds each line's number in the whole text, `depth` says how many lists and quotes
 * these lines are inside. With `bare`, a paragraph that comes first is given without its <p>: it is the text of the
 * list item or quote itself, which so takes its direction from it (and its bullet or bar the side that goes with it).
 */
function blocks(L: string[], N: number[], depth: number, bare: boolean, marked?: Set<number>, removed?: Map<number, number>, numbered = false): string {
  const mark = (html: string, from: number, to: number): string => {
    for (let n = from; marked && n < to; n++) if (marked.has(N[n])) return `<span class="chg">${html}</span>`;
    return html;
  };
  let out = "", i = 0;
  let cursor = 1;
  while (i < L.length) {
    // Deletions inside multi-line blocks belong beside them. Never split a fence or table.
    if (removed) while (cursor <= N[i]) out += deletion(removed.get(cursor++));
    const line = L[i], k = lead(line), b = k ? line.slice(k) : line, c = b[0], start = i;
    if (!b.trim()) {
      i++;
      continue;
    }
    // code between fences, as written: to the closing fence, or to the end of what there is
    const f = fence(b);
    if (f) {
      const off = cols(line, k), text: string[] = [];
      for (i++; i < L.length && !shuts(L[i], f); i++) text.push(dedent(L[i], off));
      i = Math.min(i + 1, L.length);
      const lang = numbered ? LANG.get(b.slice(f.length).trim().split(/\s+/, 1)[0].toLowerCase()) : undefined;
      const source = numbered
        ? text.map((row) => '<span class="code-gutter" aria-hidden="true"></span>' + hl(row, lang)).join("\n")
        : esc(text.join("\n"));
      out += `<pre dir="ltr"><code>${mark(source, start, i)}</code></pre>`;
      continue;
    }
    const h = c === "#" ? HEADING.exec(b) : null;
    if (h) {
      // (a heading may be closed with hashes of its own; five and six hashes are the smallest heading)
      let t = b.slice(h[0].length).trim(), e = t.length;
      while (e && t[e - 1] === "#") e--;
      if (e < t.length && (!e || t[e - 1] === " " || t[e - 1] === "\t")) t = t.slice(0, e).trimEnd();
      const n = Math.min(h[0].length, 4);
      out += `<h${n} dir="auto">${mark(inline(t), start, ++i)}</h${n}>`;
      continue;
    }
    if ((c === "-" || c === "*" || c === "_") && isRule(b)) {
      out += "<hr>";
      i++;
      continue;
    }
    if (c === ">" && depth < DEEP) {
      const q: string[] = [], qn: number[] = [];
      for (; i < L.length; i++) {
        const x = L[i], xk = lead(x);
        if (x[xk] !== ">") break;
        q.push(x.slice(xk + (x[xk + 1] === " " || x[xk + 1] === "\t" ? 2 : 1))), qn.push(N[i]);
      }
      out += `<blockquote dir="auto">${blocks(q, qn, depth + 1, true, marked, undefined, numbered)}</blockquote>`;
      continue;
    }
    let item = depth < DEEP ? marker(b) : undefined;
    if (item) {
      // A list: each item is its marker's line and the lines indented under its text (to column `w`), read as
      // blocks of their own. The next item of the same kind, after empty lines or none, goes on with the list.
      const first = item[1];
      let items = "";
      while (item) {
        const l = L[i], lk = lead(l), at = cols(l, lk), rest = l.slice(lk + item[0]), pad = lead(rest), none = pad === rest.length;
        let w = at + item[0] + (none || pad > 4 ? 1 : pad), end = i + 1;
        const sub = [none ? "" : rest.slice(pad > 4 ? 1 : pad)], sn = [N[i]];
        for (let j = i + 1; j < L.length; j++) {
          const x = L[j], xk = lead(x), text = xk < x.length;
          if (text) {
            const xc = cols(x, xk);
            if (xc < w) {
              // (a list indented by two under "1. " is that item's too, though its text begins at three)
              if (xc < at + 2 || !marker(x.slice(xk))) break;
              w = xc;
            }
            end = j + 1;
          }
          sub.push(text ? dedent(x, w) : ""), sn.push(N[j]);
        }
        sub.length = sn.length = end - i;
        items += `<li dir="auto">${blocks(sub, sn, depth + 1, true, marked, undefined, numbered)}</li>`;
        let next = end;
        while (next < L.length && !L[next].trim()) next++;
        const m = next < L.length ? marker(L[next].slice(lead(L[next]))) : undefined;
        item = m && (m[1] < 0) === (first < 0) ? m : undefined;
        i = item ? next : end;
      }
      out += first < 0 ? `<ul>${items}</ul>` : `<ol${first === 1 ? "" : ` start="${first}"`}>${items}</ol>`;
      continue;
    }
    const align = tableAt(L, i);
    if (align) {
      // (a row has the cells it has, up to the head's number: it is not filled up, so no text gets more than it wrote)
      const row = (tag: string, at: number) =>
        `<tr>${cells(L[at]).slice(0, align.length).map((t, n) => `<${tag} dir="auto"${align[n] && ` align="${align[n]}"`}>${mark(inline(t), at, at + 1)}</${tag}>`).join("")}</tr>`;
      let body = "";
      for (i += 2; i < L.length && L[i].includes("|") && !opens(L[i].slice(lead(L[i])), depth); i++) body += row("td", i);
      out += `<div class="tbl"><table><thead>${row("th", start)}</thead><tbody>${body}</tbody></table></div>`;
      continue;
    }
    // a paragraph: its lines stay lines in the markup (a browser sets them as one), and two spaces at a line's end break it
    const para = [b];
    for (i++; i < L.length; i++) {
      const x = L[i], xb = x.slice(lead(x));
      if (!xb.trim() || opens(xb, depth) || tableAt(L, i)) break;
      para.push(xb);
    }
    const text = mark(inline(para.join("\n").trimEnd()), start, i);
    out += bare && !out ? text : `<p dir="auto">${text}</p>`;
  }
  if (removed) for (const [at, n] of removed) if (at >= cursor) out += deletion(n);
  return out;
}

/**
 * Markdown as agents write it and documents hold it, as markup (the top of this file says which, and what bounds
 * it). `marked` holds 1-based line numbers: what stands on one of them gets a mark.
 */
export function md(text: string, marked?: Set<number>, removed?: Map<number, number>, numbered = false): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  return blocks(lines, lines.map((_, i) => i + 1), 0, false, marked?.size ? marked : undefined, removed, numbered && text.length < 200_000 && lines.length <= MAX_LINES);
}

// Match only a fixed vocabulary. No part of a filename or a fence's information string is markup.
const RULES: Record<string, [RegExp, string[]]> = {
  html: [/(<!--.*?(?:-->|$))|(<\/?[\w-]+|\/?>)|(\s[\w:-]+)(?==)|("[^"]*(?:"|$)|'[^']*(?:'|$))/g, ["cm", "tg", "at", "sv"]],
  css: [/(\/\*.*?(?:\*\/|$))|("[^"]*(?:"|$)|'[^']*(?:'|$))|(@[\w-]+)|(\b[\w-]+)(?=\s*:)|(#[0-9a-fA-F]{3,8}\b)/g, ["cm", "sv", "kw", "at", "sv"]],
  ts: [
    /(\/\/.*|\/\*.*?(?:\*\/|$))|("(?:\\.|[^"\\])*(?:"|$)|'(?:\\.|[^'\\])*(?:'|$)|\x60(?:\\.|[^\x60\\])*(?:\x60|$))|\b(import|from|export|async|function|await|const|let|var|return|if|else|for|while|type|interface|new|class|catch|throw|try|switch|case|default|true|false|null|undefined|typeof|in|of|as|extends|implements|break|continue|this|readonly|public|private|static|void)\b|\b(\d[\d_.]*)\b|\b([a-zA-Z_$][\w$]*)(?=\()/g,
    ["cm", "sv", "kw", "at", "tg"],
  ],
  py: [
    /(#.*)|("(?:\\.|[^"\\])*(?:"|$)|'(?:\\.|[^'\\])*(?:'|$))|\b(import|from|def|class|for|in|if|elif|else|return|print|as|and|or|not|with|try|except|async|await|True|False|None|raise|yield|while)\b|\b(\d[\d_.]*)\b|\b([a-zA-Z_]\w*)(?=\()/g,
    ["cm", "sv", "kw", "at", "tg"],
  ],
  sh: [/(#.*)|("(?:\\.|[^"\\])*(?:"|$)|'[^']*(?:'|$))|\b(if|then|else|fi|for|do|done|case|esac|export|set|exec|cd|echo)\b|(\$[\w@#?]+)/g, ["cm", "sv", "kw", "at"]],
  json: [/("(?:\\.|[^"\\])*(?:"|$))|\b(true|false|null)\b|(-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b)/g, ["sv", "kw", "tg"]],
  sql: [/(--.*)|('(?:''|[^'])*(?:'|$))|\b(select|from|where|join|inner|left|right|group|by|order|desc|asc|having|as|on|and|or|null|not|is|in|like|limit|offset|union|create|table|into|insert|values|update|set|delete)\b|\b(\d+(?:\.\d+)?)\b/gi, ["cm", "sv", "kw", "at"]],
};
const LANG = new Map(Object.entries({
  html: "html", htm: "html", xml: "html", svg: "html", css: "css", scss: "css",
  ts: "ts", tsx: "ts", js: "ts", jsx: "ts", mjs: "ts", cjs: "ts", javascript: "ts", typescript: "ts",
  py: "py", python: "py", sh: "sh", shell: "sh", bash: "sh", zsh: "sh", json: "json", sql: "sql",
}));
export const extOf = (path: string) => (path.split("/").pop()!.match(/\.([^.]+)$/)?.[1] ?? "").toLowerCase();

// What the viewer draws of a file, at most: the sandbox chooses its files, and one of them must not be able to keep
// the page busy (a line is coloured only while it is short: the patterns above look ahead to the end of the line).
const MAX_LINES = 5000, MAX_LINE = 2000;

export function hl(line: string, lang?: string): string {
  const rule = lang && line.length <= MAX_LINE && Object.hasOwn(RULES, lang) ? RULES[lang] : undefined;
  if (!rule) return esc(line);
  const [re, classes] = rule;
  re.lastIndex = 0;
  let out = "", at = 0, tokens = 0, m: RegExpExecArray | null;
  // A dense, machine-generated line should not create thousands of DOM nodes.
  while (tokens++ < 128 && (m = re.exec(line))) {
    if (!m[0]) {
      re.lastIndex++;
      continue;
    }
    const g = m.slice(1).findIndex((x) => x !== undefined);
    const end = m.index + m[0].length;
    const cls = lang === "json" && g === 0 && /^\s*:/.test(line.slice(end)) ? "at" : classes[g];
    out += esc(line.slice(at, m.index)) + `<span class="${cls}">${esc(m[0])}</span>`;
    at = end;
  }
  return out + esc(line.slice(at));
}

function deletion(n = 0): string {
  const label = n === 1 ? translate("1 line removed here") : translate("{n} lines removed here", { n });
  return n ? `<div class="cl del"><i></i><span>${label}</span></div>` : "";
}

interface CSVRow { cells: string[]; start: number; end: number }

/** Keep quoted newlines, whitespace and leading zeros. Malformed or oversized tables use source view. */
export function csvRows(text: string): CSVRow[] | undefined {
  if (text.length >= 200_000) return;
  const rows: CSVRow[] = [];
  let cells: string[] = [], value = "", quoted = false, closed = false, count = 0, line = 1, start = 1;
  for (let i = text.startsWith("\uFEFF") ? 1 : 0; i <= text.length; i++) {
    const c = text[i], newline = c === "\r" || c === "\n", crlf = c === "\r" && text[i + 1] === "\n";
    if (quoted) {
      if (c === undefined) return;
      if (c === '"') {
        if (text[i + 1] === '"') { value += '"'; i++; }
        else { quoted = false; closed = true; }
      } else {
        if (newline) line++;
        value += crlf ? "\r\n" : c;
        if (crlf) i++;
      }
    } else if (c === "," || newline || c === undefined) {
      if (c === undefined && !value && !closed && !cells.length) break;
      if (++count > 25_000 || cells.length >= 256) return;
      cells.push(value);
      value = "";
      closed = false;
      if (c !== ",") {
        if (rows.length >= MAX_LINES) return;
        rows.push({ cells, start, end: line });
        cells = [];
        start = ++line;
        if (crlf) i++;
      }
    } else if (closed) return;
    else if (c === '"') {
      if (value) return;
      quoted = true;
    } else value += c;
  }
  return rows.length ? rows : undefined;
}

/** A file for the viewer: documents as documents, tables as tables, everything else as numbered, coloured lines. */
export function fileHTML(path: string, text: string, marked: Set<number>, removed = new Map<number, number>(), numbered = false): string {
  const ext = extOf(path);
  if ((ext === "md" || ext === "markdown") && text.length < 200_000) return `<div class="doc">${md(text, marked, removed, numbered)}</div>`;
  const rows = ext === "csv" && csvRows(text);
  if (rows) {
    const span = Math.max(...rows.map((row) => row.cells.length));
    const marker = (n: number) => `<tr class="deleted"><td colspan="${span}">${deletion(n)}</td></tr>`;
    const rendered = rows.map(({ cells, start, end }, i) => {
      let gone = 0, changed = false;
      for (let n = start; n <= end; n++) {
        gone += removed.get(n) ?? 0;
        changed ||= marked.has(n);
      }
      const values = cells.map((value) => i ? `<td>${esc(value)}</td>` : `<th scope="col">${esc(value)}</th>`).join("");
      return `${gone ? marker(gone) : ""}<tr${changed ? ' class="chg"' : ""}>${values}</tr>`;
    });
    for (const [at, n] of removed) if (at > rows.at(-1)!.end) rendered.push(marker(n));
    return `<div class="doc csv" tabindex="0"><table><caption>${esc(path.split("/").pop())}</caption><thead>${rendered[0]}</thead><tbody>${rendered.slice(1).join("")}</tbody></table></div>`;
  }
  const lines = text.replace(/\n$/, "").split("\n"), lang = LANG.get(ext), more = lines.length - MAX_LINES;
  const shownTo = Math.min(lines.length, MAX_LINES), atEnd = [...removed].filter(([at]) => at > shownTo).reduce((t, [, n]) => t + n, 0);
  return `<div class="code">${
    lines.slice(0, MAX_LINES).map((l, i) => {
      const cut = l.length > 4 * MAX_LINE ? `${l.slice(0, 4 * MAX_LINE)} … (${translate("{n} more characters", {n:l.length - 4 * MAX_LINE})})` : l;
      return `${deletion(removed.get(i + 1))}<div class="cl${marked.has(i + 1) ? " add" : ""}"><i>${i + 1}</i><span>${hl(cut, lang)}</span></div>`;
    }).join("")
  }${more > 0 ? "" : deletion(atEnd)}${more > 0 ? `<div class="cl"><i></i><span>… ${translate("{n} more lines are not shown here",{n:more})}${atEnd || [...marked].some((line) => line > shownTo) ? ` · ${translate("Changes also exist outside this preview.")}` : ""}</span></div>` : ""}</div>`;
}

/**
 * The lines of `after` (1-based) that are new or changed compared with `before`: trimmed ends, then a common
 * subsequence. Either may be a text, or its lines already (the viewer keeps a mark of each line, not the text).
 */
export function changedLines(before: string | string[], after: string | string[]): Set<number> {
  return lineChanges(before, after).added;
}

/**
 * What changed from `before` to `after`, line by line: the lines of `after` (1-based) that are new or changed, and
 * where lines of `before` were taken out (by the line of `after` they stood before, `after`'s length + 1 for the end;
 * how many, beyond the lines that took their place). What was taken out is counted, not given: the viewer keeps a
 * mark of each line, not its text. On a reload, allRemoved also receives the original
 * counts including replacements so the still-open old lines can be displayed in place.
 */
export function lineChanges(before: string | string[], after: string | string[], allRemoved?: Map<number, number>): { added: Set<number>; removed: Map<number, number> } {
  const lines = (t: string | string[]) => typeof t === "string" ? t.split("\n") : t;
  const a = lines(before), b = lines(after), added = new Set<number>(), removed = new Map<number, number>();
  const gone = (at: number, n = 1) => {
    const count = (removed.get(at) ?? 0) + n;
    removed.set(at, count);
    allRemoved?.set(at, count);
  };
  let s = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s++;
  let ea = a.length, eb = b.length;
  while (ea > s && eb > s && a[ea - 1] === b[eb - 1]) ea--, eb--;
  const A = a.slice(s, ea), B = b.slice(s, eb), n = A.length, m = B.length;
  if (!m) return (n && gone(s + 1, n), { added, removed });
  if (!n || n * m > 1_500_000) {
    for (let j = 0; j < m; j++) added.add(s + j + 1);
    if (n) gone(s + 1, n);
    return { added, removed };
  }
  const w = m + 1, L = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) L[i * w + j] = A[i] === B[j] ? L[(i + 1) * w + j + 1] + 1 : Math.max(L[(i + 1) * w + j], L[i * w + j + 1]);
  }
  let i = 0, j = 0;
  while (j < m) {
    if (i < n && A[i] === B[j]) i++, j++;
    else if (i < n && L[(i + 1) * w + j] >= L[i * w + j + 1]) (gone(s + j + 1), i++);
    else added.add(s + ++j);
  }
  if (i < n) gone(s + m + 1, n - i);
  // (a line that was changed is one out and one in, at the same place: it is said as changed, and only what went
  // beyond the lines that took its place is said as removed)
  for (const [at, out] of removed) {
    let took = 0;
    while (added.has(at + took)) took++;
    if (out > took) removed.set(at, out - took);
    else removed.delete(at);
  }
  return { added, removed };
}

// (a clock of twelve hours writes its hour as it is said, "9:05 AM"; one of twenty-four keeps its two digits, "09:05")
const TWELVE = /^h1[12]$/.test(new Intl.DateTimeFormat([], { hour: "numeric" }).resolvedOptions().hourCycle ?? "");

/** A time of day as this device's clock shows it: "9:05 AM", or "09:05". */
export const hhmm = (t: number): string => new Date(t).toLocaleTimeString([], { hour: TWELVE ? "numeric" : "2-digit", minute: "2-digit" });

import { t as translate, lang, locale } from "./i18n.ts";
import { LET_PREFIX } from "../../src/core/note.ts";
import { type ModelSaid, possessive } from "../../src/core/seal.ts";

/** Addresses are resolved on the computer running Io, which may be different from this device. */
export function modelLocation(as?: string, short = false): string {
  if (!as) return "";
  if (as === "public") return translate("a provider on the internet");
  if (as === "unix") return short ? translate("the computer running Io (local socket)") : translate("on the computer running Io (local socket)");
  let ip = as.replace(/^\[|\]$/g, "").toLowerCase();
  if (ip.includes(":")) {
    try { ip = new URL(`http://[${ip}]`).hostname.slice(1, -1); }
    catch { return translate("unknown location"); }
    const mapped = /^::ffff:([0-9a-f]+):([0-9a-f]+)$/.exec(ip);
    if (mapped) ip = mapped.slice(1).flatMap((part) => [parseInt(part, 16) >> 8, parseInt(part, 16) & 255]).join(".");
  }
  if (/^127\./.test(ip) || ip === "::1") return short ? translate("the computer running Io") : translate("on the computer running Io");
  const local = /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|169\.254\.|f[cd][0-9a-f]{2}:|fe[89ab][0-9a-f]:)/.test(ip);
  if (!local) return translate("a provider on the internet");
  return short ? translate("Io's local network") : translate("on Io's local network at {address}", { address: as });
}

/**
 * The model's line in the settings, from the door's own list (SPEC §18): the trial its deployment lends, by the name
 * that deployment gives itself, and who reads what the agent asks it; or the person's own model: its address in
 * full, the name there, where it is, its key, and the statement that made it (`who`: the device that signed it, in
 * the settings' words, or "at the computer").
 */
export function modelLine(m: ModelSaid, agent: string, now = Date.now(), who?: string): string {
  const day = (at: number) => new Date(at).toLocaleDateString(locale, { day: "numeric", month: "short" });
  const set = m.set ? " " + translate("Selected {date} {device}.", {date:day(m.set.at),device:who ?? translate("on one of your devices")}) : "";
  const requests = translate("can read requests {agent} sends, including messages and file contents.", {agent});
  if ("own" in m) {
    const place = modelLocation(m.as);
    const key = m.key === "missing" ? translate("Io no longer has the API key. Enter it again so {agent} can use this model.", {agent})
      : m.key === "given" ? translate("The API key was provided on the computer running Io.")
      : m.key === "kept" ? (m.secret ? translate("The API key comes from the saved secret {secret}.", {secret:m.secret}) : translate("Io uses a saved API key."))
      : m.set ? translate("No API key is sent.") : "";
    const model = translate("{agent} uses {model} at {address}.", {
      agent, model:m.name ?? translate("a model"), address:m.own + (place ? ` (${place})` : ""),
    });
    return [model,key,translate("The server operator {requests}",{requests})].filter(Boolean).join(" ") + set;
  }
  if (!("trial" in m)) return translate("The trial model is no longer available. Connect a model for {agent} to continue.", {agent}) + set;
  const { by, tokens, ends } = m.trial, provider = by.startsWith("the ") ? `The ${by.slice(4)}` : by;
  const owner = lang === "en" ? possessive(provider) : by;
  if (ends !== undefined && ends <= now) {
    return translate("{provider} trial ended on {date}. It does not renew. Connect a model for {agent} to continue.", {provider:owner,date:day(ends),agent}) + set;
  }
  const until = ends !== undefined ? " " + translate("until {date}", {date:day(ends)}) : "";
  const quota = tokens === 1 ? translate("{provider} trial model includes 1 token per day{until}.", {provider:owner, until})
    : translate("{provider} trial model includes {count} tokens per day{until}.", {provider:owner, count:tokens.toLocaleString(locale), until});
  return [quota, provider, requests, translate("{agent} can help you connect your own model.", {agent})].join(" ") + set;
}

/** An address's host, as a line says it (`127.0.0.1:8000`); the address as it is, where it is none. */
export function hostOf(url: string): string {
  if (url.startsWith("unix://")) {
    const path = url.slice(7).replace(/:\/v\d+\/?$/, "");
    return path.split("/").pop() || url;
  }
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

/** "Yesterday at 21:40", "Today at 09:12", "Tue 17 Nov at 21:40" */
export function when(at: number, now = Date.now()): string {
  const d = new Date(at), t = hhmm(at);
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((day(new Date(now)) - day(d)) / 86_400_000);
  if (days === 0) return translate("Today at {time}", {time:t});
  if (days === 1) return translate("Yesterday at {time}", {time:t});
  return translate("{date} at {time}", {date:d.toLocaleDateString(locale, { weekday: "short", day: "numeric", month: "short" }), time:t});
}

/** Enrollment notes belong in the local approval flow. */
export const hasLetNote = (text: string): boolean => text.includes(LET_PREFIX);
