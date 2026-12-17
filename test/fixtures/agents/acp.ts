// deno-lint-ignore-file no-explicit-any -- what the other side of the protocol sends, shapes as the protocol documents them
// A stand-in ACP agent, for the tests and the demo (SPEC §13): it speaks the Agent Client Protocol on its input and
// output, as an agent's own ACP mode does, and makes sessions it can take up again (`session/load`, saying first what
// was said in it, as an agent that loads one does). On a prompt it does what the task's first word says:
//   hang    a step, and then nothing until it is told to cancel; then it ends its turn as cancelled
//   deaf    a step, and then nothing, whatever it is told
//   flood   a line without end
//   crash   it ends in the middle of its turn
//   short   as any other, but its turn ends as cut short (its model's limit for one answer)
//   (any other) it says a word, reads a file (a step), asks to be allowed to write one and writes it where it works
//           (a step), says something of a kind no client knows, asks the client for what Io does not offer, and
//           answers who it is and what it was asked
// It imports nothing: the workspace's runtime runs it as it is.
const enc = new TextEncoder(), dec = new TextDecoder();
const out = (m: unknown) => {
  const bytes = enc.encode(`${JSON.stringify(m)}\n`);
  for (let at = 0; at < bytes.length;) at += Deno.stdout.writeSync(bytes.subarray(at));
};
const user = Deno.env.get("USER") ?? "?";
let n = 1000, made = 0, cancel: (() => void) | undefined;
const asked = new Map<number, (r: unknown) => void>();
const ask = (method: string, params: unknown) =>
  new Promise<any>((resolve) => {
    const id = ++n;
    asked.set(id, resolve);
    out({ jsonrpc: "2.0", id, method, params });
  });
const say = (sessionId: string, update: Record<string, unknown>) => out({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
const words = (sessionId: string, text: string) => say(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
const loaded = new Set<string>();

async function prompt(id: unknown, p: any): Promise<void> {
  const sid = String(p?.sessionId), task = String(p?.prompt?.[0]?.text ?? ""), first = task.split(/\s/)[0];
  if (first === "flood") for (const x = enc.encode("x".repeat(65536));;) Deno.stdout.writeSync(x);
  words(sid, "Let me look first.");
  say(sid, { sessionUpdate: "tool_call", toolCallId: "t1", title: "Read notes.txt", kind: "read", status: "pending", locations: [{ path: `${Deno.cwd()}/notes.txt` }] });
  if (first === "hang" || first === "deaf") {
    await new Promise<void>((done) => cancel = first === "hang" ? done : () => {});
    return out({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
  }
  if (first === "crash") Deno.exit(3);
  say(sid, { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" });
  const allowed = await ask("session/request_permission", {
    sessionId: sid,
    toolCall: { toolCallId: "t2", title: "Write note.txt", kind: "edit" },
    options: [{ optionId: "no", name: "Reject", kind: "reject_once" }, { optionId: "yes", name: "Allow", kind: "allow_once" }],
  });
  if (allowed?.outcome?.optionId !== "yes") {
    words(sid, "I was not allowed to write.");
    return out({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
  }
  say(sid, { sessionUpdate: "tool_call", toolCallId: "t2", title: "Write note.txt", kind: "edit", status: "in_progress", locations: [{ path: `${Deno.cwd()}/note.txt` }] });
  Deno.writeTextFileSync("note.txt", `${user}\n`);
  say(sid, { sessionUpdate: "tool_call_update", toolCallId: "t2", status: "completed" });
  say(sid, { sessionUpdate: "something_new", value: 1 });
  const read = await ask("fs/read_text_file", { sessionId: sid, path: "/etc/hostname" });
  words(sid, `I am ${user}, on: ${task}`);
  if (loaded.has(sid)) words(sid, ` (going on with ${sid})`);
  if (read?.code !== -32601) words(sid, " (and the client read a file for me)");
  out({ jsonrpc: "2.0", id, result: { stopReason: first === "short" ? "max_tokens" : "end_turn" } });
}

console.log("a stand-in ACP agent: not a message of the protocol, and passed over");
let buf = "";
for await (const chunk of Deno.stdin.readable) {
  buf += dec.decode(chunk, { stream: true });
  for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
    const text = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    let m: any;
    try {
      m = JSON.parse(text);
    } catch {
      continue;
    }
    if (m.method === undefined && asked.has(m.id)) {
      asked.get(m.id)!(m.result ?? m.error);
      asked.delete(m.id);
    } else if (m.method === "initialize") out({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] } });
    else if (m.method === "session/new") out({ jsonrpc: "2.0", id: m.id, result: { sessionId: `acp-${++made}` } });
    else if (m.method === "session/load") {
      const sid = String(m.params?.sessionId);
      if (!sid.startsWith("acp-")) out({ jsonrpc: "2.0", id: m.id, error: { code: -32002, message: "there is no such session" } });
      else {
        loaded.add(sid);
        words(sid, "Words of before, said again while it loads.");
        out({ jsonrpc: "2.0", id: m.id, result: {} });
      }
    } else if (m.method === "session/prompt") void prompt(m.id, m.params);
    else if (m.method === "session/cancel") cancel?.();
    else if (m.id !== undefined) out({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "not offered" } });
  }
}
