// Homepage abuse-classifier examples. No name, network address, conversation
// history, reply or token is written. Only this dedicated service calls here.
const bytes = new TextEncoder();
const hour = 3600000;
const lifetime = 30 * 24 * hour;
let key: CryptoKey, directory: string;

export async function expire(folder: string, now: number) {
  for await (const f of Deno.readDir(folder)) {
    if (!f.isFile || !/^\d{13}-[a-f0-9-]{36}\.question$/.test(f.name)) continue;
    // Remove in the final hour so the hourly cleanup never runs late.
    if (Number(f.name.slice(0, 13)) + lifetime <= now + hour) {
      try {
        await Deno.remove(folder + "/" + f.name);
      } catch (e) {
        if (!(e instanceof Deno.errors.NotFound)) throw e;
      }
    }
  }
}

export async function startCleanup() {
  const raw = Deno.env.get("IO_QUESTION_KEY") ?? "";
  directory = Deno.env.get("IO_QUESTION_DIR") ?? "";
  if (!/^[a-f0-9]{64}$/.test(raw) || !directory.startsWith("/")) {
    throw new Error("Configure the private question store");
  }
  key = await crypto.subtle.importKey(
    "raw",
    Uint8Array.from(raw.match(/../g)!, (s) => parseInt(s, 16)),
    "AES-GCM",
    false,
    ["encrypt"],
  );
  await Deno.mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await Deno.lstat(directory);
  if (!info.isDirectory || info.mode == null || (info.mode & 0o077)) throw new Error("Question store must be private");
  await expire(directory, Date.now());
  setInterval(() => {
    expire(directory, Date.now()).catch(() => {
      throw new Error("Check the question store cleanup");
    });
  }, hour);
}

export async function recordQuestion(question: string) {
  const file = Date.now() + "-" + crypto.randomUUID() + ".question";
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: bytes.encode(file) },
    key,
    bytes.encode(question),
  );
  const packet = new Uint8Array(iv.length + cipher.byteLength);
  packet.set(iv);
  packet.set(new Uint8Array(cipher), iv.length);
  await Deno.writeFile(directory + "/" + file, packet, { createNew: true, mode: 0o600 });
}

// Independent timer for service maintenance windows. This needs no keys.
if (import.meta.main) {
  const [dir] = Deno.args;
  if (!dir?.startsWith("/") || !(await Deno.lstat(dir)).isDirectory) throw new Error("Expected question directory");
  await expire(dir, Date.now());
}
