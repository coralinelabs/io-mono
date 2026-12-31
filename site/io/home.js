// The workspace is illustrative. Only the prompt field talks to the model.
// Public palette metadata comes from the same sampler as the example.
function ioText(key, fallback, vars) {
  const dict = globalThis.__IO_I18N__ || {};
  let s = typeof dict[key] === "string" && dict[key] ? dict[key] : fallback;
  if (vars) for (const [k, v] of Object.entries(vars)) s = s.replaceAll("{{" + k + "}}", String(v));
  return s;
}
function enablePreviewChat(readPage) {
  "use strict";
  const form = document.querySelector(".composer");
  const input = form.querySelector("textarea"), send = form.querySelector("[data-send]");
  const thread = document.querySelector(".thread");
  const suggestion = form.querySelector("[data-suggest]");
  const reset = form.querySelector("[data-new-chat]");
  const warning = form.querySelector("[data-sensitive]");
  const lang = document.documentElement.lang.split("-")[0];
  const example = thread.firstElementChild;
  const examples = [
    ioText("home.examples.0", "How can I use Neon without sharing my whole project?"),
    ioText("home.examples.1", "Can I run a local model?"),
    ioText("home.examples.2", "Will Cora keep working if I close the tab?"),
    ioText("home.examples.3", "Which six hex codes did you give Neon in the example?"),
    ioText("home.examples.4", "What model is answering me right now?"),
    ioText("home.examples.5", "What computer do I need to run Io?"),
  ];
  const heading = form.querySelector("#prompt-heading");
  const welcome = heading.textContent;
  let pending = false, index = 0, context, turns = 0, expires = 0, timer;
  let composing = false, draft = "";
  function blocked(value) {
    if (!globalThis.ioSensitive(value, true)) return false;
    warning.hidden = false;
    return true;
  }
  // Check the untruncated transfer before a 500-character field can keep just part of a private note.
  for (const name of ["paste", "drop", "beforeinput"]) {
    input.addEventListener(name, (event) => {
      const text = (event.clipboardData ?? event.dataTransfer)?.getData("text/plain") ?? event.data;
      if (!text || !event.cancelable || event.isComposing) return;
      const proposed = input.value.slice(0, input.selectionStart) + text + input.value.slice(input.selectionEnd);
      if (blocked(text) || blocked(proposed)) event.preventDefault();
    });
  }
  function clearChat(message) {
    clearTimeout(timer);
    expires = turns = 0;
    context = undefined;
    heading.textContent = message;
    thread.removeAttribute("tabindex");
    thread.setAttribute("aria-label", ioText("home.chat.exampleAria", "Example conversation"));
    thread.replaceChildren(example);
    update();
  }
  function expire() {
    if (!pending && expires && Date.now() >= expires) clearChat(ioText("home.chat.expired", "Chat expired. Start fresh with Cora."));
  }
  // A background tab may have been suspended while the token expired.
  document.addEventListener("visibilitychange", expire);
  addEventListener("pageshow", expire);
  reset.onclick = () => {
    if (pending) return;
    input.value = "";
    warning.hidden = true;
    clearChat(welcome);
    input.focus({ preventScroll: true });
  };
  suggestion.onclick = () => {
    if (pending || input.value) return;
    input.value = examples[index++ % examples.length];
    update();
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  };
  const update = () => {
    if (!composing && !globalThis.ioSensitive(input.value, true)) draft = input.value;
    const chatting = thread.hasAttribute("tabindex");
    suggestion.hidden = chatting || pending || !!input.value;
    reset.hidden = !chatting || pending;
    input.placeholder = context ? ioText("home.chat.placeholderFollowup", "Ask a follow-up…") : ioText("home.chat.placeholderPrompt", "Type a prompt…");
    send.disabled = pending || !input.value.trim();
    input.style.height = "auto";
    input.style.height = input.scrollHeight + "px";
  };
  const validate = () => {
    if (composing) return;
    if (blocked(input.value)) input.value = draft;
    else warning.hidden = true;
    update();
  };
  input.addEventListener("compositionstart", () => composing = true);
  input.addEventListener("compositionend", () => { composing = false; validate(); });
  input.addEventListener("input", validate);
  input.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing || composing || event.keyCode === 229) return;
    event.preventDefault();
    if (!send.disabled) form.requestSubmit();
  });
  function bubble(className, text) {
    const p = document.createElement("p");
    p.className = "message " + className;
    p.textContent = text;
    return p;
  }
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const question = input.value;
    if (pending || composing || !question.trim()) return;
    if (blocked(question)) {
      input.value = draft;
      update();
      return;
    }
    warning.hidden = true;
    expire();
    // Leave the fourth answer readable until the visitor sends a new prompt.
    if (turns === 4) clearChat(welcome);
    pending = true;
    input.value = "";
    update();
    if (!thread.hasAttribute("tabindex")) {
      thread.replaceChildren();
      thread.tabIndex = 0;
      thread.setAttribute("aria-label", ioText("home.chat.liveAria", "Chat with Cora"));
    }
    const exchange = document.createElement("div");
    exchange.className = "exchange";
    const answer = bubble("reply glass", ioText("home.chat.thinking", "Thinking…"));
    exchange.append(bubble("user", question), answer);
    thread.append(exchange);
    thread.scrollTop = thread.scrollHeight;
    try {
      const page = await readPage();
      const response = await fetch("/ask", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ question, context, page, lang }),
        signal: AbortSignal.timeout(19000),
        credentials: "omit",
        referrerPolicy: "origin",
        redirect: "error",
      });
      if (response.status === 409) {
        if (!input.value) input.value = question;
        clearChat(ioText("home.chat.expiredSend", "Chat expired. Send again to start fresh."));
        return;
      }
      if (response.status === 429) {
        const wait = Number(response.headers.get("Retry-After"));
        answer.textContent = wait > 1
          ? ioText("home.chat.retrySeconds", "Please try again in {{wait}} seconds.", { wait })
          : ioText("home.chat.retryMoment", "Please try again in a moment.");
        if (!input.value) input.value = question;
        return;
      }
      if (response.status === 503) {
        answer.textContent = ioText("home.chat.busy", "Cora’s busy right now. Try again in a moment.");
        if (!input.value) input.value = question;
        return;
      }
      if (!response.ok) throw new Error();
      const result = await response.json();
      if (typeof result.answer !== "string" || !result.answer.trim()) throw new Error();
      turns = result.turn ?? turns + 1;
      context = turns < 4 ? result.context : undefined;
      heading.textContent = turns === 4 ? ioText("home.chat.turn4", "Your next prompt starts a new chat.")
        : turns === 3 ? ioText("home.chat.turn3", "One more prompt in this chat.")
        : ioText("home.chat.turnLive", "Chat with Cora");
      clearTimeout(timer);
      expires = Date.now() + 30 * 60_000;
      timer = setTimeout(expire, 30 * 60_000);
      // Some replies include emphasis even when asked for plain text.
      // Keep model content in text nodes. Links come only from the guide.
      answer.replaceChildren();
      for (const part of result.answer.split(/(\*\*[^*\n]+\*\*)/g)) {
        if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
          const strong = document.createElement("strong");
          strong.textContent = part.slice(2, -2);
          answer.append(strong);
        } else answer.append(part);
      }
      if (result.label && result.href && new URL(result.href, location.href).origin === location.origin) {
        const link = document.createElement("a");
        // Next uses the same public guide but has its own extension opener.
        link.href = new URL(result.href, location.href).pathname === "/app/" ? document.querySelector("[data-claim]").dataset.app : result.href;
        link.textContent = result.label;
        answer.append(link);
      }
    } catch {
      answer.textContent = ioText("home.chat.unreachable", "I couldn’t reach the welcome model. Please try again in a moment.");
      if (!input.value) input.value = question;
    } finally {
      pending = false;
      update();
      expire();
      if (answer.isConnected) thread.scrollTop = Math.min(thread.scrollHeight, answer.offsetTop - 4);
    }
  });
  if (typeof globalThis.ioSensitive !== "function") return;
  form.hidden = false;
  update();
}

