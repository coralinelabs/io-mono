import { assert, assertEquals } from "./assert.ts";
import { stepOf } from "../src/box/dsh.ts";
import { Chat, makeEntry, origin, Roster } from "../src/core/log.ts";

Deno.test("dsh tool calls read as steps, with the file they were about", () => {
  const s = (tool: string, args: unknown) => stepOf(tool, JSON.stringify(args));
  assertEquals(s("read", { file_path: "src/pages/workshops.html" }), { text: "Read workshops.html", path: "/work/src/pages/workshops.html" });
  assertEquals(s("edit", { file_path: "/work/site.css", old_string: "a", new_string: "b" }), { text: "Edited site.css", path: "/work/site.css" });
  assertEquals(s("bash", { command: "npm test", description: "Run the tests" }), { text: "Ran npm test" });
  assertEquals(s("bash", { command: "for f in *; do echo $f; done\nls -la", description: "List everything" })?.text, "Ran a command: List everything");
  assertEquals(s("web_search", { queries: ["tile painting class Lisbon"] }), { text: "Searched the web for “tile painting class Lisbon”" });
  assertEquals(s("web_fetch", { url: "https://atelierazul.pt/aulas" }), { text: "Read atelierazul.pt" });
  assertEquals(s("apply_patch", { input: "*** Begin Patch\n*** Update File: a/x.ts\n*** Add File: b/y.ts\n*** End Patch" }), { text: "Edited x.ts, y.ts", path: "/work/a/x.ts" });
  assertEquals(s("mcp__io__host", { command: "lp x.pdf" }), null); // the request is its own card
  assertEquals(stepOf("mystery_tool", "not json"), { text: "Used mystery tool" }); // (words, not an identifier)
  // (the chat's hunt: no raw tool names, and a helper's task reads on in the sentence)
  assertEquals([s("job_output", { job_id: "j1" }), s("wait_agent", { agent_id: "a1" }), s("todo_write", {})], [{ text: "Looked at a command's output" }, { text: "Waited for a helper" }, { text: "Updated the plan" }]);
  assertEquals(s("subagent", { name: "counter", description: "Count files and find largest" }), { text: "Asked counter to count files and find largest" });
  assertEquals(s("subagent", { name: "docs", description: "PDF export of the plan" }), { text: "Asked docs to PDF export of the plan" });
  assertEquals(s("mcp__io__delegate", { agent: "codex", task: "Write fib.py with a test.\nRun it." }), { text: "Handed codex a task: Write fib.py with a test.…" });
  assertEquals(s("mcp__io__delegate", { handle: "0123456789ab" }), { text: "Waited for a task it handed on" });
  assertEquals(s("mcp__computer__desktop", { action: "open", app: "browser", url: "https://atelierazul.pt/aulas" }), { text: "Opened atelierazul.pt" });
  assertEquals(s("mcp__computer__desktop", { action: "type", text: "Mara" }), { text: "Typed “Mara”" });
  assertEquals(s("mcp__computer__desktop", { action: "open", app: "terminal" }), { text: "Opened the terminal" });
  assertEquals(s("mcp__computer__desktop", { action: "look" }), { text: "Looked at the desktop" });
  // the person's own browser, lent: said as theirs
  assertEquals(s("mcp__io__browser", { action: "open", url: "https://library.example.org/loans" }), { text: "Opened library.example.org in your browser" });
  assertEquals(s("mcp__io__browser", { action: "type", n: 4, text: "Mara" }), { text: "Typed “Mara” in your browser" });
  assertEquals([s("mcp__io__browser", { action: "click", n: 7 }), s("mcp__io__browser", { action: "look" }), s("mcp__io__browser", { action: "tabs" })],
    [{ text: "Clicked in your browser" }, { text: "Looked at a page in your browser" }, { text: "Looked at your browser's tabs" }]);
});

Deno.test("an activity's path is one absolute path, or the entry is refused", async () => {
  const box = "AAAAAAAAAAAAAAAAAAAAAA";
  const ok = async (body: unknown) => {
    const chat = await Chat.create(box), roster = await Roster.create(box);
    const e = await makeEntry(await origin(box, "chat"), 0, { kind: "agent", name: "lead" }, JSON.stringify(body));
    try {
      await chat.apply(e, roster);
      return true;
    } catch {
      return false;
    }
  };
  assert(await ok({ type: "activity", text: "Read x", path: "/work/x" }));
  assert(await ok({ type: "activity", text: "Ran npm test" }));
  assert(!await ok({ type: "activity", text: "Read x", path: "x" }));
  assert(!await ok({ type: "activity", text: "Read x", path: "/work/a\nb" }));
  assert(!await ok({ type: "activity", text: "Read x", path: 7 }));
});
