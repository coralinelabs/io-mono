// Io started by itself after a restart of the computer, or not (SPEC §14): the runbook's `autostart on|off` and
// `uninstall` (demo/box.sh), run as the installed `io` runs them, with stand-ins for systemctl, loginctl, launchctl and crontab
// first on the PATH (they note what they are asked, and change nothing of this computer's).
import { assert, assertEquals } from "./assert.ts";

const repo = decodeURIComponent(new URL("..", import.meta.url).pathname).replace(/\/$/, "");
const STANDINS = {
  uname: 'echo "${TEST_OS:-Linux}"',
  launchctl: 'echo "launchctl $*" >> "$LOG"',
  // the person's systemd answers where the test says it is there; whatever else it is asked it notes, and takes
  systemctl: 'echo "systemctl $*" >> "$LOG"\ncase "$*" in *show-environment*) [ "$SYSTEMD" = yes ] ;; *) [ "$SYSTEMD" = yes ] ;; esac',
  loginctl: 'echo "loginctl $*" >> "$LOG"\ncase "$1" in show-user) echo "$LINGER" ;; enable-linger) [ "$MAY" = yes ] ;; esac',
  crontab: 'echo "crontab $*" >> "$LOG"\n[ "$CRON" = yes ] || exit 1\ncase "$1" in -l) cat "$TAB" 2> /dev/null ;; -) cat > "$TAB.new" && mv "$TAB.new" "$TAB" ;; esac',
};

