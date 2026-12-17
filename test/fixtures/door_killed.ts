// Run by door_test.ts: a door that starts a script and is then ended outright, with no chance to stop anything.
import { exportSecret } from "../../src/core/keys.ts";
import { doorWorld } from "../doorworld.ts";

const [dir, marker] = Deno.args;
const w = await doorWorld(dir);
const req = await w.ask(`sleep 2; touch ${marker}`);
await w.decide(req.hash, true);
await w.door.run(req.hash);
await new Promise((r) => setTimeout(r, 400)); // (the script's group is on record by now)
// what the next door needs to find its way: the box, its key, the request
await Deno.writeTextFile(`${dir}/world.json`, JSON.stringify({ box: w.box.id, request: req.hash, root: await exportSecret(w.box.root) }));
console.log("running");
Deno.kill(Deno.pid, "SIGKILL");
