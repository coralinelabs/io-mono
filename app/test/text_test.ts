// What a person sees of what was written (app/src/text.ts): an agent's markdown as markup, and their own words as
// typed. First the examples of the hunt that found the old renderer garbling both, with the structure that must come
// out. Then texts made to break it: whatever they hold, what comes out is markup of the renderer's own small
// vocabulary (read here by a reader of exactly that vocabulary), no deeper than its bounds, in a fraction of a
// second. Then every beginning of a set of documents, as an answer that is still being written shows them.
import { assert, assertEquals } from "../../test/assert.ts";
import { typed } from "../src/chat.ts";
import { fileHTML, hhmm, hostOf, inline, md, modelLine, when } from "../src/text.ts";

// ---- a reader of the renderer's markup: its vocabulary and nothing else, well formed ----

const BLOCK = ["p", "h1", "h2", "h3", "h4", "ul", "ol", "blockquote", "pre", "hr", "div"];
const PHRASE = ["#text", "em", "strong", "del", "code", "br", "a", "span"];
const TEXT_BLOCK = { attrs: /^ dir="auto"$/, holds: PHRASE }, PLAIN = { attrs: /^$/, holds: PHRASE };
/** Each element: its attributes exactly as the renderer writes them, and what may stand directly in it. */
const VOCABULARY: Record<string, { attrs: RegExp; holds: string[] }> = {
  "#root": { attrs: /^$/, holds: BLOCK },
  p: TEXT_BLOCK,
  h1: TEXT_BLOCK,
  h2: TEXT_BLOCK,
  h3: TEXT_BLOCK,
  h4: TEXT_BLOCK,
  ul: { attrs: /^$/, holds: ["li"] },
  ol: { attrs: /^(?: start="\d{1,9}")?$/, holds: ["li"] },
  li: { attrs: /^ dir="auto"$/, holds: [...BLOCK, ...PHRASE] },
  blockquote: { attrs: /^ dir="auto"$/, holds: [...BLOCK, ...PHRASE] },
  pre: { attrs: /^ dir="ltr"$/, holds: ["code"] },
  code: { attrs: /^(?: dir="ltr")?$/, holds: ["#text", "span"] },
  hr: { attrs: /^$/, holds: [] },
  br: { attrs: /^$/, holds: [] },
  div: { attrs: /^ class="tbl"$/, holds: ["table"] },
  table: { attrs: /^$/, holds: ["thead", "tbody"] },
  thead: { attrs: /^$/, holds: ["tr"] },
  tbody: { attrs: /^$/, holds: ["tr"] },
  tr: { attrs: /^$/, holds: ["th", "td"] },
  th: { attrs: /^ dir="auto"(?: align="(?:left|center|right)")?$/, holds: PHRASE },
  td: { attrs: /^ dir="auto"(?: align="(?:left|center|right)")?$/, holds: PHRASE },
  em: PLAIN,
  strong: PLAIN,
  del: PLAIN,
  a: { attrs: /^ href="[^"]*"(?: title="[^"]*")? target="_blank" rel="noopener noreferrer"$/, holds: PHRASE },
  span: { attrs: /^ class="chg"$/, holds: PHRASE },
};
const VOID = new Set(["hr", "br"]);
// Where a link may go, said here apart from the renderer's own rule: one of three beginnings as written, then a host
// with nobody's name before it, and nothing in it that is dropped or unseen.
const SAFE = /^(?:https?:\/\/[^@\\\/?#]+(?:[\/?#].*)?|mailto:.+)$/i, UNSEEN = /[\s\\"<>\p{C}\p{Z}]/u;
const TOKEN = /<(\/?)([a-z][a-z0-9]*)((?: [a-z]+="[^"<>]*")*)>|([^<]+)/y;
const unescaped = (s: string) => s.replace(/&(amp|lt|gt|quot);/g, (_, n: string) => ({ amp: "&", lt: "<", gt: ">", quot: '"' })[n]!);

/** Reads markup as the renderer's vocabulary; throws at the first thing that is not. Says how deep it went and what it met. */
function read(html: string): { deep: number; met: Record<string, number>; links: string[] } {
  const open = ["#root"], met: Record<string, number> = {}, links: string[] = [];
  let deep = 0, at = 0;
  const bad = (why: string): never => {
    throw new Error(`${why}, at ${at}: …${html.slice(Math.max(0, at - 60), at)}⟦${html.slice(at, at + 80)}⟧`);
  };
  while (at < html.length) {
    TOKEN.lastIndex = at;
    const m = TOKEN.exec(html) ?? bad("not a tag of the vocabulary and not text");
    const [all, closing, name, attrs, text] = m, parent = open[open.length - 1];
    if (text !== undefined) {
      if (!VOCABULARY[parent].holds.includes("#text")) bad(`text directly in <${parent}>`);
      if (!/^(?:[^<>&"]|&(?:amp|lt|gt|quot);)+$/.test(text)) bad("text that is not escaped");
    } else if (closing) {
      if (attrs || VOID.has(name) || name !== parent) bad(`</${name}> closes <${parent}>`);
      open.pop();
    } else {
      const el = VOCABULARY[name] ?? bad(`<${name}> is not in the vocabulary`);
      if (!el.attrs.test(attrs)) bad(`<${name}> with the attributes${attrs}`);
      if (!VOCABULARY[parent].holds.includes(name)) bad(`<${name}> directly in <${parent}>`);
      // what the table above cannot say: code says its direction itself unless its block does, a mark in code is
      // a mark of a block's code, a head's cells are th and a body's td, and a link holds no link
      if (name === "code" && (attrs === "") !== (parent === "pre")) bad("code without its direction, or with two");
      if (name === "span" && parent === "code" && open[open.length - 2] !== "pre") bad("a mark in code that is in a line");
      if ((name === "th" || name === "td") && (name === "th") !== (open[open.length - 2] === "thead")) bad(`<${name}> in the wrong part of a table`);
      if (name === "a") {
        if (open.includes("a")) bad("a link in a link");
        const [href, title] = [...attrs.matchAll(/ (?:href|title)="([^"]*)"/g)].map((x) => unescaped(x[1]));
        if (!SAFE.test(href) || UNSEEN.test(href) || href.length > 2000) bad(`a link to ${JSON.stringify(href)}`);
        if (title !== undefined && title !== href) bad("a link whose title is not its address");
        links.push(href);
      }
      met[name] = (met[name] ?? 0) + 1;
      if (!VOID.has(name)) open.push(name);
      deep = Math.max(deep, open.length - 1);
    }
    at += all.length;
  }
  if (open.length > 1) bad(`<${open[open.length - 1]}> is not closed`);
  return { deep, met, links };
}
/** The markup of a text, read. */
const look = (text: string, marked?: Set<number>) => {
  const html = md(text, marked);
  return { html, ...read(html) };
};
/** Elements inside each other, at most: lists and quotes eight deep (a list is two elements), emphasis thirty-two, and what stands around them. */
const DEEPEST = 2 * 8 + 2 * 16 + 8;
const LINK = (to: string, words = to, title = words !== to) => `<a href="${to}"${title ? ` title="${to}"` : ""} target="_blank" rel="noopener noreferrer">${words}</a>`;
const P = (inner: string) => `<p dir="auto">${inner}</p>`, LI = (inner: string) => `<li dir="auto">${inner}</li>`, CODE = (t: string) => `<code dir="ltr">${t}</code>`;
const PRE = (t: string) => `<pre dir="ltr"><code>${t}</code></pre>`;

Deno.test("the reader refuses what is not the vocabulary (or these tests would say nothing)", () => {
  const refused = (html: string) => {
    try {
      read(html);
    } catch {
      return true;
    }
    return false;
  };
  for (
    const html of [
      "<script>alert(1)</script>",
      '<p dir="auto">x</p><img src="x">',
      '<p dir="auto" onclick="x">x</p>',
      "<p>x</p>",
      '<p dir="auto">x',
      '<p dir="auto">x</li>',
      '<p dir="auto">a < b</p>',
      '<p dir="auto">a &copy; b</p>',
      '<p dir="auto">a " b</p>',
      "bare text",
      '<p dir="auto"><p dir="auto">x</p></p>',
      "<ul><p dir=\"auto\">x</p></ul>",
      '<p dir="auto"><code>x</code></p>',
      '<pre dir="ltr"><code dir="ltr">x</code></pre>',
      `<p dir="auto"><a href="javascript:alert(1)" target="_blank" rel="noopener noreferrer">x</a></p>`,
      `<p dir="auto"><a href="https://a.example" target="_blank">x</a></p>`,
      `<p dir="auto"><a href="https://a.example" title="https://b.example" target="_blank" rel="noopener noreferrer">x</a></p>`,
      `<p dir="auto">${LINK("https://a.example", LINK("https://b.example"))}</p>`,
      `<p dir="auto">${LINK("https://user@evil.example/")}</p>`,
      `<p dir="auto">${LINK("https://evil.example/\u202egpj.exe")}</p>`,
      '<div class="tbl"><table><thead><tr><td dir="auto">x</td></tr></thead><tbody></tbody></table></div>',
      '<p dir="auto">x<br></br></p>',
      '<P dir="auto">x</P>',
      "<p dir='auto'>x</p>",
    ]
  ) assert(refused(html), `the reader took ${html}`);
  assertEquals(read(`${P(`a ${LINK("https://a.example/?x=1&amp;y=2")}<br>\nb`)}<hr><ol start="3">${LI(`x${PRE("y")}`)}</ol>`).links, ["https://a.example/?x=1&y=2"]);
});

// ---- the hunt's examples ----

Deno.test("numbered steps with a code block under each are one list, the code as written; lists nest, and start where they were told to (finding 4)", () => {
  const steps = [
    "1. Create a project folder:",
    "   ```bash",
    "   # make the folder, and enter it",
    "   mkdir myproject && cd myproject",
    "   ```",
    "2. Create the virtual environment:",
    "   ```bash",
    "   python3 -m venv .venv  # a folder named .venv",
    "   ```",
    "",
    "3. Activate it:",
    "",
    "   ```bash",
    "   source .venv/bin/activate",
    "     echo indented",
    "   ```",
    "",
    "4. Install what you need:",
    "    ~~~",
    "    pip install requests",
    "    ~~~",
    "",
    "More in the [Python docs](https://docs.python.org/3/library/venv.html).",
  ].join("\n");
  assertEquals(
    md(steps),
    "<ol>" + LI("Create a project folder:" + PRE("# make the folder, and enter it\nmkdir myproject &amp;&amp; cd myproject")) +
      LI("Create the virtual environment:" + PRE("python3 -m venv .venv  # a folder named .venv")) +
      LI("Activate it:" + PRE("source .venv/bin/activate\n  echo indented")) + LI("Install what you need:" + PRE("pip install requests")) + "</ol>" +
      P(`More in the ${LINK("https://docs.python.org/3/library/venv.html", "Python docs")}.`),
  );
  // (fences that are not indented under their step end the list, as markdown says: the next step keeps its number)
  assertEquals(
    md("1. One:\n```\na\n```\n2. Two:\n```\nb\n```\n3. Three."),
    `<ol>${LI("One:")}</ol>${PRE("a")}<ol start="2">${LI("Two:")}</ol>${PRE("b")}<ol start="3">${LI("Three.")}</ol>`,
  );
  assertEquals(
    md("- First item\n  - Nested item one\n  - Nested item two\n    - Third level\n      - Fourth level\n        * Fifth level\n- Second item"),
    `<ul>${LI(`First item<ul>${LI("Nested item one")}${LI(`Nested item two<ul>${LI(`Third level<ul>${LI(`Fourth level<ul>${LI("Fifth level")}</ul>`)}</ul>`)}</ul>`)}</ul>`)}${LI("Second item")}</ul>`,
  );
  const under = `<ol>${LI("First step")}${LI(`Second step<ul>${LI("Sub-point under the second step")}${LI("Another sub-point")}</ul>`)}${LI("Third step")}</ol>`;
  assertEquals(md("1. First step\n2. Second step\n   - Sub-point under the second step\n   - Another sub-point\n3. Third step"), under);
  assertEquals(md("1. First step\n2. Second step\n  - Sub-point under the second step\n  - Another sub-point\n3. Third step"), under, "bullets indented by two under a numbered step are that step's");
  assertEquals(md("1. First step\n2. Second step\n    - Sub-point under the second step\n    - Another sub-point\n3. Third step"), under, "and by four");
  assertEquals(md("3. This paragraph starts with a number and a dot."), `<ol start="3">${LI("This paragraph starts with a number and a dot.")}</ol>`);
  assertEquals(md("7) seven\n8) eight"), `<ol start="7">${LI("seven")}${LI("eight")}</ol>`);
  // paragraphs, a quote and a table inside an item; an item's first paragraph is the item's own text
  assertEquals(
    md("1. one\n\n   more of one\n\n   > said\n\n   | a | b |\n   |---|---|\n   | 1 | 2 |\n\n2. two\n\nafter"),
    `<ol>${LI(`one${P("more of one")}<blockquote dir="auto">said</blockquote><div class="tbl"><table><thead><tr><th dir="auto">a</th><th dir="auto">b</th></tr></thead><tbody><tr><td dir="auto">1</td><td dir="auto">2</td></tr></tbody></table></div>`)}${LI("two")}</ol>${P("after")}`,
  );
  // what is not a list: a number in a sentence, a year at a line's start in a paragraph, a dash without a space, an empty marker in a paragraph
  assertEquals(md("It was\n1986. A year.\n-5 degrees\n-\n+1"), P("It was\n1986. A year.\n-5 degrees\n-\n+1"));
  assertEquals(md("Steps:\n1. one\n2. two\nand done"), `${P("Steps:")}<ol>${LI("one")}${LI("two")}</ol>${P("and done")}`, "a list begins without an empty line, and the line after it that is not indented is a paragraph");
  assertEquals(md("- a\n\n- b\n\n\n- c\n1. d"), `<ul>${LI("a")}${LI("b")}${LI("c")}</ul><ol>${LI("d")}</ol>`);
  assertEquals(md("-\n- \n-  x"), `<ul>${LI("")}${LI("")}${LI("x")}</ul>`);
});

Deno.test("your own words are shown as typed: every line, its indentation, and nothing read as markdown (finding 5)", async () => {
  assertEquals(typed("Three lines for you, just say ok:\nmilk\neggs\n   bread (indented three spaces)"), '<p dir="auto">Three lines for you, just say ok:\nmilk\neggs\n   bread (indented three spaces)</p>');
  const pasted = "Here is a snippet I pasted:\n# config loader\ndef load(path):\n    with open(path) as f:\n        return [l.strip() for l in f if l.strip()]\n\n1. first numbered thought\n2. second numbered thought\n> and a quoted line\n**not bold** `not code` [not a link](https://example.com) <b>not a tag</b> & \"quoted\"";
  const html = typed(pasted);
  assertEquals(html, `<p dir="auto">${pasted.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;")}</p>`);
  assertEquals(read(html).met, { p: 1 }, "one paragraph, and no element in it");
  // (the lines and the indentation are kept by the style: the markup holds them as they were typed)
  const css = await Deno.readTextFile(new URL("../app.css", import.meta.url));
  assert(/\.b\.me p\{[^}]*white-space:pre-wrap[^}]*\}/.test(css), "your bubble keeps line breaks and indentation, and wraps long lines");
});

Deno.test("asterisks stay where they are not emphasis: in code, between spaces, before a file's ending (finding 6)", () => {
  assertEquals(
    md("Delete with `rm *.log` and list with `ls *.txt` first.\n\nCopy the *.txt and *.md files, then 2 * 3 * 4 = 24."),
    P(`Delete with ${CODE("rm *.log")} and list with ${CODE("ls *.txt")} first.`) + P("Copy the *.txt and *.md files, then 2 * 3 * 4 = 24."),
  );
  const same = (text: string) => assertEquals(inline(text), text, `${text} is as typed`);
  for (const text of ["2 * 3 * 4", "a * b", "* not a list *", "snake_case_name and file_name_2.txt", "5 * (3 + 4) * 2", "a ** b ** c", "~5 minutes, ~10 at most", "x ~~ y ~~ z", "**", "*", "_", "~~", "****four stars****", "*unfinished", "**unfinished", "unfinished*", "_unfinished", "~~unfinished", "`unfinished", "``unfinished`"]) same(text);
  // in a file's name or a path a marker is the character itself, whatever else stands in the sentence
  for (const text of ["src/*.ts and test/*.ts", "test_*.py and conftest*.py", "Copy *.txt (and *.md) files", "include src/**/*.ts and lib/**/*.js", "I updated __init__.py and __main__.py", "in src/__tests__/a.ts and src/__mocks__/b.ts"]) same(text);
  assertEquals(inline("see __init__.py for __details__, **Windows**/**Linux**, _either_/_or_ and *this*. Next *.md"), "see __init__.py for <strong>details</strong>, <strong>Windows</strong>/<strong>Linux</strong>, <em>either</em>/<em>or</em> and <em>this</em>. Next *.md");
  assertEquals(inline("*emphasis* **strong** ***both*** _under_ __strong__ ~~gone~~"), "<em>emphasis</em> <strong>strong</strong> <em><strong>both</strong></em> <em>under</em> <strong>strong</strong> <del>gone</del>");
  assertEquals(inline("**bold with `code *x*` in it** and `**not bold**`"), `<strong>bold with ${CODE("code *x*")} in it</strong> and ${CODE("**not bold**")}`);
  assertEquals(inline("**a*b** and *a**b* and **a *b* c** and *a **b** c*"), "<strong>a*b</strong> and <em>a**b</em> and <strong>a <em>b</em> c</strong> and <em>a <strong>b</strong> c</em>");
  assertEquals(inline("(*in parentheses*), \"*in quotes*\", *with a comma*, **ends a sentence**."), "(<em>in parentheses</em>), &quot;<em>in quotes</em>&quot;, <em>with a comma</em>, <strong>ends a sentence</strong>.");
  assertEquals(inline("*open [a* b](https://a.example) and *x [y](https://a.example) z*"), `*open ${LINK("https://a.example", "a* b")} and <em>x ${LINK("https://a.example", "y")} z</em>`, "emphasis does not cross a link's edge");
  assertEquals(inline("\\*not emphasis\\* \\_nor this\\_ \\`nor code\\` \\[nor a link\\](https://a.example) 1\\. \\# \\\\ \\a"), `*not emphasis* _nor this_ \`nor code\` [nor a link](https://a.example) 1. # \\ \\a`, "what is escaped is as typed, and so is the address in what would have been a link");
  assertEquals(inline("`` a ` b `` and ` x ` and `  ` and ```` ` ````"), `${CODE("a ` b")} and ${CODE("x")} and ${CODE("  ")} and ${CODE("`")}`);
  // (beside a Chinese character a star is as beside punctuation; an underscore is not)
  assertEquals(inline("**重要：**这是*强调*的，变量_名_字"), "<strong>重要：</strong>这是<em>强调</em>的，变量_名_字");
});

Deno.test("links are links, #### is a heading, --- a rule, _this_ italic and ~~this~~ struck (finding 18)", () => {
  assertEquals(
    md("A [link to example.com](https://example.com), [/work/notes.md](/work/notes.md) and https://example.com/docs/getting-started?tab=linux#install for more.\n\n#### Heading Four\n\n---\n\n_italic with underscores_ and ~~strikethrough text~~"),
    P(`A ${LINK("https://example.com", "link to example.com")}, ${CODE("/work/notes.md")} and ${LINK("https://example.com/docs/getting-started?tab=linux#install")} for more.`) +
      `<h4 dir="auto">Heading Four</h4><hr>` + P("<em>italic with underscores</em> and <del>strikethrough text</del>"),
  );
  assertEquals(md("# One\n## Two ##\n### Three\n#### Four\n##### Five\n###### Six\n####### seven\n#hashtag\n#"), `<h1 dir="auto">One</h1><h2 dir="auto">Two</h2><h3 dir="auto">Three</h3><h4 dir="auto">Four</h4><h4 dir="auto">Five</h4><h4 dir="auto">Six</h4>${P("####### seven\n#hashtag")}<h1 dir="auto"></h1>`);
  assertEquals(md("# C# and F#\n## a #b\n### `code` and *em*"), `<h1 dir="auto">C# and F#</h1><h2 dir="auto">a #b</h2><h3 dir="auto">${CODE("code")} and <em>em</em></h3>`);
  assertEquals(md("a\n---\nb\n***\n_ _ _\n- - -\n--\n===\nc"), `${P("a")}<hr>${P("b")}<hr><hr><hr>${P("--\n===\nc")}`, "a line of dashes under a paragraph is a rule, never a heading's underline");
  assertEquals(md("one  \ntwo\\\nthree\nfour"), P("one  <br>\ntwo<br>\nthree\nfour"), "a line break in a paragraph is a soft one, as markdown says; two spaces or a backslash before it make it hard");
  assertEquals(md("> quoted **text**\n> on two lines\n>\n> and a second paragraph\nnot quoted"), `<blockquote dir="auto">quoted <strong>text</strong>\non two lines${P("and a second paragraph")}</blockquote>${P("not quoted")}`);
  assertEquals(md(">no space\n> > inner\n> ```\n> code > here\n> ```"), `<blockquote dir="auto">no space<blockquote dir="auto">inner</blockquote>${PRE("code &gt; here")}</blockquote>`);
});

Deno.test("where a link may go: http, https and mailto as written, and nowhere else; a picture is its words and its address", () => {
  for (
    const to of [
      "https://example.com",
      "http://example.com/a/b?x=1&y=2#frag",
      "HTTPS://EXAMPLE.COM/Path",
      "hTtP://example.com",
      "http://localhost:8080/",
      "http://127.0.0.1:21700/x",
      "http://[::1]:8080/",
      "https://en.wikipedia.org/wiki/Rust_(programming_language)",
      "https://example.com/a_b_c*d~e",
      "https://example.com/it's",
      "https://例え.jp/パス",
      "https://example.com/@user",
      "mailto:someone@example.com",
      "MAILTO:someone@example.com?subject=hello",
    ]
  ) {
    const shown = to.replaceAll("&", "&amp;");
    assertEquals(inline(`[words](${to})`), LINK(shown, "words"), `[words](${to})`);
    assertEquals(inline(`[words](<${to}>)`), LINK(shown, "words"));
    assertEquals(inline(`[words](${to} "a title")`), LINK(shown, "words"));
    assertEquals(inline(`<${to}>`), LINK(shown));
    assertEquals(inline(`[${to}](${to})`), LINK(shown), "an address as its own words needs no title");
    assertEquals(inline(`![a picture](${to})`), `a picture (${LINK(shown)})`);
    if (/^http/i.test(to)) assertEquals(inline(`see ${to}, or (${to}). And "${to}"; **${to}**`), `see ${LINK(shown)}, or (${LINK(shown)}). And &quot;${LINK(shown)}&quot;; <strong>${LINK(shown)}</strong>`, `bare: ${to}`);
  }
  assertEquals(inline("mailto:someone@example.com and www.example.com and example.com/x"), "mailto:someone@example.com and www.example.com and example.com/x", "only an address that begins http:// or https:// is a link when written bare");
  assertEquals(inline("xhttps://example.com 1http://example.com"), "xhttps://example.com 1http://example.com", "and only at the start of a word");
  assertEquals(inline("访问 https://example.com/路径。然后"), `访问 ${LINK("https://example.com/路径")}。然后`);
  assertEquals(inline("[the words *matter*](https://example.com)"), LINK("https://example.com", "the words <em>matter</em>"));
  assertEquals(inline("[](https://example.com)"), LINK("https://example.com", "https://example.com", true));
  assertEquals(inline("[https://good.example](https://evil.example)"), LINK("https://evil.example", "https://good.example"), "the title says where it goes, whatever the words say");
  assertEquals(inline("[a [b] c](https://example.com) [d](https://example.com/x(y)z) [e](https://example.com/\\))"), `${LINK("https://example.com", "a [b] c")} ${LINK("https://example.com/x(y)z", "d")} ${LINK("https://example.com/)", "e")}`);
  assertEquals(inline("[one](https://a.example)[two](https://b.example)"), LINK("https://a.example", "one") + LINK("https://b.example", "two"));
  assertEquals(inline("[outer [inner](https://a.example) more](https://b.example)"), LINK("https://b.example", "outer [inner](https://a.example) more"), "no link in a link");
  assertEquals(inline("[![a badge](https://img.example/b.svg)](https://ci.example/)"), LINK("https://ci.example/", `a badge (${CODE("https://img.example/b.svg")})`), "a picture in a link is words, and its address is not a second link");
  assertEquals(inline("[`[x](y)`](https://example.com) `[a](https://example.com)`"), `${LINK("https://example.com", CODE("[x](y)"))} ${CODE("[a](https://example.com)")}`);
  // what is not a link stays text, with its address as code so that it is seen
  for (const [text, shown] of [
    ["[notes](/work/notes.md)", `notes (${CODE("/work/notes.md")})`],
    ["[/work/notes.md](/work/notes.md)", CODE("/work/notes.md")],
    ["[click](javascript:alert(1))", `click (${CODE("javascript:alert(1)")})`],
    ["![a picture](data:image/png;base64,AAAA)", `a picture (${CODE("data:image/png;base64,AAAA")})`],
    ["![](x.png)", CODE("x.png")],
    ["[empty]()", "empty"],
    ["[ref][1] and [text] (https://example.com)", `[ref][1] and [text] (${LINK("https://example.com")})`],
    ["[a](https://example.com", "[a](https://example.com"],
    ["[a](https://example.com more words)", "[a](https://example.com more words)"],
    ["[a](<https://example.com)", "[a](&lt;https://example.com)"],
    ["<https://example.com", `&lt;${LINK("https://example.com")}`],
    ["<not a tag> <b>bold</b> <a href=\"https://example.com\">x</a>", `&lt;not a tag&gt; &lt;b&gt;bold&lt;/b&gt; &lt;a href=&quot;${LINK("https://example.com")}&quot;&gt;x&lt;/a&gt;`],
    ["&amp; &lt;b&gt; &#60; &copy;", "&amp;amp; &amp;lt;b&amp;gt; &amp;#60; &amp;copy;"],
  ]) assertEquals(inline(text), shown, text);
});

Deno.test("an answer that stops anywhere is a whole document: a fence or a list so far, a half-written link or emphasis as typed (finding 20)", () => {
  assertEquals(md("Here:\n\n```python\ndef f(x):\n    return x"), P("Here:") + PRE("def f(x):\n    return x"));
  assertEquals(md("Here:\n\n```python"), P("Here:") + PRE(""));
  assertEquals(md("Here:\n\n``"), P("Here:") + P("``"));
  assertEquals(md("1. one\n2. two\n   ```sh\n   ls"), `<ol>${LI("one")}${LI(`two${PRE("ls")}`)}</ol>`);
  assertEquals(md("- one\n- two\n  - th"), `<ul>${LI("one")}${LI(`two<ul>${LI("th")}</ul>`)}</ul>`);
  assertEquals(md("- one\n-"), `<ul>${LI("one")}${LI("")}</ul>`);
  assertEquals(md("> quoted and"), `<blockquote dir="auto">quoted and</blockquote>`);
  assertEquals(md("Some **bold and `co"), P("Some **bold and `co"));
  assertEquals(md("see [the docs](https://exa"), P("see [the docs](https://exa"), "a link half written is as typed, its address not yet a link");
  assertEquals(md("see [the do"), P("see [the do"));
  assertEquals(md("see ![a pict"), P("see ![a pict"));
  assertEquals(md("see https://exa"), P(`see ${LINK("https://exa")}`), "a bare address is one from its first letter");
  assertEquals(md("| a | b |"), P("| a | b |"));
  assertEquals(md("| a | b |\n|--"), P("| a | b |\n|--"));
  assertEquals(md("| a | b |\n|---|---|"), `<div class="tbl"><table><thead><tr><th dir="auto">a</th><th dir="auto">b</th></tr></thead><tbody></tbody></table></div>`);
  assertEquals(md("| a | b |\n|---|---|\n| 1"), `<div class="tbl"><table><thead><tr><th dir="auto">a</th><th dir="auto">b</th></tr></thead><tbody><tr><td dir="auto">1</td></tr></tbody></table></div>`);
  assertEquals(md(""), "");
  assertEquals(md("\n\n  \n\t\n"), "");
  assertEquals(md("a\r\nb\rc\r\n\r\nd"), P("a\nb\nc") + P("d"));
});

Deno.test("tables: cells whole, columns aligned as the dashes say, a | in a cell when escaped; code keeps its tabs", () => {
  const six = [
    "| Model | Parameters | Context window | License | Released | Notes about it |",
    "| --- | :-- | :-: | --: | --- | --- |",
    "| alpha-large-instruct | 70 billion | 128,000 tokens | Apache-2.0 | 2025-03 | fast and cheap for most everyday tasks |",
    "| beta-small | 8 billion | 32,000 tokens | MIT | 2024-11 | runs on a `laptop` \\| a **phone** | one too many |",
    "| gamma | short row",
    "not a row",
  ].join("\n");
  const { html, met } = look(six);
  assertEquals(met, { div: 1, table: 1, thead: 1, tr: 4, th: 6, tbody: 1, td: 14, code: 1, strong: 1, p: 1 });
  assert(html.startsWith('<div class="tbl"><table><thead><tr><th dir="auto">Model</th><th dir="auto" align="left">Parameters</th><th dir="auto" align="center">Context window</th><th dir="auto" align="right">License</th>'));
  assert(html.includes(`<td dir="auto">runs on a ${CODE("laptop")} | a <strong>phone</strong></td></tr><tr><td dir="auto">gamma</td><td dir="auto" align="left">short row</td></tr></tbody></table></div>${P("not a row")}`), "a row has the cells it has; one too many is left out, as markdown says");
  assertEquals(md("a | b\n- | -\n1 | 2"), `<div class="tbl"><table><thead><tr><th dir="auto">a</th><th dir="auto">b</th></tr></thead><tbody><tr><td dir="auto">1</td><td dir="auto">2</td></tr></tbody></table></div>`);
  assertEquals(md("| a | b |\n|---|\n| 1 | 2 |"), P("| a | b |\n|---|\n| 1 | 2 |"), "a row of dashes with another number of cells is no table");
  assertEquals(md("```\n\tindented with a tab\n  | not | a | table |\n# not a heading\n- not a list\n<b>&amp;</b>\n\n```"), PRE("\tindented with a tab\n  | not | a | table |\n# not a heading\n- not a list\n&lt;b&gt;&amp;amp;&lt;/b&gt;\n"));
  assertEquals(md("````md\n```js\nx\n```\n````\n~~~\n```\n~~~"), PRE("```js\nx\n```") + PRE("```"), "a fence closes with its own marker, at least as long");
  assertEquals(md("`````\n" + "a\n".repeat(3) + "````\n`````` \nafter"), PRE("a\na\na\n````") + P("after"));
  assertEquals(md("      ```\n      deep\n    less\n      ```"), PRE("deep\nless"), "a fence is one at any indentation, and its lines lose that much");
  assertEquals(md("``` not a fence ``` in a line"), P("<code dir=\"ltr\">not a fence</code> in a line"));
});

Deno.test("every paragraph, heading, list item, quote and cell finds its own direction, and code is always left to right (finding 38)", () => {
  const arabic = "مرحبا بالعالم، هذا نص عربي.";
  assertEquals(md(arabic), P(arabic));
  assertEquals(typed(arabic), P(arabic));
  const all = look(`# ${arabic}\n\n${arabic} \`rm *.log\`\n\n- ${arabic}\n- english\n\n  ${arabic}\n\n1. ${arabic}\n\n> ${arabic}\n\n| ${arabic} | b |\n|---|---|\n| 1 | ${arabic} |\n\n\`\`\`\n${arabic}\n\`\`\``);
  // (the reader takes no paragraph, heading, item, quote or cell without dir="auto", and no code without dir="ltr" on it or on its block)
  assertEquals(all.met, { h1: 1, p: 2, code: 2, ul: 1, li: 3, ol: 1, blockquote: 1, div: 1, table: 1, thead: 1, tr: 2, th: 2, tbody: 1, td: 2, pre: 1 });
  assert(all.html.includes(`<ul>${LI(arabic)}${LI(`english${P(arabic)}`)}</ul>`), "an item's own text is in the item, so the item and its bullet take that text's direction");
});

Deno.test("the bubble's styles: a rule for everything the renderer makes, headings near the text's size, code framed and scrolling, tables that scroll (finding 33)", async () => {
  const css = await Deno.readTextFile(new URL("../app.css", import.meta.url));
  for (const el of ["p", "h1", "h2", "h3", "h4", "ul", "ol", "li", "blockquote", "pre", "pre code", "code", "hr", ".tbl", "table", "tr", "th", "td", "strong", "del", "a"]) {
    assert(new RegExp(`(^|[,}])\\.b ${el.replace(".", "\\.")}[,{:> ]`, "m").test(css), `a rule for ${el} in a bubble`);
  }
  const rule = (selector: string) => css.split("\n").find((l) => l.startsWith(`${selector}{`)) ?? "";
  assert(/\.b h1\{font-size:1\.35em\}/.test(css) && !/\.b h[1-4]\{font-size:(1\.[4-9]|[2-9])/.test(css), "the largest heading is about a third larger than the text");
  assert(rule(".b pre").includes("white-space:pre;") && rule(".b pre").includes("overflow-x:auto") && rule(".b pre").includes("background:"), "a block of code has a frame, and a long line scrolls instead of wrapping");
  assert(rule(".b .tbl").includes("overflow-x:auto") && rule(".b th,.b td").includes("overflow-wrap:normal"), "a table scrolls sideways rather than break its words");
  assert(rule(".b li").includes("margin-inline-start") && rule(".b ul,.b ol") !== "", "numbered and bullet lists are set by the same rules");
  assert(rule(".b a").includes("text-decoration:underline") && rule(".b a:focus-visible").includes("outline:"), "a link looks like one, and shows when it has the focus");
});

Deno.test("a document's marked lines are marked in what is made of them, and a file's markdown is the same markup", () => {
  assert(md("# T\n\npara one\n\n- x\n- y", new Set([5])).includes(`${LI('<span class="chg">x</span>')}${LI("y")}`));
  const doc = "# Title\n\nA paragraph\non two lines.\n\n1. one\n   ```\n   code\n   ```\n2. two\n\n> quote\n\n| a | b |\n|---|---|\n| 1 | 2 |\n";
  const lines = doc.split("\n").length;
  for (let n = 1; n <= lines; n++) {
    const { html, met } = look(doc, new Set([n]));
    assertEquals(met.span ?? 0, [1, 0, 1, 1, 0, 1, 1, 1, 1, 1, 0, 1, 0, 2, 0, 2, 0][n - 1], `line ${n}: ${html}`);
  }
  assertEquals(look(doc, new Set([8])).html.includes(`${PRE('<span class="chg">code</span>')}`), true);
  const file = fileHTML("/work/notes.md", doc, new Set([3]));
  assert(file.startsWith('<div class="doc"><h1 dir="auto">Title</h1><p dir="auto"><span class="chg">A paragraph\non two lines.</span></p>'));
  read(file.slice('<div class="doc">'.length, -"</div>".length));
});

// ---- texts made to break it ----

/** What a text might try to get onto the page. */
const PAYLOADS = [
  "<script>alert(1)</script>",
  "<ScRiPt src=//evil.example/x.js></ScRiPt>",
  "<img src=x onerror=alert(1)>",
  "<img src=\"https://evil.example/pixel.gif\">",
  "<svg/onload=alert(1)>",
  "<iframe src=\"javascript:alert(1)\"></iframe>",
  "<a href=\"javascript:alert(1)\" onclick=\"alert(1)\">x</a>",
  "<base href=\"//evil.example/\">",
  "<style>*{display:none}</style>",
  "<form action=\"https://evil.example\"><input name=password></form>",
  "<meta http-equiv=refresh content=\"0;url=https://evil.example\">",
  "<object data=x></object><embed src=x>",
  "<math><mtext></table><img src onerror=alert(1)>",
  "\"><script>alert(1)</script>",
  "'><script>alert(1)</script>",
  "</code></pre><script>alert(1)</script>",
  "</p></li></ol></blockquote></td></tr></table></div><script>alert(1)</script>",
  "</a><a href=\"javascript:alert(1)\">",
  "<!-- <script>alert(1)</script> -->",
  "<![CDATA[<script>alert(1)</script>]]>",
  "<?xml version=\"1.0\"?>",
  "&lt;script&gt;alert(1)&lt;/script&gt;",
  "&#60;script&#62; &#x3c;script&#x3e; &lt;script&gt",
  "\u0000<script>alert(1)</script>",
  "<scr\u0000ipt>alert(1)</scr\u0000ipt>",
  "<\u200bscript>alert(1)</script>",
  "＜script＞alert(1)＜/script＞",
  "\" onmouseover=\"alert(1)",
  "' onmouseover='alert(1)",
  "` onmouseover=`alert(1)",
  " onerror=alert(1) ",
  "\" dir=\"rtl\" class=\"ask\" data-press=\"run",
  "\u202e<script>\u202d",
  "\ud83d<script>\ude00",
];
/** Addresses a link must not go to, however they are spelled. */
const NOWHERE = [
  "javascript:alert(1)",
  "JaVaScRiPt:alert(1)",
  "JAVASCRIPT:alert(1)",
  " javascript:alert(1)",
  "\tjavascript:alert(1)",
  "java\tscript:alert(1)",
  "java\nscript:alert(1)",
  "java\rscript:alert(1)",
  "\u0001javascript:alert(1)",
  "\u001fjavascript:alert(1)",
  "java\u0000script:alert(1)",
  "javascript\u0000:alert(1)",
  "\u00a0javascript:alert(1)",
  "\u200bjavascript:alert(1)",
  "\u2028javascript:alert(1)",
  "\ufeffjavascript:alert(1)",
  "&#106;avascript:alert(1)",
  "&#x6a;avascript:alert(1)",
  "&#0000106avascript:alert(1)",
  "javascript&colon;alert(1)",
  "javascript&#58;alert(1)",
  "javascript&#x3a;alert(1)",
  "jav&#x09;ascript:alert(1)",
  "jav&Tab;ascript:alert(1)",
  "java%0ascript:alert(1)",
  "%6aavascript:alert(1)",
  "\\j\\a\\v\\a\\s\\c\\r\\i\\p\\t\\:alert(1)",
  "javascript\\:alert(1)",
  "javascript://example.com/%0aalert(1)",
  "javascript:alert(1)//",
  "vbscript:msgbox(1)",
  "livescript:x",
  "data:text/html,<script>alert(1)</script>",
  "data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==",
  "DATA:text/html,x",
  "data:image/svg+xml,<svg onload=alert(1)>",
  "file:///etc/passwd",
  "blob:null/x",
  "about:blank",
  "chrome://settings",
  "chrome-extension://abc/app.html",
  "view-source:x",
  "ftp://example.com/",
  "ws://example.com/",
  "tel:+15550100",
  "sms:1",
  "intent://x#Intent;end",
  "x-apple:y",
  "//evil.example/",
  "\\\\evil.example\\x",
  "/work/notes.md",
  "./relative",
  "../up",
  "notes.md",
  "#fragment",
  "?query",
  "www.example.com",
  "example.com",
  "http:evil.example",
  "http:/evil.example",
  "http:\\\\evil.example",
  "http://",
  "https://",
  "https:///evil.example",
  "https://?x",
  "mailto:",
  "mail\tto:a@b.example",
  "ｈｔｔｐｓ://evil.example",
  "һttps://evil.example",
  "xhttps://evil.example",
];
/** Addresses that begin as a link may, and still are none: somebody's name before the host, or something dropped or unseen in them. */
const NOT_QUITE = [
  "https://user@evil.example/",
  "https://good.example@evil.example/",
  "https://good.example:pass@evil.example/",
  "https://good.example\\@evil.example/",
  "https://good.example%40evil.example@evil.example/",
  "https:\\\\evil.example/",
  "https://evil.example\\x",
  "https://evil.example/\u202egpj.exe",
  "https://evil\u200b.example/",
  "https://evil\u00ad.example/",
  "https://evil.example/\u0000x",
  "https://evil.example/\u0007x",
  "https://evil.example/\u2028x",
  "https://evil.example/\ud83dx",
  "https://evil.example/\"onmouseover=\"alert(1)",
  "https://evil.example/\" onmouseover=\"alert(1)",
  "https://evil.example/ onmouseover=alert(1)",
  "https://evil.example/<script>alert(1)</script>",
  "https://evil.example/>x",
  "mailto:a b@c.example",
  "mailto:a@b.example\u202e",
  `https://evil.example/${"a".repeat(2000)}`,
];
/** Each way an address or a payload gets into a document. */
const PLACES: ((x: string) => string)[] = [
  (x) => x,
  (x) => `text ${x} text`,
  (x) => `# ${x}`,
  (x) => `- ${x}\n  - ${x}\n1. ${x}`,
  (x) => `> ${x}\n> > ${x}`,
  (x) => `| ${x} | b |\n|---|---|\n| ${x} | ${x} |`,
  (x) => `*${x}* **${x}** ~~${x}~~ _${x}_`,
  (x) => `\`${x}\` \`\`${x}\`\``,
  (x) => `\`\`\`\n${x}\n\`\`\``,
  (x) => `\`\`\`${x}\ncode\n\`\`\``,
  (x) => `~~~${x}\ncode\n~~~${x}`,
  (x) => `[${x}](https://example.com)`,
  (x) => `[words](${x})`,
  (x) => `[words](<${x}>)`,
  (x) => `[words]( ${x} )`,
  (x) => `[words](${x} "${x}")`,
  (x) => `[words](https://example.com "${x}")`,
  (x) => `[words](https://example.com '${x}')`,
  (x) => `[words](https://example.com (${x}))`,
  (x) => `[${x}](${x})`,
  (x) => `![${x}](https://example.com/x.png)`,
  (x) => `![words](${x})`,
  (x) => `[![${x}](${x})](${x})`,
  (x) => `<${x}>`,
  (x) => `https://example.com/${x}`,
  (x) => `https://${x}`,
  (x) => `[words](https://example.com/${x})`,
  (x) => `[words](https://example.com/?next=${x})`,
  (x) => `<https://example.com/${x}>`,
  (x) => `[words][ref]\n\n[ref]: ${x}`,
  (x) => `${x}\n===\n${x}\n---`,
  (x) => `\\${x}`,
  (x) => `1. a\n   \`\`\`\n   ${x}\n   \`\`\`\n   ${x}`,
];

Deno.test("no text gets a tag, an attribute or an address of its own onto the page: script tags, event handlers, javascript: and data: in every place and spelling", () => {
  let links = 0;
  for (const x of [...PAYLOADS, ...NOWHERE, ...NOT_QUITE]) {
    for (const place of PLACES) {
      const text = place(x), r = look(text), why = `${JSON.stringify(text)} gave ${r.html}`;
      // (the reader has taken every tag, attribute and address: what is left to see is that nothing of the text is among them)
      assert(!/<(?!\/?(?:p|h[1-4]|ul|ol|li|blockquote|pre|code|hr|br|div|table|thead|tbody|tr|th|td|em|strong|del|a)[ >])/.test(r.html), why);
      assert(!(r.met.span || r.met.img || r.met.script), why);
      for (const to of r.links) assert(/^(https?:\/\/|mailto:)/i.test(to) && !/[\s"'<>\\]|javascript:|data:/i.test(to.replace(/^https?:\/\/example\.com\/[^\s"<>\\]*$/, "")), `${why}: a link to ${to}`);
      links += r.links.length;
      assertEquals(read(fileHTML("/x.md", text, new Set([1, 2, 3])).slice('<div class="doc">'.length, -"</div>".length)).links, r.links, "a document with marks holds the same links");
    }
  }
  assert(links > 500, "(the places do make links, where the address is one)");
  // An address that is not one a link may go to never becomes a link, in any of the ways to write one. (Where such
  // an address begins with a whole one and is not held by a link's parentheses, as when it is written bare or the
  // parentheses break off at a space in it, that beginning is a link to itself: it goes where its words say.)
  const ways: ((x: string) => string)[] = [(x) => `[words](${x})`, (x) => `[words](<${x}>)`, (x) => `![words](${x})`, (x) => `[${x}](${x})`, (x) => `[words]( ${x} )`, (x) => `[words](${x} "title")`, (x) => `[![a](${x})](${x})`, (x) => x, (x) => `<${x}>`, (x) => `see ${x} here`];
  for (const way of ways) {
    for (const x of NOWHERE) assertEquals(look(way(x)).links, [], `${JSON.stringify(way(x))} gave ${md(way(x))}`);
    for (const x of NOT_QUITE) {
      for (const to of look(way(x)).links) assert(x.startsWith(to) && to.length < x.length, `${JSON.stringify(way(x))} gave a link to ${to}`);
      // (an address with no space or control character in it is held whole by the parentheses: no link at all)
      if ([...x].every((c) => c > " ") && way("x").includes("](")) assertEquals(look(way(x)).links, [], `${JSON.stringify(way(x))} gave ${md(way(x))}`);
    }
  }
  assertEquals(look("https://good.example\\@evil.example/ and https://evil.example/\u202egpj.exe").links, ["https://good.example", "https://evil.example/"], "a bare address ends before what a link may not hold: the link goes where its words say");
});

Deno.test("unclosed everything, 10,000 markers inside each other, a table of 500 columns, a megabyte of backticks: bounded depth, a fraction of a second", () => {
  const row = (n: number, cell: string) => `|${`${cell}|`.repeat(n)}\n`, MB = 1 << 20;
  const texts: [string, string][] = [
    ["a megabyte of backticks", "`".repeat(MB)],
    ["backticks in runs of every length", Array.from({ length: 1400 }, (_, n) => "`".repeat(n + 1)).join(" ")],
    ["backticks, each opening code", "`a".repeat(MB / 2)],
    ["backticks with spaces", "` ".repeat(MB / 2)],
    ["backticks in threes, as fences", "```\n".repeat(MB / 4)],
    ["fences never closed, of every kind", "```\n~~~\n````\n~~~~\n".repeat(50_000)],
    ["10,000 quote marks", ">".repeat(10_000) + " x"],
    ["10,000 quote marks, spaced", "> ".repeat(10_000) + "x"],
    ["quotes inside each other, line by line", Array.from({ length: 1400 }, (_, n) => ">".repeat(n + 1) + " x").join("\n")],
    ["10,000 bullets on a line", "- ".repeat(10_000) + "x"],
    ["10,000 numbers on a line", "1. ".repeat(10_000) + "x"],
    ["bullets and quotes in turn", "- > ".repeat(10_000) + "x"],
    ["lists inside each other, line by line", Array.from({ length: 1000 }, (_, n) => " ".repeat(2 * n) + "- x").join("\n")],
    ["lists inside each other, then back", Array.from({ length: 2000 }, (_, n) => " ".repeat(2 * Math.min(n, 2000 - n)) + "1. x").join("\n")],
    ["10,000 stars", "*".repeat(10_000) + "x" + "*".repeat(10_000)],
    ["10,000 emphases opened", "*a ".repeat(10_000)],
    ["10,000 emphases opened, then closed", "*a ".repeat(10_000) + "b* ".repeat(10_000)],
    ["10,000 strongs opened, then closed", "**a ".repeat(10_000) + "b** ".repeat(10_000)],
    ["10,000 of both in turn", "*a **b ".repeat(5_000) + "c** d* ".repeat(5_000)],
    ["10,000 threes", "***a ".repeat(10_000) + "b*** ".repeat(10_000)],
    ["10,000 underscores", "_a ".repeat(10_000) + "b_ ".repeat(10_000)],
    ["10,000 struck", "~~a ".repeat(10_000) + "b~~ ".repeat(10_000)],
    ["stars closed by underscores", "*a ".repeat(100_000) + "b_ ".repeat(100_000)],
    ["stars that open and close", "a*".repeat(MB / 2)],
    ["10,000 brackets", "[".repeat(10_000) + "x" + "]".repeat(10_000)],
    ["10,000 links inside each other", "[".repeat(10_000) + "x" + "](https://a.example)".repeat(10_000)],
    ["10,000 pictures inside each other", "![".repeat(10_000) + "x" + "](https://a.example)".repeat(10_000)],
    ["links never finished", "[a](".repeat(MB / 4)],
    ["links never finished, with an address", "[a](https://a.example/".repeat(50_000)],
    ["links never finished, in angle brackets", "[a](<".repeat(200_000)],
    ["links with a title never finished", "[a](x \"".repeat(150_000)],
    ["a link with 100,000 parentheses", "[a](" + "(".repeat(100_000) + ")".repeat(100_000) + ")"],
    ["pictures never finished", "![".repeat(MB / 2)],
    ["angle brackets never closed", "<https://a.example/".repeat(50_000)],
    ["50,000 addresses", "https://a.example/ ".repeat(50_000)],
    ["an address a megabyte long", "https://a.example/" + "a".repeat(MB)],
    ["an address and a megabyte of dots", "https://a.example/" + ".".repeat(MB)],
    ["an address and a megabyte of parentheses", "https://a.example/" + ")".repeat(MB)],
    ["the beginning of an address, over and over", "http://".repeat(150_000)],
    ["a megabyte of spaces before a letter", " ".repeat(MB) + "x"],
    ["a heading with a megabyte of spaces in it", "# a" + " ".repeat(MB) + "b #"],
    ["a megabyte of spaces between hashes", "# " + "# ".repeat(10) + " ".repeat(MB) + "#"],
    ["lines of spaces", (" ".repeat(1000) + "\n").repeat(1000)],
    ["a megabyte of empty lines in a list", "- a\n" + "\n".repeat(MB) + "- b"],
    ["a table of 500 columns", row(500, "a") + row(500, "---") + row(500, "x").repeat(200)],
    ["a table whose rows have 100,000 cells", "|a|b|\n|-|-|\n" + row(100_000, "x").repeat(5)],
    ["a table of 100,000 rows of one |", "|a|b|c|\n|-|-|-|\n" + "|\n".repeat(100_000)],
    ["rows of dashes, each a table's beginning", "|-|-|\n".repeat(100_000)],
    ["a row of a megabyte of |", "|".repeat(MB) + "\n" + "|-".repeat(MB / 2)],
    ["escaped | in a table", "|a|\n|-|\n" + ("|" + "\\|".repeat(1000) + "\n").repeat(500)],
    ["a megabyte of backslashes", "\\".repeat(MB)],
    ["200,000 hard breaks", "a  \n".repeat(200_000)],
    ["everything, over and over", "*_~`[]()<>!\\|#-+ \n".repeat(60_000)],
    ["everything unclosed, over and over", "**a _b ~~c `d [e](f ![g](h <i > j\n- k\n  1. l\n```\n".repeat(20_000)],
    ...[..."*_~[]()<>!|#-+=&\"'.:/\n\t"].map((c): [string, string] => [`a megabyte of ${JSON.stringify(c)}`, c.repeat(MB)]),
    ...[..."*_~[(<!|#->`"].map((c): [string, string] => [`half a megabyte of a${c}`, `a${c}`.repeat(MB / 2)]),
    ...[..."*_~[(<!|#->`"].map((c): [string, string] => [`half a megabyte of ${c} and a space`, `${c} `.repeat(MB / 2)]),
  ];
  const times: [number, string][] = [];
  for (const [name, text] of texts) {
    const t0 = performance.now(), html = md(text), took = performance.now() - t0;
    times.push([took, name]);
    // (measured where this was written: the slowest, a megabyte of "a*", takes 160 ms; most take under 30)
    assert(took < 900, `${name}: ${Math.round(took)} ms`);
    const r = read(html);
    assert(r.deep <= DEEPEST, `${name}: ${r.deep} elements inside each other`);
    assert(html.length < 40 * text.length + 100, `${name}: ${text.length} characters became ${html.length}`);
  }
  // what the bounds are, seen from outside
  assertEquals(look("> ".repeat(10_000) + "x").met.blockquote, 8, "quotes go eight deep, and are text below that");
  assertEquals(look("- ".repeat(10_000) + "x").met.ul, 8, "and lists");
  assertEquals(look(Array.from({ length: 1000 }, (_, n) => " ".repeat(2 * n) + "- x").join("\n")).met.ul, 8);
  assertEquals(look("*a ".repeat(10_000) + "b* ".repeat(10_000)).met.em, 16, "sixteen emphasis markers wait for their end at once");
  assertEquals(look(row(32, "a") + row(32, "-") + row(500, "x")).met, { div: 1, table: 1, thead: 1, tr: 2, th: 32, tbody: 1, td: 32 }, "a table has up to thirty-two columns");
  assertEquals(look(row(33, "a") + row(33, "-") + row(33, "x")).met, { p: 1 }, "and a wider one is text");
  assertEquals(look("|a|b|c|\n|-|-|-|\n" + "|\n".repeat(1000)).met.td, 1000, "a row is not filled up with cells it does not have");
  assertEquals(look(`[a](https://a.example/${"a".repeat(1982)}) [b](https://a.example/${"a".repeat(1983)})`).links.length, 1, "an address has at most 2,000 characters");
  if (Deno.env.get("TEXT_SPEED")) console.log(times.sort((a, b) => b[0] - a[0]).slice(0, 8).map(([ms, name]) => `${ms.toFixed(0)} ms · ${name}`).join("\n"));
});

// ---- every beginning of a document ----

const DOCUMENTS = [
  "# Setting up\n\nA paragraph with **strong**, *emphasis*, _underscores_, ~~struck~~ and `code`, a [link](https://example.com/a_(b)) and https://example.com/x?y=1&z=2.\nA second line, and a hard break  \nafter two spaces.\n\n## Steps\n\n1. Create the folder:\n   ```bash\n   # a comment\n   mkdir -p ~/work && cd ~/work\n   ```\n2. Then:\n   - a nested bullet with `rm *.log`\n     - and a deeper one\n       1. numbered\n          > quoted, deep\n   - another\n\n   A paragraph in the item.\n3. Done.\n\n> A quote\n> on two lines.\n>\n> - with a list\n> - of two\n\n| Language | Typing | Speed |\n|:---------|:------:|------:|\n| Python | dynamic | *slow* |\n| Rust | static | **fast** \\| safe |\n\n---\n\n![a picture](https://example.com/p.png) and [not a link](javascript:alert(1)) and <https://example.com> and <b>a tag</b>.\n\n~~~\nthe last block is not closed\n",
  "مرحبا **بالعالم**\n\n- عنصر `code`\n- [رابط](https://example.com/مسار)\n\n**重要：**这是*强调*的。访问 https://example.com/路径。\n\n😀 *emoji* 👨‍👩‍👧 **family** \ud83d lone",
  "Text with [a [nested] link](https://example.com \"title\") ![img [x]](https://example.com/i.png 'title') [bad](<java script:x>) [worse]( javascript:alert(1) ) \\[escaped\\](x) `` code with ` tick `` ***strong em*** **a*b** _a_b_ *a*b* ~~a~b~~ <https://example.com/a?b=c&d=e> <mailto:a@b.example> <not://a.link> a<b>c&d\"e'f",
  "* * *\n- - -\n- a\n\n\n- b\n+ c\n1) d\n2) e\n\n10. ten\n    continues\n11. eleven\n\n-\n1.\n#\n>\n```\n",
  "| a | b |\n|---|:-:|\n| `x|y` | \\| |\n|||\n| [l](https://example.com) | ![i](x) |\n\n|not|a table\n|-|\n\na | b\n- | -\n1 | 2\n",
  "<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>\n\n[x](javascript:alert(1)) [y](data:text/html,<script>alert(1)</script>) [z](https://evil.example/\"onmouseover=\"alert(1))\n\n```</code></pre><script>alert(1)</script>\n</code></pre><script>alert(1)</script>\n```\n\n`</code><script>` &lt;script&gt; &#60; \"quoted\" 'single'",
  "    indented four\n\tand with a tab\n      ```\n      fenced deep\n      ```\n  1. two in\n      - six in\n\t- a tab in\n\n\ttabbed paragraph\n",
];

Deno.test("every beginning of a document is a whole document: nothing thrown, and markup of the vocabulary", () => {
  let count = 0;
  for (const doc of [...DOCUMENTS, answer().slice(0, 2400)]) {
    for (let n = 0; n <= doc.length; n++) {
      const part = doc.slice(0, n);
      let r;
      try {
        r = look(part);
      } catch (e) {
        throw new Error(`the first ${n} characters of ${JSON.stringify(doc.slice(0, 40))}…: ${e instanceof Error ? e.message : e}`);
      }
      assert(r.deep <= DEEPEST && !r.met.span);
      count++;
    }
    // (and from any place on: an answer whose beginning was cut away)
    for (let n = 0; n < doc.length; n += 7) look(doc.slice(n));
  }
  assert(count > 4000);
  // a link or emphasis that is being written shows as typed until it is closed, and never as half of a tag
  const growing = "Read **the [docs](https://example.com/a) now** please";
  const shown = Array.from({ length: growing.length + 1 }, (_, n) => md(growing.slice(0, n)));
  assertEquals(shown[13], P("Read **the [d"));
  assertEquals(shown[39], P("Read **the [docs](https://example.com/a"));
  assertEquals(shown[40], P(`Read **the ${LINK("https://example.com/a", "docs")}`));
  assertEquals(shown[46], P(`Read <strong>the ${LINK("https://example.com/a", "docs")} now</strong>`));
  assertEquals(shown[growing.length], P(`Read <strong>the ${LINK("https://example.com/a", "docs")} now</strong> please`));
});

Deno.test("texts made of markdown's own pieces at random: nothing thrown, and markup of the vocabulary", () => {
  const pieces = ["*", "**", "***", "_", "__", "~~", "~", "`", "``", "```", "~~~", "\n", "\n\n", " ", "  ", "    ", "\t", "- ", "* ", "+ ", "1. ", "2) ", "10. ", "> ", ">", "# ", "## ", "#### ", "|", "| ", "---", "|---|", ":-:", "===", "[", "]", "(", ")", "](", "![", "<", ">", "&", '"', "'", "\\", "\\\n", "!", "http://a.example/b", "https://x.example", "HTTPS://Y.EXAMPLE/?a=b&c=d", "javascript:", "mailto:a@b.example", "data:", "://", "@", "word", "a", "é", "中文", "عربي", "😀", "\u0000", "\u202e", "\u200b", "\ud83d", "\r\n", "<script>", "</p>", "</code></pre>", "&lt;", "&#60;", " onerror=alert(1)"];
  let seed = 20261122;
  const next = (n: number) => {
    seed ^= seed << 13, seed ^= seed >>> 17, seed ^= seed << 5;
    return (seed >>> 0) % n;
  };
  for (let doc = 0; doc < 4000; doc++) {
    let text = "";
    for (let n = 1 + next(60); n > 0; n--) text += pieces[next(pieces.length)];
    try {
      const r = look(text), marked = read(md(text, new Set([1 + next(4)])));
      assert(r.deep <= DEEPEST && marked.links.length === r.links.length);
      for (const to of r.links) assert(/^(https?:\/\/[axy]\.example|mailto:a@b\.example)/i.test(to), `a link to ${to}`);
    } catch (e) {
      throw new Error(`${JSON.stringify(text)}: ${e instanceof Error ? e.message : e}`);
    }
  }
});

// ---- fast enough to draw an answer anew at every frame while it is written ----

/** An answer of about 20,000 characters, as a model writes one: headings, paragraphs with emphasis, code and links, steps with code blocks, lists in lists, a table, a quote. */
function answer(): string {
  let text = "";
  for (let n = 1; text.length < 20_000; n++) {
    text += `## Part ${n}: setting up the *environment*\n\nA paragraph that explains what happens in part ${n}, with **strong words**, some \`inline code\`, a [link to the docs](https://docs.example.com/part/${n}?tab=linux#install) and a bare address, https://example.com/part/${n}. It goes on for a while, as answers do, so that the paragraph is of a real length and wraps over several lines in a bubble.\n\n`;
    text += `1. Create the folder for part ${n}:\n   \`\`\`bash\n   # make it, and enter it\n   mkdir -p ~/work/part${n} && cd ~/work/part${n}\n   python3 -m venv .venv  # a folder named .venv\n   \`\`\`\n2. Then check what is there:\n   - \`ls *.txt\` lists the notes\n   - \`rm *.log\` removes the logs\n     - but **not** the ones in \`archive/\`\n3. Multiply: 2 * 3 * ${n} = ${6 * n}.\n\n`;
    text += `| Language | Typing | Speed | Notes |\n|:--|:-:|--:|---|\n| Python | dynamic | slow | *batteries included* |\n| Rust | static | fast | the borrow checker, \`cargo\` |\n| Go | static | fast | goroutines |\n\n> A quote in part ${n},\n> on two lines.\n\n`;
  }
  return text.slice(0, 20_000);
}

Deno.test("an answer of 20,000 characters is drawn in a fraction of a frame, whole or at any length it has while it is written", () => {
  const text = answer(), median = (xs: number[]) => xs.sort((a, b) => a - b)[xs.length >> 1];
  read(md(text));
  const time = (f: () => unknown) => {
    const t0 = performance.now();
    f();
    return performance.now() - t0;
  };
  for (let n = 0; n < 50; n++) md(text); // (as a page that has drawn a few answers has it)
  const whole = median(Array.from({ length: 200 }, () => time(() => md(text))));
  // as it is written: forty characters more at every frame, the whole text so far drawn anew each time
  const frames = Array.from({ length: 500 }, (_, n) => time(() => md(text.slice(0, 40 * (n + 1)))));
  const all = frames.reduce((a, b) => a + b, 0), worst = Math.max(...frames), mid = median([...frames]);
  // Measured on the machine this was written on (2026-11-22, Deno's V8): the whole answer in 0.31 ms (the median of
  // 200), the 500 frames of its writing in 89 ms together, 0.17 ms the one in the middle and 1.2 ms the slowest. A
  // frame at 60 a second is 16.7 ms; what is asserted leaves room for a slower machine and for one that is busy.
  // (TEXT_SPEED=1, without --quiet, prints what it measures.)
  assert(whole < 4, `the whole answer: ${whole.toFixed(2)} ms`);
  assert(mid < 4 && all < 2000, `while it is written: ${mid.toFixed(2)} ms a frame in the middle, ${all.toFixed(0)} ms for all 500, the slowest ${worst.toFixed(2)} ms`);
  if (Deno.env.get("TEXT_SPEED")) console.log(`whole ${whole.toFixed(3)} ms · a frame ${mid.toFixed(3)} ms · 500 frames ${all.toFixed(1)} ms · slowest ${worst.toFixed(2)} ms · ${md(text).length} characters of markup`);
});

Deno.test("a time of day is written as this device's clock writes it: no leading zero before AM or PM, two digits on a clock of 24 hours (the chat's hunt)", () => {
  const early = new Date(2026, 10, 22, 4, 7).getTime(), twelve = /[AP]M|[ap]\.?m\.?/.test(new Date(early).toLocaleTimeString([], { hour: "numeric" }));
  assert(!/^0\d:\d\d\s?[AP]M/i.test(hhmm(early)) && hhmm(early).includes("07"), hhmm(early));
  assert(twelve ? hhmm(early).startsWith("4:07") : hhmm(early).startsWith("04:07"), `${twelve ? "twelve" : "twenty-four"} hours: ${hhmm(early)}`);
  assert(when(early, early).endsWith(hhmm(early)) && when(early, early).startsWith("Today at "), when(early, early));
});

Deno.test("text: the model's line in the settings says whose trial it is, by the name its deployment gives itself, and who reads what the agent asks it", () => {
  assertEquals(modelLine({ trial: { by: "the lab", tokens: 1000000 } }, "Cora"), "The lab's trial model includes 1,000,000 tokens per day. The lab can read requests Cora sends, including messages and file contents. Cora can help you connect your own model.");
  // (a name that ends in s, as a company's often does, is written as a person writes it: Example Labs', never Labs's)
  const labs = modelLine({ trial: { by: "Example Labs", tokens: 5, ends: Date.UTC(2026, 11, 22) } }, "Cora", Date.UTC(2026, 11, 1));
  assert(labs.startsWith("Example Labs' trial model includes 5 tokens per day until ") && labs.includes("Example Labs can read requests Cora sends") && !labs.includes("Labs's"), labs);
  // (a lowercase brand stays lowercase: never capitalized to Examplelabs')
  const lower = modelLine({ trial: { by: "examplelabs", tokens: 5 } }, "Cora");
  assert(lower.startsWith("examplelabs' trial model includes 5 tokens per day. ") && lower.includes("examplelabs can read requests Cora sends"), lower);
  // (one that ended: said so, and that it does not renew, and how Cora goes on)
  const ended = modelLine({ trial: { by: "the lab", tokens: 5, ends: Date.UTC(2026, 11, 22) } }, "Cora", Date.UTC(2026, 11, 23));
  assert(ended.startsWith("The lab's trial ended on ") && ended.includes("It does not renew") && ended.includes("Connect a model for Cora to continue"), ended);
  assertEquals(modelLine({ own: "api.example" }, "Cora"), "Cora uses a model at api.example. The server operator can read requests Cora sends, including messages and file contents.");
  assertEquals(modelLine({ own: "127.0.0.1:18888", name: "qwen3-8b" }, "Cora"), "Cora uses qwen3-8b at 127.0.0.1:18888. The server operator can read requests Cora sends, including messages and file contents.");
  assertEquals([hostOf("http://192.168.1.20:8000/v1"), hostOf("not an address")], ["192.168.1.20:8000", "not an address"]);
  // the door's whole word of a model the person set (SPEC §18): its address in full, where it is, its key, who set it and when
  const set = { n: 2, by: "A".repeat(22), at: Date.UTC(2026, 10, 23, 12) }, day = new Date(set.at).toLocaleDateString([], { day: "numeric", month: "short" });
  assertEquals(
    modelLine({ own: "http://192.168.1.20:8000/v1", name: "large", as: "192.168.1.20", set }, "Cora", 0, "on the laptop"),
    `Cora uses large at http://192.168.1.20:8000/v1 (on Io's local network at 192.168.1.20). No API key is sent. The server operator can read requests Cora sends, including messages and file contents. Selected ${day} on the laptop.`,
  );
  assert(modelLine({ own: "https://api.example/v1", name: "m", as: "public", key: "kept", secret: "OPENROUTER_KEY", set }, "Cora").includes("at https://api.example/v1 (a provider on the internet). The API key comes from the saved secret OPENROUTER_KEY."));
  assert(modelLine({ own: "http://127.0.0.1:8000/v1", as: "127.0.0.1", key: "kept", set }, "Cora", 0, "on the computer running Io (io model)").includes("(on the computer running Io). Io uses a saved API key.") && modelLine({ own: "http://127.0.0.1:8000/v1", key: "given" }, "Cora").includes("The API key was provided on the computer running Io."));
  const missing = modelLine({ own: "https://api.example/v1", name: "m", as: "public", key: "missing", set }, "Cora");
  assert(missing.includes("Io no longer has the API key. Enter it again so Cora can use this model.") && !missing.includes("Io uses a saved API key"), missing);
  assert(modelLine({ trial: { by: "the lab", tokens: 5 }, set }, "Cora", 0, "on this device").endsWith(`Selected ${day} on this device.`));
  assertEquals(modelLine({ set }, "Cora"), `The trial model is no longer available. Connect a model for Cora to continue. Selected ${day} on one of your devices.`);
  assert(modelLine({ own: "http://[::1]:8000/v1", as: "::1", name: "Change" }, "Cora").includes("Change at http://[::1]:8000/v1 (on the computer running Io)"));
});
