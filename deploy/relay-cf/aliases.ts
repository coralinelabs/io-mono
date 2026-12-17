// Resolve the exact Deno graph for both the deployed relay and its local workerd test.
// Wrangler needs filesystem paths even for packages imported by other npm packages.
const modules: Record<string, string[]> = {
  "@noble/hashes": ["sha3", "sha2", "hmac", "hkdf", "utils"],
  "@noble/ciphers": ["chacha", "aes"],
  "@noble/curves": ["utils", "abstract/fft"],
  "@noble/post-quantum": ["ml-dsa", "ml-kem", "slh-dsa"],
};

export async function relayAliases(): Promise<string> {
  const cwd = new URL("../../", import.meta.url);
  const result = await new Deno.Command(Deno.execPath(), {
    cwd,
    args: ["info", "--json", "--frozen", "--config", "deno.json", "--lock=deno.lock", "src/relay/relay.ts"],
    stderr: "inherit",
  }).output();
  if (!result.success) throw new Error("Could not resolve the locked relay dependencies");
  const { npmPackages } = JSON.parse(new TextDecoder().decode(result.stdout)) as {
    npmPackages: Record<string, { name: string; localPath: string }>;
  };
  const { npm } = JSON.parse(await Deno.readTextFile(new URL("deno.lock", cwd)));
  const lines = ["", "[alias]"];
  for (const [name, files] of Object.entries(modules)) {
    const found = Object.entries(npmPackages).filter(([, pkg]) => pkg.name === name);
    if (found.length !== 1 || !npm[found[0][0]]?.integrity?.startsWith("sha512-")) {
      throw new Error("Expected one locked package for " + name);
    }
    for (const file of files) {
      const path = found[0][1].localPath + "/" + file + ".js";
      if (!(await Deno.stat(path)).isFile) throw new Error("Missing relay module " + path);
      lines.push(JSON.stringify(name + "/" + file + ".js") + " = " + JSON.stringify(path));
    }
  }
  return lines.join("\n") + "\n";
}

if (import.meta.main) console.log((await relayAliases()).trimEnd());
