import { assert, assertEquals } from "../../test/assert.ts";
import { avatarInitial, foreground, luminance, PAIRS, projectColors } from "../src/icons.ts";
import { changedDesktop, DesktopControl, DesktopTakes, desktopText } from "../src/desktop.ts";
import { containsPath, directoryPage, filePath, locationOf, parentFolder, Transfers, uploadName } from "../src/files.ts";
import { opens, team, unlockRisk } from "../src/model.ts";

Deno.test("agent status counts distinct active helpers only while connected", () => {
  const ready = { name: "lead", state: "idle" } as const;
  const helper = { name: "lead/Research", state: "working" } as const;
  assertEquals(team([], true), { available: false, count: 0 });
  assertEquals(team([ready], true), { available: true, count: 0 });
  assertEquals(team([{ ...ready, state: "working", coming: true }], true), { available: false, count: 0 });
  assertEquals(team([{ ...ready, state: "gone" }], true), { available: false, count: 0 });
  assertEquals(team([ready, helper], false), { available: false, count: 0 });
  const agents = Array.from({ length: 6 }, (_, i) => ({ ...helper, name: "lead/" + i }));
  assertEquals(team([{ ...ready, state: "working" }, ...agents], true), { available: true, count: 6 });
  assertEquals(team([
    ready,
    helper,
    { ...helper },
    { ...helper, name: "Guest" },
    { ...helper, name: "Running soon", coming: true },
    { ...helper, name: "Finished", state: "idle" },
    { ...helper, name: "Left", state: "gone" },
  ], true), { available: true, count: 2 });
});

Deno.test("a full project grid has distinct colors even when names collide", () => {
  const names = ["Field guide", "Research", "Studio", "Weekend photos"];
  const four = projectColors(names);
  assertEquals(new Set(four.values()).size, 4);
  const lots = [...names, ...Array.from({ length: 196 }, (_, n) => "Project " + n)];
  const colors = [...projectColors(lots).values()];
  assertEquals(colors.slice(0, 4), [...four.values()]);
  for (let i = 0; i < colors.length; i++) {
    assert(colors[i] !== colors[i - 1] && colors[i] !== colors[i - 2]);
    if (i % 8 === 7) assertEquals(new Set(colors.slice(i - 7, i + 1)).size, 8);
  }
  assertEquals(projectColors([]).size, 0);
});

Deno.test("Shared keeps its own root and upload destination across project and file navigation", () => {
  const location = (p: string) => locationOf("box", p)!;
  const project = location("/work/A"), shared = location("/shared/");
  assertEquals(location("/shared"), shared);
  assertEquals(filePath(shared), "/shared");
  assertEquals(filePath(parentFolder(shared)), "/work");
  assertEquals(filePath(parentFolder(location("/shared/子/a.md"))), "/shared/子");
  assertEquals(filePath(parentFolder(location("/shared/a.md"))), "/shared");
  assertEquals(filePath(project), "/work/A");
  assert(!containsPath(filePath(project), "/work/A2"));
  assert(containsPath(filePath(project), "/work/A/a.md"));
  assert(containsPath(filePath(project), "/work/A"));
  assert(!containsPath(filePath(project), "/shared/A"));
  for (const invalid of ["/work/../x", "/work//x", "/work/.env", "/shared/.cache/x", "/shared/a\\..", "/work2/A", "/outside"]) {
    assert(!location(invalid) && !opens(invalid));
  }
});

Deno.test("continuations advance across hidden names and stop at the final short page", () => {
  const rows = Array.from({ length: 5000 }, (_, i) => ({ name: String(i), size: i, dir: false }));
  rows[1].name = ".hidden";
  const page = directoryPage({ entries: rows, nextOffset: 5000, truncated: true })!;
  assertEquals(page.nextOffset, 5000);
  assertEquals(page.entries.length, 4999);
  const end = directoryPage({ entries: [{ name: "小林", size: 42, dir: false }], truncated: false }, page)!;
  assertEquals(end.entries.length, 5000);
  assertEquals(end.entries.at(-1)?.name, "小林");
  assertEquals(end.nextOffset, undefined);
  assertEquals(directoryPage({ entries: [], nextOffset: 5000 }, page), undefined);
  assertEquals(directoryPage({ entries: rows, nextOffset: 7000 }), undefined);
  assertEquals(directoryPage(rows)?.truncated, true);
  assertEquals(directoryPage(rows, page), undefined);
  assertEquals(directoryPage([...rows, rows[0]]), undefined);
  assertEquals(directoryPage([null]), undefined);
});

Deno.test("upload paths keep file suffixes after a collision without splitting a Unicode character", () => {
  const short = uploadName("palette.csv", "-abcdef");
  assertEquals(short, "palette-abcdef.csv");
  const long = uploadName("🌊".repeat(100) + ".csv", "-abcdef");
  assert(new TextEncoder().encode(long).length <= 255);
  assert(long.endsWith("-abcdef.csv"));
  assert(!long.includes("\ufffd") && long.isWellFormed());
  assertEquals(uploadName("..\\.hidden"), "_.hidden");
  assertEquals(uploadName("."), "file");
});