async function world() {
  const dir = await Deno.makeTempDir({ prefix: "io-auto-" }), bin = `${dir}/bin`, home = `${dir}/home`, box = `${home}/.io`;
  await Deno.mkdir(bin, { recursive: true });
  await Deno.mkdir(`${box}/m`, { recursive: true });
  for (const [name, body] of Object.entries(STANDINS)) await Deno.writeTextFile(`${bin}/${name}`, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  const run = async (args: string[], env: Record<string, string>) => {
    const out = await new Deno.Command("/bin/sh", {
      args: [`${repo}/demo/box.sh`, ...args],
      clearEnv: true,
      env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`, DENO: Deno.execPath(), LOG: `${dir}/log`, TAB: `${dir}/tab`, ...env },
      stdout: "piped",
      stderr: "piped",
    }).output();
    return new TextDecoder().decode(out.stdout) + new TextDecoder().decode(out.stderr);
  };
  const log = () => Deno.readTextFile(`${dir}/log`).catch(() => "");
  const read = (p: string) => Deno.readTextFile(p).catch(() => undefined);
  return { dir, home, box, run, log, read, unit: `${home}/.config/systemd/user/io.service`, end: () => Deno.remove(dir, { recursive: true }) };
}

Deno.test("autostart: with the person's systemd, a user unit that runs the runbook, with lingering turned on where it was off, and off again only then", async () => {
  const w = await world();
  try {
    const on = await w.run(["autostart", w.box, "on"], { SYSTEMD: "yes", LINGER: "no", MAY: "yes" });
    assert(on.includes("Io starts by itself after a restart of the computer (systemd linger"), on);
    const unit = (await w.read(w.unit))!;
    assert(unit.includes(`ExecStart=/bin/sh "${repo}/demo/box.sh" start "${w.box}"`) && unit.includes("WantedBy=default.target") && unit.includes("Type=oneshot"), unit);
    assertEquals(await w.read(`${w.box}/autostart`), "systemd linger\n");
    const asked = await w.log();
    assert(asked.includes("loginctl enable-linger") && asked.includes("systemctl --user daemon-reload") && asked.includes("systemctl --user enable io.service"), asked);
    // (asked again, it changes nothing: it is on)
    assert((await w.run(["autostart", w.box, "on"], { SYSTEMD: "yes", LINGER: "yes", MAY: "yes" })).includes("already"));
    const off = await w.run(["autostart", w.box, "off"], { SYSTEMD: "yes" });
    assert(off.includes("does not start by itself any more"), off);
    assertEquals([await w.read(w.unit), await w.read(`${w.box}/autostart`)], [undefined, undefined]);
    assert((await w.log()).includes("loginctl disable-linger") && (await w.log()).includes("systemctl --user disable io.service"));
    // lingering that was on before is left on
    await Deno.remove(`${w.dir}/log`);
    await w.run(["autostart", w.box, "on"], { SYSTEMD: "yes", LINGER: "yes", MAY: "yes" });
    assertEquals(await w.read(`${w.box}/autostart`), "systemd\n");
    await w.run(["autostart", w.box, "off"], { SYSTEMD: "yes" });
    assert(!(await w.log()).includes("linger "), await w.log());
  } finally {
    await w.end();
  }
});

Deno.test("autostart: an Io that runs as it is turned on (the installer started it) is handed to the unit: stopped, and started by it, so that its stop and restart reach it", async () => {
  const w = await world();
  // (a door of this box's, as the runbook tells one: a process that names the box's folder after --dir)
  const door = new Deno.Command("/bin/sh", { args: ["-c", "while :; do sleep 0.2; done", "door", "--dir", `${w.box}/m`], stdout: "null", stderr: "null" }).spawn();
  try {
    await Deno.writeTextFile(`${w.box}/door.pid`, `${door.pid}\n`);
    const on = await w.run(["autostart", w.box, "on"], { SYSTEMD: "yes", LINGER: "yes", MAY: "yes" });
    assert(on.includes("Io was started again, by its unit"), on);
    assertEquals((await door.status).signal, "SIGTERM");
    const asked = await w.log();
    assert(asked.indexOf("systemctl --user enable io.service") < asked.indexOf("systemctl --user start io.service"), asked);
    // (one that does not run is not started by it)
    await w.run(["autostart", w.box, "off"], { SYSTEMD: "yes" });
    await Deno.remove(`${w.dir}/log`);
    const again = await w.run(["autostart", w.box, "on"], { SYSTEMD: "yes", LINGER: "yes", MAY: "yes" });
    assert(!again.includes("started again") && !(await w.log()).includes("--user start"), again);
  } finally {
    try {
      door.kill();
    } catch { /* it has ended */ }
    await w.end();
  }
});

Deno.test("autostart: where the person has no systemd, a line of their crontab, taken out again with nothing else of it; where there is neither, it says so and keeps nothing", async () => {
  const w = await world();
  try {
    await Deno.writeTextFile(`${w.dir}/tab`, "0 3 * * * their-own-job\n");
    const on = await w.run(["autostart", w.box, "on"], { SYSTEMD: "no", CRON: "yes" });
    assert(on.includes("(cron;"), on);
    const tab = (await w.read(`${w.dir}/tab`))!;
    // (with the runtime Io was installed with, as the unit has it: cron's PATH has none)
    const line = `@reboot DENO="${Deno.execPath()}" DENO_DIR="${w.box}/deno-cache" /bin/sh "${repo}/demo/box.sh" start "${w.box}" # io autostart ${w.box}`;
    assert(tab.startsWith("0 3 * * * their-own-job\n") && tab.includes(line), tab);
    await w.run(["autostart", w.box, "off"], { SYSTEMD: "no", CRON: "yes" });
    assertEquals(await w.read(`${w.dir}/tab`), "0 3 * * * their-own-job\n");
    const neither = await w.run(["autostart", w.box, "on"], { SYSTEMD: "no", CRON: "no" });
    assert(neither.includes("did not take the line") && await w.read(`${w.box}/autostart`) === undefined, neither);
  } finally {
    await w.end();
  }
});

Deno.test("autostart: uninstall stops Io, undoes its start by itself, and says what is left and how it goes, removing none of it", async () => {
  const w = await world();
  try {
    // (as Io writes it: src/main.ts, JSON with a space of indent, and one after each colon)
    await Deno.writeTextFile(`${w.box}/m/setup.json`, JSON.stringify({ name: "mara", setup: "", names: "https://io.example/relay" }, null, 1));
    await w.run(["autostart", w.box, "on"], { SYSTEMD: "yes", LINGER: "no", MAY: "yes" });
    const said = await w.run(["uninstall", w.box], { SYSTEMD: "yes" });
    assert(said.includes("Io is stopped, and does not start by itself any more") && said.includes(`rm -rf '${w.box}'`) && said.includes("io name release mara"), said);
    assertEquals([await w.read(w.unit), await w.read(`${w.box}/autostart`)], [undefined, undefined]);
    assert((await Deno.stat(`${w.box}/m/setup.json`)).isFile, "the workspace stays");
  } finally {
    await w.end();
  }
});


Deno.test("autostart: simulated Darwin loads and unloads only the temporary LaunchAgent", async () => {
  const w = await world();
  try {
    const env = { SYSTEMD: "no", TEST_OS: "Darwin" };
    const plist = w.home + "/Library/LaunchAgents/local.io.box.plist";
    await w.run(["autostart", w.box, "on"], env);
    assertEquals(await w.read(w.box + "/autostart"), "launchd\n");
    assert((await w.read(plist))?.includes(w.box));
    await w.run(["autostart", w.box, "off"], env);
    assertEquals(await w.read(plist), undefined);
    assertEquals((await w.log()).split("\n").filter((line) => line.startsWith("launchctl ")), [
      "launchctl load -w " + plist, "launchctl unload -w " + plist,
    ]);
  } finally {
    await w.end();
  }
});
