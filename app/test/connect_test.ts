import { assert, assertEquals } from "../../test/assert.ts";
import { extractBrowserRequests, formatInspect } from "../../src/connect_cli.ts";
import { BROWSER_REQUEST_MOST } from "../../src/core/connect.ts";
import { SAY_MAX } from "../../src/core/wire.ts";
import { typed } from "../src/chat.ts";
import { browserCommand, browserHandoff, connectionSample, handoffInstruction } from "../src/connect.ts";
import { esc, hasLetNote } from "../src/text.ts";

Deno.test("reading the connection preview shows the real instructions without issuing an enrollment request", () => {
  for (const method of ["agent", "terminal"] as const) {
    const text = connectionSample(method);
    assert(text.endsWith("\n…\nIO_REQUEST"));
    assert(!text.includes("io-connect1.") && !text.includes("--approve"));
    assertEquals(text.replace("\n…\n", "\nio-connect1.example\n"), browserHandoff("io-connect1.example", method));
  }
});

Deno.test("only a completed copy leads with Paste and each method identifies its destination", () => {
  for (const method of ["agent", "terminal"] as const) {
    assert(handoffInstruction(method, "copying").startsWith("Copying"));
    assert(handoffInstruction(method, "manual").startsWith("Copy and paste"));
    assert(handoffInstruction(method, "copied").startsWith("Paste"));
    assert(!/paste|copied/i.test(handoffInstruction(method, "resumed")));
    for (const state of ["copied", "manual"] as const) {
      const line = handoffInstruction(method, state);
      assertEquals(line.includes("Run once"), method === "agent");
      assertEquals(line.includes("Terminal"), method === "terminal");
    }
  }
});

Deno.test("both handoffs carry one identical request bounded for Terminal, chat and host inspection", () => {
  for (const length of [23_300, BROWSER_REQUEST_MOST]) {
    const request = "io-connect1.".padEnd(length, "X-7_");
    const command = browserHandoff(request, "terminal");
    const lines = command.split("\n");
    assertEquals(lines.shift(), "~/.io/bin/io connect <<'IO_REQUEST'");
    assertEquals(lines.pop(), "IO_REQUEST");
    assertEquals(lines.join(""), request);
    assert(lines.every((line) => line.length <= 512 && line !== "IO_REQUEST"));
    const prompt = browserHandoff(request, "agent");
    assert(prompt.endsWith("\n\n" + command));
    assert(new TextEncoder().encode(prompt).length < SAY_MAX);
    for (const text of [prompt, command]) {
      assertEquals(extractBrowserRequests(text), [request]);
      assert(!hasLetNote(text) && !text.includes("--approve"));
    }
  }
  assert(hasLetNote("io-let5.private"));
});

Deno.test("the agent gets a read-only first step and must wait for the person and the host’s check code", () => {
  const prompt = browserHandoff("io-connect1.example", "agent");
  for (const words of ["without a TTY", "8 KB", "complete heredoc", "Copy command in Terminal", "Run once",
    "timed script access", "workspace, browser and whole check code", "explicit confirmation", "same heredoc"]) {
    assert(prompt.includes(words), words);
  }
  assert(!/--inspect|empty stdin/.test(prompt));
  assert(prompt.indexOf("explicit confirmation") < prompt.indexOf("approval flag"));
  assert(!/--approve|[0-9A-Z]{5}-[0-9A-Z]{5}|\bsudo\b/.test(prompt));
  // The agent must get the actual approval switch and code from the host's review.
  const code = "3TMHV-ZBWSG-0WF5S-V7SYM";
  assert(formatInspect("studio", "Browser", code).includes(`--approve ${code}`));
});

Deno.test("command generation rejects raw notes, shell syntax, oversized requests and standalone delimiters", () => {
  for (const value of ["io-let5.abc", "", "io-connect1.", "io-connect1.X\n", "io-connect1.X\nIO_REQUEST\ny",
    "io-connect1.\rX", "io-connect1.$()", "io-connect1.\u0060id\u0060", "io-connect1.x;id",
    "io-connect1.".padEnd(BROWSER_REQUEST_MOST + 1, "z"), "io-connect1.".padEnd(512, "x") + "IO_REQUEST"]) {
    let rejected = false;
    try { browserCommand(value); } catch { rejected = true; }
    assert(rejected);
  }
});

Deno.test("the chat view bounds only the exact inspection command, preserving every character and all surrounding text", () => {
  const command = browserCommand("io-connect1." + "a".repeat(23_000));
  const text = "<heading>\n" + command;
  const html = typed(text);
  assert(html.includes('class="browser-command"'));
  assertEquals(html.replace(/<[^>]+>/g, ""), esc(text));
  for (const other of [text + "\ny", text.replace("connect <<", "connect --approve 3TMHV-ZBWSG-0WF5S-V7SYM <<"),
    text.replace("aaa", "x\nIO_REQUEST\ny\n"), text.replace("aaa", "<script>")]) {
    assertEquals(typed(other), `<p dir="auto">${esc(other)}</p>`);
  }
});