// The permission examples below the preview only change local UI state.
(() => {
  const story = document.querySelector(".story");
  const $ = (selector, within = story) => within.querySelector(selector);
  const all = (selector) => story.querySelectorAll(selector);
  const chapters = all("[data-chapter]");
  const caption = $("[data-caption]");
  const browser = $('[data-scene="browser"]');
  const host = $('[data-scene="host"]');
  const hour = $("[data-hour]");
  const guide = $(".guide-slot");
  // The miniature and the interactive example sample the same local render.
  // Share the hero's portrait still instead of fetching a second, wide image
  // for the picker. Use the camera breakpoints in home.css and places.css.
  const bridge = document.querySelector(".opening").dataset.view === "crossing";
  const portrait = matchMedia(bridge ? "(max-aspect-ratio: 3/2)" : "(max-aspect-ratio: 2/3)").matches;
  const palette = $(".palette");
  const image = $(".palette-image canvas"), pin = $(".sample-point");
  const swatches = $("[data-swatches]"), output = $("output"), copy = $("[data-copy-color]");
  const mini = document.querySelector(".thumbnail .study");
  const study = mini.cloneNode(true);
  study.querySelector(".study-label").textContent = ioText("home.study.label", "Color study");
  study.removeAttribute("aria-hidden");
  $(".palette-stage").prepend(study);
  const toggle = $("[data-source]");
  function showImage(on) {
    study.hidden = on;
    $(".palette-image").hidden = !on;
    toggle.textContent = on ? ioText("home.palette.viewPalette", "View palette") : ioText("home.palette.pickImage", "Pick from image");
    if (control) caption.textContent = on ? ioText("home.palette.captionImage", "Pick a point or use the arrow keys.") : ioText("home.palette.captionSwatch", "Select a swatch or pick from the image.");
  }
  toggle.onclick = () => {
    showImage(!study.hidden);
    if (study.hidden) image.focus({ preventScroll: true });
  };
  // A touch browser may snap a tap to a neighboring, overlapping button. Remember
  // the visible paper under the finger, but wait for a click so scrolling still cancels it.
  const fan = study.querySelector(".fan");
  let touched = null;
  fan.onpointerdown = (event) => {
    touched = event.pointerType === "touch" ? document.elementFromPoint(event.clientX, event.clientY) : null;
  };
  fan.onpointercancel = () => { touched = null; };
  fan.onclick = (event) => {
    const card = event.detail && fan.contains(touched) ? touched : event.target;
    touched = null;
    swatches.children[card.dataset.index]?.click();
  };
  const system = matchMedia("(prefers-color-scheme: dark)");
  const light = () => system.matches ? "night" : "day";
  const ctx = image.getContext("2d", { willReadFrequently: true });
  // Percentages in the sampler, ordered left to right across the fan.
  // Pick each exposure separately so small details like torchlight survive at night.
  const scenes = {
    crossing: {
      dayPhone: [[85.47,38.61],[73.07,21.02],[14.11,36.76],[9.01,9.72],[51.41,86.02],[24.11,78.06]],
      nightPhone: [[84.53,23.43],[71.82,73.24],[22.66,62.5],[8.18,36.2],[55.89,71.2],[9.32,89.17]],
      day: [[87,32],[83,55],[38,49],[27,13],[48,86],[20.26,93.24]],
      night: [[87,32],[88.34,77.04],[81.57,82.23],[38,49],[95.78,27.13],[48,86]],
    },
    landwasser: {
      dayPhone: [[90.99,32.5],[66.61,70.46],[12.76,12.5],[70.05,10.83],[29.84,60.83],[53.28,18.8]],
      nightPhone: [[45.68,46.2],[65.68,63.98],[32.86,40.46],[8.49,50.83],[87.55,79.91],[47.86,23.06]],
      day: [[50.32,87.41],[84.28,27.04],[83,52],[93.13,50.56],[51.41,74.91],[38,46]],
      night: [[51.61,93.06],[10.47,37.31],[84.48,27.97],[83,52],[62.97,84.72],[18,68]],
    },
    "mont-saint-michel": {
      dayPhone: [[30.68,68.24],[46.09,67.69],[35.99,39.35],[72.97,9.72],[53.39,43.43],[18.91,85.65]],
      nightPhone: [[31.09,80.65],[56.2,90.28],[74.53,8.43],[71.51,89.91],[6.41,86.57],[39.01,42.87]],
      day: [[11,63],[18,47],[28.13,60.75],[32,22],[59.01,6.76],[4.22,55.65]],
      night: [[35.94,62.78],[9.22,43.98],[32,22],[58,80],[74,56],[11,63]],
    },
  };
  const samples = scenes[mini.dataset.study] ?? scenes.crossing;
  const w = image.width, h = image.height;
  let x, y, loaded, requested, resetLabel, custom = false;
  const hex = (x, y) => "#" + Array.from(ctx.getImageData(x, y, 1, 1).data.slice(0, 3),
    n => n.toString(16).padStart(2, "0")).join("").toUpperCase();
  function pick(left, top, chosen) {
    if (!loaded || loaded !== requested) return;
    x = Math.min(w - 1, Math.max(0, Math.floor(left)));
    y = Math.min(h - 1, Math.max(0, Math.floor(top)));
    output.value = hex(x, y);
    palette.style.setProperty("--pick", output.value);
    pin.hidden = false;
    pin.style.left = (x + .5) * 100 / w + "%";
    pin.style.top = (y + .5) * 100 / h + "%";
    for (const btn of swatches.children) btn.setAttribute("aria-pressed", String(btn === chosen));
    for (const card of fan.children) {
      card.setAttribute("aria-pressed", String(swatches.children[card.dataset.index] === chosen));
    }
    clearTimeout(resetLabel);
    copy.textContent = ioText("home.palette.copyHex", "Copy hex");
  }
  // Show exactly what the handoff contains, sampled from the same scene
  // as the picker. The example stays local and downloads no extra render.
  const brief = document.querySelector(".brief");
  function showBrief(colors, points) {
    const frame = brief.querySelector("canvas");
    frame.getContext("2d").drawImage(image, 0, 0);
    const chips = [], pins = [];
    colors.forEach((button, i) => {
      const chip = document.createElement("span");
      chip.textContent = button.title;
      chip.style.setProperty("--chip", button.title);
      chips.push(chip);
      const dot = document.createElement("i");
      dot.style.left = points[i][0] + "%";
      dot.style.top = points[i][1] + "%";
      dot.style.background = button.title;
      pins.push(dot);
    });
    frame.parentElement.replaceChildren(frame, ...pins);
    brief.querySelector("[data-hex]").replaceChildren(...chips);
    brief.hidden = false;
  }
  let pendingPalette;
  function render(hour) {
    pendingPalette = loadPalette(hour);
  }
  async function loadPalette(hour) {
    requested = hour;
    const shot = portrait ? hour + "Phone" : hour;
    const points = samples[shot];
    for (const b of all("[data-hour-view]")) b.setAttribute("aria-pressed", String(b.dataset.hourView === hour));
    $("[data-error]").hidden = true;
    if (loaded !== hour) {
      const source = new Image();
      source.src = palette.dataset[shot];
      palette.setAttribute("aria-busy", "true");
      try {
        await source.decode();
      } catch {
        if (requested === hour) {
          $("[data-error]").hidden = false;
          palette.removeAttribute("aria-busy");
        }
        return;
      }
      if (requested !== hour) return;
      // Fit a 16:9 window over the landmark without stretching portrait art.
      // On wide sources the window is the full frame.
      const cropHeight = source.naturalWidth * h / w;
      const top = (source.naturalHeight - cropHeight) * (bridge ? .4 : .28);
      ctx.drawImage(source, 0, top, source.naturalWidth, cropHeight, 0, 0, w, h);
      loaded = hour;
      const buttons = points.map(([u, v]) => {
        const px = Math.floor(w * u / 100), py = Math.floor(h * v / 100);
        const b = document.createElement("button");
        const color = hex(px, py);
        b.style.backgroundColor = color;
        b.title = color;
        b.setAttribute("aria-label", ioText("home.palette.selectColor", "Select {{color}}", { color }));
        b.onclick = () => pick(px, py, b);
        return b;
      });
      palette.dataset.tone = mini.dataset.tone = hour;
      swatches.replaceChildren(...buttons);
      showBrief(buttons, points);
      // Both sizes of the presentation use exactly the same six colors as the sampler.
      // Only the full-size fan responds to input. Its keyboard equivalents are the swatches.
      for (const page of [mini, study]) {
        page.querySelector(".study-light").textContent = hour === "day" ? ioText("home.study.daylight", "Daylight") : ioText("home.study.nightfall", "Nightfall");
        page.querySelector(".fan").replaceChildren(...buttons.map((button, i) => {
          const card = document.createElement(page === mini ? "i" : "button");
          card.style.setProperty("--card", button.title);
          card.style.setProperty("--index", i);
          if (page === study) {
            card.dataset.index = i;
            card.tabIndex = -1;
            card.setAttribute("aria-label", ioText("home.palette.selectColor", "Select {{color}}", { color: button.title }));
          }
          return card;
        }));
      }
    }
    palette.removeAttribute("aria-busy");
    pick(w * points[1][0] / 100, h * points[1][1] / 100, swatches.children[1]);
  }
  image.onclick = (event) => {
    const box = image.getBoundingClientRect();
    pick((event.clientX - box.left) * w / box.width, (event.clientY - box.top) * h / box.height);
  };
  image.onkeydown = (event) => {
    const step = event.shiftKey ? 10 : 1;
    const delta = { ArrowUp:[0,-step], ArrowDown:[0,step], ArrowLeft:[-step,0], ArrowRight:[step,0] }[event.key];
    if (!delta || !loaded) return;
    event.preventDefault();
    pick(x + delta[0], y + delta[1]);
  };
  copy.onclick = async () => {
    if (!loaded || loaded !== requested) return;
    const value = output.value;
    try {
      await navigator.clipboard.writeText(value);
      if (output.value !== value) return;
      copy.textContent = ioText("home.palette.copied", "Copied");
    } catch {
      if (output.value !== value) return;
      const selection = getSelection();
      selection.selectAllChildren(output);
      copy.textContent = ioText("home.palette.selectAndCopy", "Select and copy");
    }
    clearTimeout(resetLabel);
    resetLabel = setTimeout(() => copy.textContent = ioText("home.palette.copyHex", "Copy hex"), 1800);
  };
  for (const button of all("[data-hour-view]")) {
    button.onclick = () => {
      custom = true;
      render(button.dataset.hourView);
    };
  }
  system.addEventListener("change", () => { if (requested && !custom) render(light()); });
  const observer = new IntersectionObserver(entries => {
    if (!entries.some(e => e.isIntersecting)) return;
    observer.disconnect();
    if (!requested) render(light());
  }, { rootMargin:"200px" });
  observer.observe(mini);
  observer.observe(brief.parentElement);
  observer.observe(palette);

  enablePreviewChat(async () => {
    // Compact layouts may not have scrolled to the sampler yet. A slow
    // image should never prevent a visitor from asking a question.
    if (!requested) render(light());
    if (loaded !== requested) {
      await Promise.race([pendingPalette, new Promise(resolve => setTimeout(resolve, 1800))]);
    }
    const colors = loaded === requested ? Array.from(swatches.children, b => b.title) : undefined;
    return { scene: mini.dataset.study, light: light(), tone: requested, colors };
  });

  let control = false;
  function take(on) {
    control = on;
    guide.inert = !control;
    showImage(false);
    if (control && !requested) render(light());
    $("[data-control-status]").textContent = control ? ioText("home.control.you", "You have control") : ioText("home.control.cora", "Cora has control");
    $("[data-control]").textContent = control ? ioText("home.control.giveBack", "Give back control") : ioText("home.control.take", "Take control");
    if (!control) caption.textContent = ioText("home.control.caption", "Take control to try the color picker.");
  }
  $("[data-control]").onclick = () => take(!control);
  function showChapter(name) {
    for (const scene of all("[data-scene]")) {
      scene.hidden = scene.dataset.scene !== name;
      const prompt = $("[data-prompt]",scene);
      if (prompt) {
        prompt.hidden = false;
        $("[data-result]",scene).hidden = true;
      }
    }
    take(false);
    if (name === "agents") caption.textContent = ioText("home.chapter.agentsCaption", "Example only. No files are shared.");
    if (name === "browser") caption.textContent = ioText("home.chapter.browserCaption", "Example only. No tabs are shared.");
    if (name === "host") caption.textContent = ioText("home.chapter.hostCaption", "Example only. No commands run.");
    hour.checked = false;
    $("[data-run]").textContent = ioText("home.host.runOnce", "Run once");
  }
  for (const chapter of chapters) {
    chapter.addEventListener("toggle", () => {
      if (!chapter.open) return;
      for (const other of chapters) {
        if (other !== chapter) other.open = false;
      }
      showChapter(chapter.dataset.chapter);
    });
    $("summary", chapter).addEventListener("click", (e) => {
      if (chapter.open) e.preventDefault();
    });
  }
  function result(scene, text, active = false) {
    $("[data-prompt]", scene).hidden = true;
    const answer = $("[data-result]",scene);
    answer.hidden = false;
    $("p", answer).textContent = text;
    const end = $("[data-end]",answer);
    end.hidden = !active;
    end.onclick = () => result(scene, ioText("home.host.ended", "Access ended."));
    (active ? end : $("[data-reset-lab]")).focus({preventScroll:true});
  }
  for (const button of all("[data-lend]")) {
    button.onclick = () => {
      const grant = button.dataset.lend;
      const text = {
        task: ioText("home.browser.task", "Access lasts until this task ends or one hour passes, whichever comes first."),
        hour: ioText("home.browser.hour", "Cora can use the browser for one hour."),
        no: ioText("home.browser.no", "Cora can’t use your browser."),
      };
      result(browser,text[grant],grant !== "no");
    };
  }
  hour.onchange = () => { $("[data-run]").textContent = hour.checked ? ioText("home.host.runAllow", "Run and allow for 1 hour") : ioText("home.host.runOnce", "Run once"); };
  $("[data-run]").onclick = () => result(host, hour.checked ? ioText("home.host.resultHour", "The Renders folder uses 2.4 GB. Scripts can run as you for one hour.") : ioText("home.host.resultOnce", "The Renders folder uses 2.4 GB. Future scripts still need approval."), hour.checked);
  $("[data-decline]").onclick = () => result(host, ioText("home.host.declined", "Declined. The script didn’t run."));
  $("[data-reset-lab]").onclick = () => {
    custom = false;
    render(light());
    showChapter($("[data-chapter][open]").dataset.chapter);
  };
  showChapter($("[data-chapter][open]").dataset.chapter);
  for (const sample of document.querySelectorAll("[data-sample]")) {
    sample.addEventListener("click", () => {
      $('[data-chapter="desktop"]').open = true;
      showChapter("desktop");
      $("[data-control]").focus({ preventScroll: true });
    });
  }
})();
