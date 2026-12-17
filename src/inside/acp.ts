// io-inside acp: runs an ACP agent (Agent Client Protocol: newline-delimited JSON-RPC on stdio) inside the sandbox and
// lets the box reach it over the sandbox network. The box daemon cannot start programs; this bridge, started by the
// door's recipe inside the sandbox, can. It is as untrusted as the agent: it only carries messages.
//   deno run --allow-net --allow-run --allow-env acp.ts --host <sandbox ip> --port <p> -- <agent command...>
// It prints `io-acp: http://<host>:<port>/?token=<random>` once listening (the door reads that line).
import { sameToken } from "./env.ts";
import { lines } from "./lines.ts";

const args = Deno.args, dash = args.indexOf("--");
const opt = (name: string, dflt: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && i < (dash < 0 ? args.length : dash) ? args[i + 1] : dflt;
};
const host = opt("host", "127.0.0.1"), port = +opt("port", "3081"), agentArgv = args.slice(dash + 1);
if (dash < 0 || !agentArgv.length) throw new Error("usage: acp.ts [--host H] [--port P] -- <agent command>");
const token = crypto.randomUUID().replaceAll("-", "");
const MAX_LINE = 4 << 20; // larger than any message Io accepts from an agent
// What may wait in this bridge, each way: what the agent has not read yet, what the box has not taken yet.
const MAX_WAITING = 2 * MAX_LINE;

const agent = new Deno.Command(agentArgv[0], {
  args: agentArgv.slice(1),
  stdin: "piped",
  stdout: "piped",
  stderr: "inherit",
}).spawn();
const toAgent = agent.stdin.getWriter();
let client: WebSocket | undefined, waiting = 0;

// agent -> box: one line, one message
(async () => {
  for await (const text of lines(agent.stdout, MAX_LINE)) {
    const line = text.trim();
    // what the box has not taken yet is not read from the agent: it waits in the agent's own pipe, not here
    while (client?.readyState === WebSocket.OPEN && client.bufferedAmount > MAX_WAITING) await new Promise((r) => setTimeout(r, 20));
    if (line && client?.readyState === WebSocket.OPEN) client.send(line);
  }
  console.error("io-acp: the agent exited");
  Deno.exit(1);
})();

Deno.serve({
  hostname: host,
  port,
  onListen: (addr) => console.log(`io-acp: http://${host}:${addr.port}/?token=${token}`),
}, (req) => {
  if (!sameToken(new URL(req.url).searchParams.get("token"), token)) return new Response("no", { status: 401 });
  if (req.headers.get("upgrade") !== "websocket") return new Response("websocket only", { status: 426 });
  const { socket, response } = Deno.upgradeWebSocket(req);
  socket.onopen = () => {
    client?.close(4409, "replaced"); // one box at a time
    client = socket;
  };
  // box -> agent: one message, one line (a message must not smuggle in a second one)
  socket.onmessage = (ev) => {
    if (socket !== client) return; // replaced: what it still had on the way is no longer the box's word
    if (typeof ev.data !== "string" || ev.data.includes("\n")) return socket.close(4400, "one JSON message per frame");
    const bytes = new TextEncoder().encode(ev.data + "\n");
    // an agent that does not read is not written to without end: this box is let go, and tries again later
    if (waiting + bytes.length > MAX_WAITING) return socket.close(4408, "the agent is not taking what it is sent");
    waiting += bytes.length;
    toAgent.write(bytes).then(() => waiting -= bytes.length, () => socket.close());
  };
  return response;
});
