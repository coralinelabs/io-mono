// Browser use, as the person sees it in Io's own pages (SPEC §16): the card that asks to lend this browser to the
// agent, with what it would do there; while it is lent, until when, the tab the agent is in with one press to go to
// it, Take over and Stop; and where a browser is lent on another device. One drawing for the app's page, the menu under
// the toolbar button and the side panel. Lending takes a press on a control at rest (press.ts), as everything that
// moves this browser does; stopping takes nothing, and is never held up.
import type { Lending } from "./remote.ts";
import { el, html } from "./page.ts";
import { onPress, type Press } from "./press.ts";
import { esc } from "./text.ts";

export interface LendActs {
  /** Lends this browser, by the press made on the card. */
  lend(p: Press, task: boolean): Promise<unknown>;
  /** Not now, Stop, Take over, Hand back, Show (the agent's tab), Open Io. */
  call(c: "notNow" | "stopBrowser" | "take" | "handBack" | "showTab" | "showApp"): Promise<unknown>;
}

const hhmm = (t: number) => new Date(t).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

type Permissions = { request(p: Record<string, string[]>): Promise<boolean> };
/**
 * Firefox: every site, asked of the browser in the press's own handler, before anything is awaited (Firefox shows its
 * prompt only for the person's own gesture), with the consent to what browser use sends in the same prompt. The
 * background waits for the answer (scripted.ts), so a menu that the prompt closes loses nothing. Asked again when
 * granted already, Firefox answers at once. Chromium asked at install: nothing here.
 */
function sites(): void {
  const b = (globalThis as { browser?: { runtime?: { getBrowserInfo?: unknown }; permissions?: Permissions } }).browser;
  if (typeof b?.runtime?.getBrowserInfo !== "function" || !b.permissions) return;
  try {
    void b.permissions.request({ origins: ["<all_urls>"], data_collection: ["websiteContent", "browsingActivity"] }).catch(() => {});
  } catch {
    // (a Firefox that takes no data consent in this call: the sites alone, in the same gesture)
    try {
      void b.permissions.request({ origins: ["<all_urls>"] }).catch(() => {});
    } catch { /* refused: the background says that Firefox did not give the sites */ }
  }
}

/**
 * Draws browser use into `box`. `always`: the two buttons that lend are there when nothing is asked (the menu, the
 * panel); in the app's page the card is there only when the agent asks, or while this browser is lent. `steps`: the
 * agent's last steps here (the panel).
 */
export function drawLend(box: HTMLElement, l: Lending | undefined, acts: LendActs, o: { always?: boolean; steps?: boolean } = {}): void {
  if (!l || (!l.want && !l.grant && !o.always && !l.elsewhere.length && !l.note)) return void (box.hidden = true, html(box, ""));
  box.hidden = false;
  box.classList.toggle("lent", !!l.grant && !l.want);
  const name = esc(l.name), parts: string[] = [];
  const scope = `${name} can use your open tabs, open new ones and act as you on sites where you’re signed in. Access lasts up to an hour.`;
  if (l.grant) {
    // (lent: one line, as the lines beside the pill are: who may use it and until when, the tab she is in, and Stop)
    const until = hhmm(l.grant.until), tab = l.tab;
    parts.push(`<div class="lend-on"><span class="lend-dot${l.working ? " on" : ""}"></span><div class="lend-what"><b>${name} may use this browser</b> <span class="lend-when">${
      l.grant.task ? `until the task ends or ${until}, whichever comes first` : `until ${until}`}</span>${
      tab ? `<span class="lend-tab">${tab.taken ? "You control" : `${name} can use`} <i>“${esc(tab.title.slice(0, 80) || tab.url.slice(0, 80))}”</i></span>` : ""}</div>
      <div class="lend-acts">${tab ? `<button type="button" class="cbtn ghost lend-link" data-act="showTab">Show tab</button><button type="button" class="cbtn ghost lend-link" data-act="${tab.taken ? "handBack" : "take"}" title="${tab.taken ? `Let ${name} use this tab again` : "Take control of this tab only"}">${tab.taken ? "Give back" : "Take over"}</button>` : ""}<button type="button" class="cbtn danger solid lend-stop" data-act="stopBrowser">Stop access</button></div></div>`);
  } else if (l.want) {
    // (what lending signs, said once and short: what for, as whom, where; for how long is the press itself)
    const again = l.ended === "time" ? " The previous session expired." : "";
    parts.push(`<div class="lend-ask"><span class="lend-i" aria-hidden="true"></span><div><h3>${name} would like to use this browser to ${esc(l.want.doing)}</h3>
      <p>${scope}${again}</p></div></div>`);
    parts.push(`<div class="lend-row"><button type="button" class="cbtn solid lend-go" data-lend="hour">For an hour</button><button type="button" class="cbtn lend-go" data-lend="task">For this task</button>
      <button type="button" class="cbtn ghost lend-link" data-act="notNow">Not now</button></div>`);
  } else if (o.always) {
    // (off: one line, and the two ways to turn it on)
    parts.push(`<div class="lend-off"><span class="lend-dot off"></span><div class="lend-what"><b>Let ${name} use this browser</b><span class="lend-tab">${scope}</span></div></div>`);
    parts.push(`<div class="lend-row"><button type="button" class="cbtn solid lend-go" data-lend="hour">For an hour</button><button type="button" class="cbtn lend-go" data-lend="task">For this task</button></div>`);
  }
  for (const e of l.elsewhere) {
    parts.push(`<div class="lend-else"><span class="lend-dot"></span><span>${name} has browser access on <b>${esc(e.name)}</b></span><button type="button" class="cbtn ghost lend-link" data-act="stopBrowser">Stop access</button></div>`);
  }
  if (l.note) parts.push(`<p class="lend-note">${esc(l.note)}</p>`);
  if (o.steps && l.steps.length) parts.push(`<ol class="lend-steps">${l.steps.map((s) => `<li>${esc(s)}</li>`).join("")}</ol>`);
  html(box, parts.join(""));
  // (what did not go through is said on the card: a Stop that reached nobody is not taken for one that did)
  const failed = (e: unknown) => {
    const said = box.querySelector(".lend-said") ?? box.appendChild(el(`<p class="lend-said"></p>`));
    said.textContent = (e as Error).message;
  };
  for (const b of box.querySelectorAll<HTMLButtonElement>("[data-act]")) {
    b.addEventListener("click", () => void acts.call(b.dataset.act as Parameters<LendActs["call"]>[0]).catch(failed));
  }
  for (const b of box.querySelectorAll<HTMLButtonElement>("[data-lend]")) {
    const task = b.dataset.lend === "task";
    onPress(b, `lend:${task ? "task" : "hour"}`, {
      act: (p) => void (sites(), acts.lend(p, task)).catch(failed),
    });
  }
}
