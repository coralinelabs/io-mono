// The menu under the toolbar button, and the side panel (SPEC §16): two of the extension's own pages, glances of what
// the background holds. Where this browser is (its computer connected or not), browser use (lend this browser, until
// when it is lent, the tab the agent is in with one press to go to it, Take over, Stop), and the way to the app. In the
// panel, the agent's last steps here too. Neither shows the conversation; the app's page does.
import { initAppearance } from "./appearance.ts";
import { t } from "./i18n.ts";
import { drawLend } from "./lend.ts";
import { $ } from "./page.ts";
import { Glance } from "./remote.ts";

if (globalThis.top !== globalThis.self) {
  document.documentElement.textContent = "";
  throw new Error("Io does not run inside another page");
}
initAppearance();
const panel = location.pathname.endsWith("panel.html");
const glance = new Glance(() => draw());
const g = globalThis as { chrome?: { sidePanel?: { open(o: { windowId: number }): Promise<void> }; windows?: { getCurrent(): Promise<{ id: number }> } } };
const client = document.title;
$("open").textContent = t("Open {client}", { client });
$("starting").textContent = t("{client} is taking longer to start. After an update, restart your browser and open {client} again. Keep the extension installed to preserve your keys.", { client });
$("side").setAttribute("aria-label", $("side").title = t("Open side panel"));

/** Where this browser is, in four words at the most: the dot says it too (on, coming, off). */
function where(): [string, string] {
  const s = glance.stage;
  if (s.at === "loading") return ["…", ""];
  if (s.at === "member") return s.link === "open" ? ["Connected", "on"] : s.link === "connecting" ? ["Connecting…", "wait"] : ["Can’t reach Io", "off"];
  if (s.at === "none") return ["Not set up yet", ""];
  return ["Open Io to continue", ""];
}

function draw(): void {
  const [said, dot] = where();
  $("where").textContent = t(said);
  $("where").dataset.dot = dot;
  if (glance.stage.at !== "loading") $("starting").hidden = true;
  const connected = glance.stage.at === "member" && glance.stage.link === "open";
  drawLend($("lend"), glance.lending, { lend: (p, task) => glance.lend(p, task), call: (c) => glance.call(c) }, { always: true, connected, steps: panel });
}

async function launch(open: () => Promise<unknown>): Promise<void> {
  const error = $("open-error");
  error.hidden = true;
  try {
    await open();
    if (!panel) globalThis.close();
  } catch {
    error.textContent = t("Couldn’t open {client}. Try again or restart your browser.", { client });
    error.hidden = false;
  }
}
$("open").addEventListener("click", () => void launch(() => glance.call("showApp")));
// the side panel opens on a press here and never by itself (Chromium; Firefox has its sidebar, opened from its own menu)
const side = $("side"), sidePanel = g.chrome?.sidePanel, windows = g.chrome?.windows;
if (!panel && typeof sidePanel?.open === "function" && typeof windows?.getCurrent === "function") {
  // (its window is known before the press: the press itself opens the panel, with nothing awaited before it)
  void windows.getCurrent().then(({ id }) => {
    if (!Number.isInteger(id)) return;
    side.hidden = false;
    side.addEventListener("click", () => void launch(() => sidePanel.open({ windowId: id })));
  }, () => {});
}
document.documentElement.dataset.view = panel ? "panel" : "menu";
setTimeout(() => {
  if (glance.stage.at === "loading") $("starting").hidden = false;
}, 6000);
glance.open();
void glance.call("wake", false).catch(() => {});
draw();