Deno.test("a stale operation cannot finish after a switch, reset or retry under the same path", () => {
  const transfers = new Transfers();
  let workspace = "A";
  const start = () => transfers.start("/shared/x", workspace, () => workspace);
  const first = start();
  assert(first.active());
  workspace = "B";
  assert(!first.active());
  const second = start();
  first.finish();
  assert(second.active());
  transfers.cancel();
  assert(!second.active());
  const third = start();
  assert(!second.active() && third.active());
  third.finish();
  assert(!third.active());
});

Deno.test("desktop input needs an explicit current-session acknowledgement", () => {
  const desktop = new DesktopControl();
  const request = desktop.begin();
  assert(!desktop.active(request));
  assert(desktop.finish(request, undefined));
  assertEquals(desktop.state, "refused");
  assert(!desktop.active(request));
  const retry = desktop.begin();
  assert(desktop.reset("disconnected"));
  assert(!desktop.finish(retry, { granted: true }));
  assertEquals(desktop.state, "disconnected");
  const latest = desktop.begin();
  assert(!desktop.finish(retry, { granted: true }));
  assert(desktop.finish(latest, { granted: true }));
  assert(desktop.active(latest));
  assert(desktop.reset());
  assert(!desktop.active(latest));
  const frame = { n: 8, jpeg: "jpeg", w: 1280, h: 720, url: "", title: "" };
  assert(changedDesktop(frame, { ...frame, n: 1 }));
  assert(changedDesktop(frame, { ...frame, jpeg: "", down: "start" }));
  assert(changedDesktop(frame, { ...frame, w: 1000 }));
  assert(!changedDesktop(frame, { ...frame, n: 9 }));
});

Deno.test("queued takes, ordinary frames and late grants cannot give control to a different request", async () => {
  const takes = new DesktopTakes(), desktop = new DesktopControl();
  const client = { screenInput: () => Promise.resolve() };
  const first = takes.take(client);
  takes.cancel();
  assertEquals(await first, { granted: false });
  const epoch = desktop.begin();
  const second = takes.take(client).then((answer) => desktop.finish(epoch, answer));
  const frame = { n: 2, w: 1, h: 1, jpeg: "", title: "granted", url: "" };
  assert(!takes.acknowledge(client, { ...frame, jpeg: "jpeg" }));
  assert(!takes.acknowledge(client, { ...frame, down: "start" }));
  assert(takes.acknowledge(client, { ...frame, n: 1 }));
  assert(takes.acknowledge({ ...client }, frame));
  await Promise.resolve();
  assert(!desktop.active(epoch));
  assert(takes.acknowledge(client, frame));
  assert(await second && desktop.active(epoch));
  const replacement = { ...client };
  const third = takes.take(replacement);
  assert(takes.acknowledge(replacement, { ...frame, n: 1 }));
  assertEquals(await third, { granted: true });
});

Deno.test("desktop paste accepts complete normalized text or sends nothing", () => {
  const exact = "x".repeat(4094) + "🌊";
  assertEquals(desktopText(exact).text, exact);
  assertEquals(desktopText("x" + exact).text, "");
  assertEquals(desktopText("x".repeat(4095) + "\r\n").text.length, 4096);
  assertEquals(desktopText("a\r\nb\rc\n"), { issue: "", text: "a\nb\nc\n", lines: 4 });
  assertEquals(desktopText("你好").text, "你好");
  assertEquals(desktopText("io-claude://pair?relay=x").text, "");
});

Deno.test("device removal counts unlocking descendants and does not infer missing capabilities", () => {
  const devices = [{ id: "old", canUnlock: true }, { id: "child", canUnlock: true }, { id: "new", canUnlock: false }];
  assertEquals(unlockRisk(devices, new Set(["old"])), "safe");
  assertEquals(unlockRisk(devices, new Set(["old", "child"])), "last");
  assertEquals(unlockRisk([{ id: "new" }], new Set(["new"])), "unknown");
});

Deno.test("avatar initials preserve scripts and grapheme clusters", () => {
  for (const [name, initial] of [["Анна", "А"], ["小林", "小"], ["e\u0301lan", "É"], ["🌕 Андре́й", "А"], ["𐐨", "𐐀"], ["🔴9A", "9"]]) {
    assertEquals(avatarInitial(name), initial);
  }
});

Deno.test("avatar and compact folder foregrounds meet 4.5:1 across every gradient", () => {
  for (const pair of PAIRS) {
    const fg = luminance(foreground(pair));
    const middle = "#" + [1, 3, 5].map((i) => {
      const [a, b] = pair.map((color) => parseInt(color.slice(i, i + 2), 16));
      return Math.round((a + b) / 2).toString(16).padStart(2, "0");
    }).join("");
    for (const color of [...pair, middle]) {
      const bg = luminance(color);
      assert((Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05) >= 4.5, color);
    }
  }
});
