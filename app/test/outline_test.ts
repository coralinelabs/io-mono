import { assertEquals } from "../../test/assert.ts";
import { outlineEntries } from "../src/outline.ts";

const block = (tagName: string, textContent: string) => ({ tagName, textContent });

Deno.test("Markdown outline needs two named sections and ignores body and sample text", () => {
  assertEquals(outlineEntries([]), []);
  assertEquals(
    outlineEntries([
      block("H1", "Field notes"),
      block("H2", "   "),
      block("P", "# paragraph"),
      block("BLOCKQUOTE", "Quoted heading"),
      block("PRE", "## code"),
      block("H10", "unrecognized"),
    ]),
    [],
  );
});

Deno.test("Markdown outline retains distinct targets, reading order and inert heading text", () => {
  const one = block("H1", "  水位\t\n记录  ");
  const two = block("H3", "Уровень <img>");
  const three = block("H3", "Уровень <img>");
  const entries = outlineEntries([one, block("P", "Text"), two, three]);
  assertEquals(entries.map((e) => e.label), [
    "1 · 水位 记录",
    "\u2002\u20022 · Уровень <img>",
    "\u2002\u20023 · Уровень <img>",
  ]);
  assertEquals(entries[1].heading === two && entries[2].heading === three, true);
});

Deno.test("Markdown outline bounds long labels without splitting Unicode code points or shortening the document", () => {
  const title = "🌊".repeat(120);
  const entries = outlineEntries([block("H1", "Sea"), block("H2", title)]);
  assertEquals(entries[1].label, "\u20022 · " + "🌊".repeat(99) + "…");
  assertEquals(entries[1].heading.textContent, title);
});
