// Browser access is shared by the app, toolbar and side panel. A new grant takes a
// deliberate press. Taking a tab back or stopping access never waits for one.
import type { Lending } from "./remote.ts";
import { ICON } from "./icons.ts";
import { el, html } from "./page.ts";
import { onPress, type Press } from "./press.ts";
import { esc } from "./text.ts";
import { locale, t } from "./i18n.ts";

export interface LendActs {
  lend(p: Press, task: boolean): Promise<unknown>;
  call(c: "notNow" | "stopBrowser" | "take" | "handBack" | "showTab" | "showApp"): Promise<unknown>;
}

type Permissions = { request(p: Record<string, string[]>): Promise<boolean> };
/** Firefox requires the request in this handler, before any await. The background independently verifies both grants. */
export function requestSites(): Promise<boolean> | undefined {
  const b = (globalThis as { browser?: { permissions?: Permissions; debugger?: { sendCommand?: unknown } } }).browser;
  if (!b?.permissions?.request || typeof b.debugger?.sendCommand === "function") return;
  try {
    return b.permissions.request({ origins: ["<all_urls>"], data_collection: ["websiteContent", "browsingActivity"] });
  } catch {
    return Promise.resolve(false);
  }
}

const label = (message: string, values?: Record<string, string | number>) => esc(t(message, values));

/** The same task-first permission choices on a request and a proactive grant. */
function choices(asked: boolean): string {
  return `<div class="lend-row">
    <button type="button" class="cbtn solid lend-go" data-lend="task">${label("For this task")}</button>
    <button type="button" class="cbtn lend-go" data-lend="hour">${label("For an hour")}</button>
    ${asked ? `<button type="button" class="cbtn ghost lend-link" data-act="notNow">${label("Not now")}</button>` : ""}
  </div>`;
}

export function drawLend(box: HTMLElement, l: Lending | undefined, acts: LendActs, o: { always?: boolean; steps?: boolean; connected?: boolean } = {}): void {
  const offer = l?.can && o.connected !== false && (l.want || o.always);
  if (!l || (!offer && !l.grant && !l.elsewhere.length && !l.note)) return void (box.hidden = true, html(box, ""));
  box.hidden = false;
  box.classList.toggle("lent", !!l.grant);
  const name = l.name, parts: string[] = [];
  const stop = `<button type="button" class="cbtn danger solid lend-stop" data-act="stopBrowser">${label("Stop browser access")}</button>`;
  if (l.grant) {
    const until = new Date(l.grant.until).toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" }), tab = l.tab;
    const when = l.grant.task ? label("Until the task ends or {until}, whichever comes first.", { until }) : label("Until {until}.", { until });
    parts.push(`<div class="lend-on"><span class="lend-dot${l.working ? " on" : ""}"></span>
      <div class="lend-what"><b>${label("{name} may use this browser", { name })}</b> <span class="lend-when">${when}</span>
      ${tab ? `<span class="lend-tab">${tab.taken ? label("You control") : label("{name} can use", { name })} <i>“${esc(tab.title.slice(0, 80) || tab.url.slice(0, 80))}”</i></span>` : ""}</div>
      <div class="lend-acts">${tab ? `<button type="button" class="cbtn ghost lend-link" data-act="showTab">${label("Show tab")}</button>
        <button type="button" class="cbtn ghost lend-link" data-act="${tab.taken ? "handBack" : "take"}">${tab.taken ? label("Give this tab back") : label("Take over this tab")}</button>` : ""}
        ${stop}</div></div>`);
  } else if (offer) {
    const asked = !!l.want;
    const scope = label("{name} can use open tabs, open new ones and act as you on signed-in sites. Page text and screenshots can reach your chosen model.", { name });
    const duration = asked
      ? label("Task access ends when the task finishes or after one hour, whichever comes first.")
      : label("Task access ends when {name} next becomes idle or after one hour, whichever comes first.", { name });
    const again = l.ended === "time" ? label("The previous session expired.") : "";
    parts.push(`<div class="${asked ? "lend-ask" : "lend-off"}"><span class="${asked ? "lend-i" : "lend-dot off"}" aria-hidden="true">${asked ? ICON.globe : ""}</span>
      <div class="lend-what"><h3>${label("Let {name} use this browser?", { name })}</h3>
      ${l.want ? `<p><bdi>${esc(l.want.doing)}</bdi></p>` : ""}
      <p>${scope}</p><p>${duration} ${again}</p></div></div>`, choices(asked));
  }
  for (const e of l.elsewhere) {
    const minutes = new Intl.NumberFormat(locale).format(Math.max(0, Math.ceil(e.left / 60)));
    const remaining = e.task ? label("Task access · up to {minutes} min left", { minutes }) : label("Timed access · {minutes} min left", { minutes });
    parts.push(`<div class="lend-else"><span class="lend-dot"></span><span>${label("{name} has browser access on {device}", { name, device: e.name })} · ${remaining}</span>${stop}</div>`);
  }
  if (l.note) parts.push(`<p class="lend-note">${label(l.note)}</p>`);
  if (o.steps && l.steps.length) parts.push(`<ol class="lend-steps">${l.steps.map((s) => `<li>${label(s)}</li>`).join("")}</ol>`);
  html(box, parts.join(""));
  const failed = (e: unknown) => {
    const said = box.querySelector(".lend-said") ?? box.appendChild(el(`<p class="lend-said" role="alert"></p>`));
    said.textContent = t((e as Error).message);
  };
  for (const b of box.querySelectorAll<HTMLButtonElement>("[data-act]")) {
    b.addEventListener("click", () => void acts.call(b.dataset.act as Parameters<LendActs["call"]>[0]).catch(failed));
  }
  for (const b of box.querySelectorAll<HTMLButtonElement>("[data-lend]")) {
    const task = b.dataset.lend === "task";
    onPress(b, JSON.stringify(["lend", name, l.want?.agent, l.want?.doing, task]), {
      still: () => b.isConnected && !box.hidden,
      act: (p) => {
        // Start the background check first. The native prompt may close this popup.
        void acts.lend(p, task).catch(failed);
        void requestSites()?.then((ok) => {
          if (!ok) failed(new Error("Firefox did not give Io the sites and data permissions needed to use this browser."));
        }, failed);
      },
    });
  }
}
