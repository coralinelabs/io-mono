// Run by test/model_test.ts inside a mount namespace whose /etc/hosts is the test's own, with a network of its own
// (a loopback and nothing else): a gateway that asks the computer's own name service, as it does in its container,
// and what it finds, judges and pins for names that only that hosts file answers. Prints one line of JSON.
//   deno run -A test/fixtures/gateway_names.ts <a folder to work in>
import { Gateway, INSIDE } from "../../src/net/gateway.ts";

const [dir] = Deno.args, WORD = "BwcHBwcHBwcHBwcHBwcHBw", text = new TextDecoder(), bytes = new TextEncoder();
const heard: string[] = [];
const answer = (at: string) => (req: Request) => {
  heard.push(`${at} ${new URL(req.url).pathname}`);
  return new URL(req.url).pathname.endsWith("/models") ? Response.json({ data: [{ id: `model-on-${at}` }] }) : new Response(`an answer from ${at}`);
};
const four = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen: () => {} }, answer("127.0.0.1")), port = four.addr.port;
let six: Deno.HttpServer | undefined;
try {
  six = Deno.serve({ hostname: "::1", port, onListen: () => {} }, answer("::1"));
} catch { /* a computer without IPv6 on its loopback */ }
const gateway = new Gateway({ private: dir, words: [WORD], log: () => {} });
await gateway.start();
gateway.serve(`${dir}/gateway.sock`, "sandbox");
const ask = async (path: string) => {
  const conn = await Deno.connect({ transport: "unix", path: `${dir}/gateway.sock` }), ok = new Uint8Array(3);
  await conn.write(bytes.encode(`tcp ${INSIDE.gateway} 80\n`));
  await conn.read(ok);
  await conn.write(bytes.encode(`GET ${path} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${WORD}\r\nConnection: close\r\n\r\n`));
  let got = "";
  const piece = new Uint8Array(65536);
  for (let n = await conn.read(piece).catch(() => null); n !== null; n = await conn.read(piece).catch(() => null)) got += text.decode(piece.subarray(0, n));
  conn.close();
  const body = got.slice(got.indexOf("\r\n\r\n") + 4), chunk = /^[0-9a-f]+\r\n([^]*?)\r\n0\r\n\r\n$/.exec(body);
  return { status: +got.slice(9, 12), says: chunk ? chunk[1] : body };
};
const out: Record<string, unknown> = { six: !!six };
const url = (name: string) => `http://${name}:${port}/v1`;
// what a look finds for each name: where it leads, as the hosts file says
out.studio = await gateway.probe({ url: url("studio.local") });
out.sixOnly = six ? await gateway.probe({ url: url("six.hosts.test") }) : undefined;
out.nowhere = await gateway.probe({ url: url("nowhere.hosts.test") });
// the choice made of it, pinned to what was found: asked there
await gateway.point({ url: url("studio.local"), as: "127.0.0.1" });
out.pinned = await ask("/v1/chat/completions");
if (six) {
  await gateway.point({ url: url("six.hosts.test"), as: "::1" });
  out.pinnedSix = await ask("/v1/chat/completions");
}
// the same name stated as a provider on the internet: what the name service says is judged, and this is not public
await gateway.point({ url: url("studio.local"), as: "public" });
out.asPublic = await ask("/v1/chat/completions");
// a name with an address on a network and one on the internet: the public one is the only one dialed for a public
// choice (here it is not reached: this network has a loopback and nothing else)
await gateway.point({ url: url("both.hosts.test"), as: "public" });
out.both = await ask("/v1/chat/completions");
out.heard = heard;
console.log(JSON.stringify(out));
await gateway.close();
await four.shutdown();
await six?.shutdown();
