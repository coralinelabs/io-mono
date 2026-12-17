// Run by the model interruption test. Everything is the normal vault write except where the child stops around the actual rename.
import { unb64 } from "../../src/core/bytes.ts";
import { importSecret } from "../../src/core/keys.ts";
import { answerVault } from "../../src/core/vault.ts";
import { Vault } from "../../src/exec/vault.ts";

const [dir, cut] = Deno.args, file = dir + "/vault.json";
const input = JSON.parse(await new Response(Deno.stdin.readable).text());
const root = await importSecret(input.root), device = await importSecret(input.device);
const doorKeyD = unb64(input.doorKeyD), vaultSecretV = unb64(input.vaultSecretV);
const vault = await Vault.open({ path: file, boxId: root.id, root, bootId: unb64(input.bootId) });
const req = await vault.request(device.id, device.party.fp, doorKeyD);
if (req === "open") throw new Error("the test vault should have started locked");
const grant = await answerVault(device, root.pub, doorKeyD, vaultSecretV, req);
if (!grant) throw new Error("the vault offer did not match the device");
await vault.unlock(device.id, device.pub, grant, doorKeyD);
const rename = Deno.rename;
Deno.rename = async (from, to) => {
  if (to === file && cut === "before") Deno.kill(Deno.pid, "SIGKILL");
  await rename(from, to);
  if (to === file && cut === "after") Deno.kill(Deno.pid, "SIGKILL");
};
await vault.setModel(input.choice, input.key);
throw new Error("the child missed the commit point");
