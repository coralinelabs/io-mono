// Runs a recipe's install step inside a sandbox folder ahead of time (downloads take minutes; the door's start
// should not). Usage: deno run -A demo/install-in-sandbox.ts <sandbox dir> <recipe>
import { readRecipe, recipeFiles } from "../src/door/recipe.ts";
import { Bwrap, Net } from "../src/door/sandbox.ts";
import { Gateway, resolver } from "../src/net/gateway.ts";

const [dir, recipe] = Deno.args;
const tool = (name: string) => new URL(`../tools/${name}`, import.meta.url).pathname;
// As everything the door starts in a sandbox: under the launcher, in a network of the sandbox's own. What is
// installed here is fetched from the net, through a gateway like the door's (this one runs here, for this once).
const run = await Deno.makeTempDir({ prefix: "io-i-" });
const mine = new Set(Deno.networkInterfaces().filter((i) => i.family === "IPv4").map((i) => i.address));
const gateway = new Gateway({ own: mine, names: resolver(await Deno.readTextFile("/etc/resolv.conf").catch(() => "")), log: (line) => console.error(line) });
gateway.serve(`${run}/gateway.sock`, "install");
const net = new Net(run, { net: tool("io-net"), scope: tool("io-scope") });
await net.start();
// (the recipe as the door runs one: read once, shown to the sandbox as a file of its own, read-only, and run by its path)
await Deno.writeFile(`${run}/harness.sh`, (await readRecipe(recipe)).bytes, { mode: 0o600 });
const programs = { "harness.sh": `${run}/harness.sh`, deno: Deno.execPath(), ...recipeFiles() };
const sb = new Bwrap(dir, Object.entries(programs).map(([name, host]) => ({ host, inside: `/opt/io/${name}` })), tool("io-scope"), net);
await sb.prepare();
const child = sb.spawn(["sh", "/opt/io/harness.sh"], { env: { INSTALL_ONLY: "1" }, stdout: "piped" });
const out = await child.output();
console.log(new TextDecoder().decode(out.stdout) + new TextDecoder().decode(out.stderr));
net.stop();
await gateway.close();
await Deno.remove(run, { recursive: true }).catch(() => {});
Deno.exit(out.code);
