// The installer shows the six numbers. Never show the expected value here.
// The check is optional after setup, and always available in Settings > Devices.
import { typedNumbers } from "../../src/core/setup.ts";
import { ICON } from "./icons.ts";
import { html } from "./page.ts";
import { onPress, type Press } from "./press.ts";

export interface NumbersActs {
  check(text: string): Promise<boolean>;
  leave(p: Press): Promise<unknown>;
  close?(): void;
}

export function drawNumbers(box: HTMLElement, acts: NumbersActs): void {
  box.classList.add("verification");
  const later = acts.close ? `<button type="button" data-x title="Verify later in Settings under Devices">Later</button>` : "";
  const show = (heading: string, body: string, controls: string) => {
    html(box, `<div class="verify-line"><span class="verify-icon" aria-hidden="true">${ICON.host}</span>
      <div class="verify-copy"><h3>${heading}</h3><p>${body}</p></div>
      <div class="verify-actions">${controls}${later}</div></div><p class="lend-note" role="status" hidden></p>`);
    box.querySelector("[data-x]")?.addEventListener("click", () => acts.close?.());
  };
  if (!acts.close) return enter();
  show("Optional security check", "Confirm you reached the computer where you installed Io.",
    `<button class="cbtn" type="button" data-verify>Verify now</button>`);
  box.querySelector("[data-verify]")!.addEventListener("click", () => {
    enter();
    box.querySelector("input")!.focus();
  });

  function enter(): void {
    show("Verify your computer", "Enter the six digits the installer showed at the end of setup.",
      `<input class="s-in" inputmode="numeric" maxlength="7" placeholder="000 000" autocomplete="off" spellcheck="false" aria-label="The six numbers">`);
    const input = box.querySelector("input")!, said = box.querySelector<HTMLElement>(".lend-note")!;
    let asked = 0;
    input.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && acts.close) {
        e.stopPropagation();
        acts.close();
      }
    });
    input.addEventListener("input", async () => {
      const n = ++asked, typed = typedNumbers(input.value);
      said.hidden = true;
      input.removeAttribute("aria-invalid");
      if (!typed) return;
      const same = await acts.check(typed).catch(() => undefined);
      if (n !== asked || !box.contains(input)) return;
      if (same) {
        html(box, `<div class="verify-line" role="status"><span class="verify-icon matched" aria-hidden="true">${ICON.check}</span>
          <div class="verify-copy"><h3>They match. Your computer is verified.</h3></div></div>`);
        return;
      }
      said.hidden = false;
      if (same === undefined) {
        said.textContent = "Io couldn’t check the numbers. Please try again.";
        return;
      }
      input.setAttribute("aria-invalid", "true");
      html(said, `Those numbers don’t match. You may be connected to a different computer. <button class="s-link" type="button">Leave this workspace</button>`);
      onPress(said.querySelector("button")!, "numbers:leave", { act: (p) => void acts.leave(p).catch(() => {}) });
    });
  }
}
