import { t } from "../src/i18n.ts";
import { fileIcon, ICON } from "../src/icons.ts";
import { el, html } from "../src/page.ts";
import { type Specimen, tr } from "./shared.ts";
import { decisions } from "./specimens.ts";
import { renderDiff } from "./workbench.ts";

function review(root: HTMLElement) {
  const scene = el(`<div class="layer-scene">
    <div class="layer-bench">
      <div class="island" data-state="open">
        <button class="irow" aria-controls="review-commands" aria-expanded="true">
          <span class="mark">${ICON.mark}</span><strong>Cora</strong>
          <span class="istatus">${tr("File view", "Вид файла", "文件视图")}</span>
          <span class="dot on"></span>${ICON.next}
        </button>
      </div>
      <div class="layer-file"></div>
      <div class="layer-toast">
        ${ICON.check}<span role="status">${tr("Changes saved", "Изменения сохранены", "更改已保存")}</span>
        <button class="cbtn" aria-label="${t("Close")}">${ICON.x}</button>
      </div>
    </div>
    <div class="layer-approval"></div>
  </div>`);
  root.append(scene);
  const file = scene.querySelector<HTMLElement>(".layer-file")!;
  renderDiff(file, [{
    name: "tides.csv",
    before: ["pier,m", "West,2.63", "East,2.35", "Bay,3.46", "Swan,3.22"],
    after: ["pier,m", "West,2.69", "East,2.42", "Bay,3.46", "Swan,3.22"],
  }]);

  // Float the Workbench mode controls as Island commands. Keep the actual
  // diff, its change counts and its aria-pressed state in one renderer.
  const menu = file.querySelector<HTMLElement>(".preview-modes")!;
  const buttons = menu.querySelectorAll("button");
  buttons[1].click();
  menu.id = "review-commands";
  menu.classList.add("cmds");
  const island = scene.querySelector<HTMLElement>(".island")!;
  const trigger = island.querySelector("button")!;
  const toast = scene.querySelector<HTMLElement>(".layer-toast")!;
  const status = toast.querySelector("[role=status]")!;
  function toggle(open: boolean) {
    menu.hidden = !open;
    trigger.setAttribute("aria-expanded", String(open));
    island.dataset.state = open ? "open" : "rest";
    (open ? buttons[0] : trigger).focus();
  }
  trigger.onclick = () => toggle(!!menu.hidden);
  for (const button of buttons) {
    button.classList.add("cmd");
    button.addEventListener("click", () => {
      toggle(false);
      status.textContent = t("File view") + " · " + button.textContent;
      toast.hidden = false;
    });
  }
  scene.onkeydown = (event) => {
    if (event.key === "Escape" && !menu.hidden) toggle(false);
  };
  toast.querySelector("button")!.onclick = () => {
    toast.hidden = true;
    trigger.focus();
  };
  return decisions.find((item) => item.id === "pending")!.render(
    scene.querySelector(".layer-approval")!,
  );
}

function undoStack(root: HTMLElement) {
  const undo = tr("Undo", "Вернуть", "撤销");
  const files = ["observations.csv", "stations.md"];
  html(
    root,
    `<div class="layer-undo">
    <div>
      <strong>${ICON.project} Harbor</strong>
      <div class="layer-restored" role="status"><span>${fileIcon("tides.csv")} tides.csv</span></div>
    </div>
    ${
      files.map((name) =>
        `<div class="layer-toast">
      ${fileIcon(name)}<span>${tr(`Removed ${name}`, `Удалён ${name}`, `已移除 ${name}`)}</span>
      <button class="cbtn" aria-label="${undo} · ${name}">${undo}</button>
    </div>`
      ).join("")
    }
    <button class="replay cbtn" hidden>${t("Start over")}</button>
  </div>`,
  );
  const list = root.querySelector(".layer-restored")!;
  const replay = root.querySelector<HTMLButtonElement>(".replay")!;
  const toasts = root.querySelectorAll<HTMLElement>(".layer-toast");
  toasts.forEach((toast, i) => {
    toast.querySelector("button")!.onclick = () => {
      list.append(el(`<span>${fileIcon(files[i])} ${files[i]}</span>`));
      toast.hidden = true;
      const next = root.querySelector<HTMLButtonElement>(
        ".layer-toast:not([hidden]) button",
      );
      replay.hidden = !!next;
      (next ?? replay).focus();
    };
  });
  replay.onclick = () => {
    list.querySelectorAll("span + span").forEach((file) => file.remove());
    toasts.forEach((toast) => toast.hidden = false);
    replay.hidden = true;
    toasts[0].querySelector("button")!.focus();
  };
}

export const layers: Specimen[] = [
  {
    id: "layered-review",
    title: tr(
      "Review with floating commands",
      "Проверка с меню команд",
      "悬浮命令与审批",
    ),
    keywords: "glass layers island pill toast commands overlay popover workbench split diff pending decision",
    wide: true,
    render: review,
  },
  {
    id: "undo-stack",
    title: tr("Stacked notifications", "Стопка уведомлений", "堆叠通知"),
    keywords: "stacked toast notifications undo restore deleted files",
    wide: true,
    render: undoStack,
  },
];
