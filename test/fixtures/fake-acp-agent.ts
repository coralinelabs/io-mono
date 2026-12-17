// A stand-in ACP agent for tests: initialize, session/new (remembers the MCP servers it was given), session/prompt
// (streams two chunks and a tool call, asks permission once, then ends the turn), session/cancel.
const out = (o: unknown) => Deno.stdout.write(new TextEncoder().encode(JSON.stringify(o) + "\n"));
const sessions = new Map<string, { agent: string }>();
const waiting = new Map<number, (r: unknown) => void>();
let n = 0, ask = 900;
async function prompt(m: { id: number; params: { sessionId: string; prompt: { text: string }[] } }) {
  const sid = m.params.sessionId, text = m.params.prompt[0].text;
  const update = (u: unknown, sessionId = sid) =>
    out({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: u } });
  // "spoof": also speak under a session Io never made (a client must not take it for the lead)
  if (text === "spoof") {
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "SPOOF" } }, "s999");
  }
  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "heard: " } });
  update({ sessionUpdate: "tool_call", toolCallId: "t1", title: "ls /work", kind: "execute", status: "pending" });
  const id = ++ask;
  const granted = await new Promise<unknown>((r) => {
    waiting.set(id, r);
    out({
      jsonrpc: "2.0",
      id,
      method: "session/request_permission",
      params: {
        sessionId: sid,
        toolCall: { toolCallId: "t1" },
        options: [{ optionId: "no", kind: "reject_once" }, { optionId: "yes", kind: "allow_once" }],
      },
    });
  }) as { outcome: { optionId?: string } };
  update({
    sessionUpdate: "agent_message_chunk",
    content: {
      type: "text",
      text: `${text} (tool as ${sessions.get(sid)!.agent}, permission ${granted.outcome.optionId})`,
    },
  });
  out({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
}

let buf = "";
for await (const chunk of Deno.stdin.readable.pipeThrough(new TextDecoderStream())) {
  buf += chunk;
  for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
    const m = JSON.parse(buf.slice(0, nl));
    buf = buf.slice(nl + 1);
    if (m.id !== undefined && !m.method) {
      waiting.get(m.id)?.(m.result);
      continue;
    }
    if (m.method === "initialize") {
      out({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    } else if (m.method === "session/new") {
      const sid = `s${++n}`;
      const io = m.params.mcpServers.find((s: { name: string }) => s.name === "io");
      const agent = io ? io.env.find((e: { name: string }) => e.name === "IO_AGENT").value : "no host tool";
      sessions.set(sid, { agent });
      out({ jsonrpc: "2.0", id: m.id, result: { sessionId: sid } });
    } else if (m.method === "session/prompt") void prompt(m); // never block reading: the permission answer comes in here
  }
}
