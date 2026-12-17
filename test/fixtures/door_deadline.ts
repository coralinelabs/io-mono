// Run by door_test.ts with the door's own permissions: a script with a one-second deadline, and how it ended.
import { doorWorld, said } from "../doorworld.ts";

const w = await doorWorld(Deno.args[0]);
const req = await w.ask("sleep 2.5; echo late", { timeout: 1 });
await w.decide(req.hash, true);
const r = said((await w.run(req.hash)).result);
console.log(`${r.outcome} ${r.ms} ${JSON.stringify(r.output)}`);
Deno.exit(0);
