// The menu under the toolbar button, and the side panel (SPEC §16): two of the extension's own pages, glances of what
// the background holds. Where this browser is (its computer connected or not), browser use (lend this browser, until
// when it is lent, the tab the agent is in with one press to go to it, Take over, Stop), and the way to the app. In the
// panel, the agent's last steps here too. Neither shows the conversation; the app's page does.
import { initAppearance } from "./appearance.ts";
import { drawLend } from "./lend.ts";
import { $, html } from "./page.ts";
import { Glance } from "./remote.ts";
import { esc } from "./text.ts";

if (globalThis.top !== globalThis.self) {
  document.documentElement.textContent = "";
  throw new Error("Io does not run inside another page");
}
initAppearance();
const panel = location.pathname.endsWith("panel.html");
const glance = new Glance(() => draw());
const g = globalThis as { browser?: unknown; chrome?: { sidePanel?: { open(o: { windowId: number }): Promise<void> }; windows?: { getCurrent(): Promise<{ id: number }> } } };

/** Where this browser is, in four words at the most: the dot says it too (on, coming, off). */
function where(): [string, string] {
  const s = glance.stage;
  if (s.at === "loading") return ["…", ""];
  if (s.at === "member") return s.link === "open" ? ["Connected", "on"] : s.link === "connecting" ? ["Connecting…", "wait"] : ["Can’t reach Io", "off"];
  if (s.at === "none" || s.at === "claiming") return ["Not set up yet", ""];
  return ["Open Io to continue", ""];
}

function draw(): void {
  const [said, dot] = where();
  html($("where"), esc(said));
  $("where").dataset.dot = dot;
  if (glance.stage.at !== "loading") $("starting").hidden = true;
  drawLend($("lend"), glance.lending, { lend: (p, task) => glance.lend(p, task), call: (c) => glance.call(c) }, { always: glance.stage.at === "member", steps: panel });
}

$("open").addEventListener("click", () => {
  void glance.call("showApp").catch(() => {});
  if (!panel) globalThis.close();
});
// the side panel opens on a press here and never by itself (Chromium; Firefox has its sidebar, opened from its own menu)
const side = $("side"), sidePanel = g.chrome?.sidePanel;
if (panel || !sidePanel || g.browser) side.hidden = true;
else {
  // (its window is known before the press: the press itself opens the panel, with nothing awaited before it)
  let windowId: number | undefined;
  void g.chrome!.windows!.getCurrent().then((w) => windowId = w.id, () => {});
  side.addEventListener("click", () => {
    if (windowId === undefined) return;
    void sidePanel.open({ windowId }).then(() => globalThis.close(), () => {});
  });
}
document.documentElement.dataset.view = panel ? "panel" : "menu";
setTimeout(() => {
  if (glance.stage.at === "loading") $("starting").hidden = false;
}, 6000);
glance.open();
void glance.call("wake", false).catch(() => {});
draw();
