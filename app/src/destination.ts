// One deliberate, final press authorizes a model change. Never pass key material
// into this view, even for comparisons or the identity of its rested controls.
import { t } from "./i18n.ts";
import { html } from "./page.ts";
import { onPress, type Press } from "./press.ts";
import { esc, hostOf, modelLocation } from "./text.ts";

export interface Destination {
  provider: string;
  url?: string;
  as?: string;
  account?: string;
  model: string;
  recipients?: string;
  graph?: string;
  routes?: { role: string; destination: Destination }[];
}

interface Review {
  current?: Destination;
  next: Destination;
  fresh?: boolean;
  parent?: HTMLElement;
  still: () => boolean;
  stale?: () => void;
  cancel?: () => void;
  commit: (press: Press, fresh: boolean) => void;
}

// HTTP, unlike a socket or HTTPS, sends the request in clear text even if
// the host name resolves to a local address. The location stays visible too.
export function transportWarning(url?: string): string {
  if (!url || !/^http:\/\//i.test(url)) return "";
  return t("Unencrypted HTTP. Anyone between Io and {host} can read requests and any API key you send.", { host: hostOf(url) });
}

export function destinationAddress(url?: string, pin?: string): string {
  if (!url) return "";
  const location = modelLocation(pin, true);
  if (url.startsWith("unix://")) return [hostOf(url), modelLocation("unix", true)].join(" · ");
  try {
    const parsed = new URL(url);
    if (!/^https?:$/.test(parsed.protocol)) return "";
    // Include the route for same-origin endpoints. Exclude credentials and queries.
    const endpoint = parsed.origin + (parsed.pathname === "/" ? "" : parsed.pathname);
    return [endpoint, location, pin && !["public", "unix"].includes(pin) ? pin : ""].filter(Boolean).join(" · ");
  } catch {
    return t("Unknown destination");
  }
}

function summary(label: string, dest: Destination, cls = ""): string {
  const address = destinationAddress(dest.url, dest.as);
  return `<section${cls ? ` class="${cls}"` : ""}><h3>${esc(label)}</h3>
    ${dest.graph ? `<bdi>${esc(dest.graph)}</bdi>` : ""}
    <strong><bdi>${esc(dest.provider)}</bdi></strong>
    ${address ? `<span dir="ltr">${esc(address)}</span>` : ""}
    ${dest.account ? `<span>${esc(t("Account"))} · <bdi>${esc(dest.account)}</bdi></span>` : ""}
    <bdi class="dest-model">${esc(dest.model)}</bdi>
    ${dest.url?.startsWith("unix:///") ? `<details><summary>${esc(t("Socket path"))}</summary><bdi>${esc(dest.url)}</bdi></details>` : ""}
    ${dest.recipients ? `<span>${esc(t("Configured recipients"))} · <bdi>${esc(dest.recipients)}</bdi></span>` : ""}
  </section>`;
}

function routeList(dest: Destination): string {
  if (!dest.routes?.length) return "";
  return `<div class="dest-routes">${dest.routes.map((r) => summary(r.role, r.destination)).join("")}</div>`;
}

export function reviewRecipients(parent: HTMLElement, dest: Destination): void {
  const dialog = document.createElement("dialog");
  dialog.className = "destination";
  dialog.setAttribute("aria-label", t("Configured recipients"));
  html(dialog, `<div class="dest-body"><h2>${esc(t("Configured recipients"))}</h2>
    <p>${esc(t("Other installed agents may use their own login when delegated work."))}</p>
    ${routeList(dest)}</div><footer><button class="gs-btn" type="button" autofocus>${esc(t("Close"))}</button></footer>`);
  parent.append(dialog);
  dialog.querySelector("button")!.onclick = () => dialog.close();
  dialog.onclose = () => dialog.remove();
  dialog.showModal();
}

export function reviewDestination(review: Review): HTMLDialogElement {
  const { current, next, parent = document.body } = review;
  const dialog = document.createElement("dialog");
  dialog.className = "destination";
  const title = t("Share recent conversation context?");
  dialog.setAttribute("aria-label", title);
  const warnings = new Set([next, ...next.routes?.map((r) => r.destination) ?? []].map((d) => transportWarning(d.url)).filter(Boolean));
  html(dialog, `<div class="dest-body" tabindex="-1" autofocus><h2>${esc(title)}</h2>
    <p>${esc(t("{provider} may receive recent messages, guest messages and answers from this chat. Earlier messages stay visible in Io.", { provider: next.provider }))}</p>
    ${[...warnings].map((message) => `<p class="dest-warning">${esc(message)}</p>`).join("")}
    <div class="dest-compare">
      ${current ? summary(t("Current"), current, "dest-current") : ""}
      ${summary(t("New"), next, "dest-new")}
    </div>
    ${next.routes?.length ? `<details><summary>${esc(t("Review all recipients"))}</summary>
      <p>${esc(t("Other installed agents may use their own login when delegated work."))}</p>
      ${current?.routes?.length ? `<h3>${esc(t("Current"))}</h3>${routeList(current)}` : ""}
      <h3>${esc(t("New"))}</h3>${routeList(next)}</details>` : ""}
    </div><footer>
      <button class="gs-btn quiet" type="button" data-cancel>${esc(t("Cancel"))}</button>
      ${review.fresh === true ? `<button class="gs-btn primary" type="button" data-context="fresh">${esc(t("Start fresh and switch"))}</button>` : ""}
      <button class="gs-btn" type="button" data-context="recent">${esc(t("Switch with recent context"))}</button>
    </footer>`);
  parent.append(dialog);
  let settled = false;
  dialog.querySelector<HTMLButtonElement>("[data-cancel]")!.onclick = () => dialog.close();
  dialog.onclose = () => {
    dialog.remove();
    if (!settled) review.cancel?.();
  };
  const id = crypto.randomUUID();
  for (const button of dialog.querySelectorAll<HTMLButtonElement>("[data-context]")) {
    const fresh = button.dataset.context === "fresh";
    onPress(button, `model-review:${id}:${fresh}`, {
      still: () => dialog.open && dialog.isConnected && !settled && review.still(),
      stale: () => {
        if (settled) return;
        settled = true;
        dialog.close();
        review.stale?.();
      },
      act: (press) => {
        settled = true;
        dialog.close();
        review.commit(press, fresh);
      },
    });
  }
  dialog.showModal();
  return dialog;
}
