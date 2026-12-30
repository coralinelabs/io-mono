// The public pages check name availability. The extension handles claims and keys.
(() => {
  "use strict";
  const root = document.documentElement, $$ = (sel, el = document) => [...el.querySelectorAll(sel)];
  root.classList.add("js");
  const DICT = globalThis.__IO_I18N__ || {};
  const t = (key, fallback, vars) => {
    let s = typeof DICT[key] === "string" && DICT[key] ? DICT[key] : fallback;
    if (vars) for (const [k, v] of Object.entries(vars)) s = s.replaceAll("{{" + k + "}}", String(v));
    return s;
  };
  const picker = document.querySelector(".lang-picker");
  if (picker) {
    const closeOutside = (event) => {
      if (picker.open && !picker.contains(event.target)) picker.open = false;
    };
    document.addEventListener("pointerdown", closeOutside);
    document.addEventListener("focusin", closeOutside);
    picker.addEventListener("toggle", () => {
      if (picker.open) picker.querySelector(".lang-list").scrollTop = 0;
    });
    picker.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || !picker.open) return;
      event.preventDefault();
      picker.open = false;
      picker.querySelector("summary").focus();
    });
    addEventListener("pageshow", () => picker.open = false);
  }
  for (const link of $$(".lang-switch a[hreflang]")) {
    const target = new URL(link.href);
    if (target.origin !== location.origin) continue;
    const keepPlace = () => {
      const dest = new URL(target);
      for (const [key, value] of new URLSearchParams(location.search)) {
        if (key !== "lang" && !target.searchParams.has(key)) dest.searchParams.append(key, value);
      }
      dest.hash = location.hash;
      link.href = dest.href;
    };
    link.addEventListener("click", keepPlace);
    link.addEventListener("auxclick", keepPlace);
  }
  const APP = document.querySelector("[data-claim]")?.dataset.app || "/app/";
  const NAMES = "/relay/names/";
  const NAME = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/; // as src/core/setup.ts

  // ---- the claim: a name, whether it is free, and on to the app with it ----
  const WORDS = {
    free: t("site.claim.free", "Available. Finish setup in the extension."),
    existing: t("site.claim.existing", "Already yours? Connect in the extension."),
    reserved: t("site.claim.reserved", "That one isn't available."),
    busy: t("site.claim.busy", "Someone is setting that one up right now."),
    bad: t("site.claim.bad", "Use 3 to 32 letters, digits or hyphens. Start with a letter and end with a letter or digit."),
    unknown: t("site.claim.unknown", "Couldn’t check. You can still try it."),
  };
  async function availability(name) {
    if (!NAME.test(name)) return "bad";
    try {
      const response = await fetch(NAMES + name, { cache: "no-store", signal: AbortSignal.timeout(5000) });
      if (response.status === 404) return "free";
      if (!response.ok) return "unknown";
      const answer = await response.json();
      const state = answer.head?.state ?? answer.state;
      if (state === "bound") return "existing";
      if (state === "released") return "reserved";
      if (state === "claimed") return "busy";
      return state === "free" || state === "reserved" ? state : "unknown";
    } catch {
      return "unknown";
    }
  }
  // Both entry points share one address and a single availability request.
  const claims = $$("[data-claim]").map((form, i) => {
    const input = form.querySelector("input"), hint = form.parentElement.querySelector("[data-hint]");
    hint.id = `claim-hint-${i}`;
    input.setAttribute("aria-describedby", hint.id);
    const go = form.querySelector(".claim-go");
    return { form, input, hint, mirror: form.querySelector(".claim-mirror"), go, claim: go.textContent };
  });
  if (claims.length) bindClaims();
  function bindClaims() {
    let asked = 0, timer = 0, state = "";
    const addresses = $$("[data-address]"), initials = $$("[data-initial]");
    const suffix = claims[0].form.querySelector(".claim-suffix").textContent;
    function addressName(value) {
      const raw = value.trim().replace(/[A-Z]/g, (ch) => ch.toLowerCase());
      const address = raw.replace(/^https:\/\//, "").replace(/\/$/, "");
      const name = address.slice(0, -suffix.length);
      return address.endsWith(suffix) && NAME.test(name) ? name : raw;
    }
    const graphemes = typeof Intl.Segmenter === "function" ? new Intl.Segmenter(root.lang, { granularity: "grapheme" }) : undefined;
    function preview(name) {
      const label = name || "you";
      for (const address of addresses) {
        address.textContent = label + "." + address.dataset.address;
        address.title = address.textContent;
      }
      const initial = graphemes?.segment(label).containing(0)?.segment ?? Array.from(label)[0];
      for (const avatar of initials) avatar.textContent = initial.toLocaleUpperCase(root.lang);
    }
    const disable = (value) => claims.forEach(({ go }) => go.disabled = value);
    function say(text, result = "") {
      for (const { form, hint, go, claim } of claims) {
        go.textContent = result === "existing" ? t("site.claim.connect", "Connect") : claim;
        form.dataset.state = result;
        hint.textContent = text;
        if (result === "free") hint.dataset.ok = "true";
        else if (result === "taken") hint.dataset.ok = "false";
        else if (result === "wait") hint.dataset.ok = "wait";
        else delete hint.dataset.ok;
      }
    }
    function show(result) {
      say(WORDS[result], result === "free" || result === "existing" ? result : result === "unknown" ? "" : "taken");
    }
    function guidance(name) {
      if (!name) return t("site.claim.choose", "Choose a name for your address.");
      if (!/^[a-z]/.test(name)) return t("site.claim.startLetter", "Start with a letter.");
      if (/[^a-z0-9-]/.test(name)) return t("site.claim.allowedChars", "Use only letters, numbers and hyphens.");
      if (name.length < 3) return t("site.claim.minLength", "Use at least 3 characters.");
      if (name.length > 32) return t("site.claim.maxLength", "Use up to 32 characters.");
      return t("site.claim.endChar", "End with a letter or number.");
    }
    function change(value) {
      const name = addressName(value), n = ++asked;
      for (const { input, mirror } of claims) {
        if (input.value !== name) input.value = name;
        mirror.textContent = name || input.placeholder;
      }
      preview(name);
      clearTimeout(timer);
      state = "";
      disable(false);
      if (!name) return say("");
      if (!NAME.test(name)) return say(guidance(name));
      say(t("site.claim.checking", "Checking…"), "wait");
      timer = setTimeout(async () => {
        const result = await availability(name);
        if (n !== asked) return;
        state = result;
        show(result);
      }, 300);
    }
    for (const { form, input, hint, mirror } of claims) {
      mirror.textContent = input.value || input.placeholder;
      input.addEventListener("focus", () => {
        for (const entry of claims) entry.hint.setAttribute("aria-live", entry.hint === hint ? "polite" : "off");
      });
      input.addEventListener("paste", (event) => {
        const raw = event.clipboardData?.getData("text/plain") ?? "";
        if (!raw.includes(".") || !NAME.test(addressName(raw))) return;
        event.preventDefault();
        change(raw);
      });
      input.addEventListener("input", (e) => { if (!e.isComposing) change(input.value); });
      input.addEventListener("compositionend", () => change(input.value));
      form.addEventListener("submit", async (event) => {
        event.preventDefault();
        const name = input.value;
        if (!NAME.test(name)) {
          input.focus();
          return say(guidance(name));
        }
        disable(true);
        clearTimeout(timer);
        if (!state) say(t("site.claim.checking", "Checking…"), "wait");
        const n = ++asked, result = state && name === mirror.textContent ? state : await availability(name);
        if (n !== asked || name !== input.value) return;
        if (result !== "free" && result !== "existing" && result !== "unknown") {
          disable(false);
          return show(result);
        }
        const url = new URL(APP, location.href);
        url.searchParams.set("name", name);
        location.href = url.href;
      });
    }
    addEventListener("pageshow", () => {
      disable(false);
      const restored = claims.find(({ input }) => input.value);
      if (restored && restored.input.value !== restored.mirror.textContent) change(restored.input.value);
    });
  }

  // ---- a browser without Io's extension, at Io's address: what to do, by what the page was opened with ----
  const add = document.querySelector("[data-add]");
  if (add) {
    const show = (which) => $$(`[data-for="${which}"]`, add).forEach((n) => (n.hidden = false));
    if (location.hash.startsWith("#pair=")) show("pair");
    const name = new URLSearchParams(location.search).get("name") ?? "";
    if (NAME.test(name) && !location.hash.startsWith("#pair=")) {
      for (const b of $$("[data-name]", add)) b.textContent = `${name}.${b.dataset.name}`;
      // Keep the download in place while checking which instructions to show.
      add.querySelector("[data-intro]").hidden = true;
      const pending = add.querySelector("[data-pending]");
      pending.hidden = false;
      void availability(name).then((a) => {
        pending.hidden = true;
        const route = a === "free" ? "claim" : a;
        if (route === "claim" || route === "existing") {
          for (const path of $$("[data-path]", add)) {
            path.hidden = path.dataset.path !== route;
            path.querySelector("span").hidden = true;
          }
        }
        show(route);
      });
      if (!location.hash && /^\/(?:open|app)\/?$/.test(location.pathname)) continueSetup(add);
    }
  }

  // Reload the opener in place so the extension gets the address chosen on the homepage.
  // The toolbar opens a fresh tab without it. No name or token needs to be stored here.
  function continueSetup(page) {
    const next = page.querySelector("[data-continue]"), toolbar = page.querySelector("[data-toolbar]");
    const sync = () => {
      next.hidden = !!location.hash;
      toolbar.hidden = !next.hidden;
    };
    sync();
    addEventListener("hashchange", sync);
    if (history.state === "io:opening") {
      history.replaceState(null, "");
      next.querySelector("[data-return]").hidden = true;
      next.querySelector("[data-retry]").hidden = false;
    }
    next.querySelector("button").addEventListener("click", () => {
      if (location.hash) return;
      if (history.state === null) history.replaceState("io:opening", "");
      location.reload();
    });

    // Firefox runs the opener on installation. Chromium needs a new load. Try once
    // when the user returns from chrome://extensions, never just on window focus.
    if (!/Chrome\//.test(navigator.userAgent)) return;
    const chrome = page.querySelector("#chrome");
    let awaiting = "";
    chrome.querySelector(".copy-url").addEventListener("click", () => {
      if (!location.hash && !document.hidden) awaiting = "leave";
    });
    addEventListener("pagehide", () => awaiting = "");
    document.addEventListener("visibilitychange", () => {
      if (awaiting === "leave" && document.hidden) awaiting = "return";
      if (awaiting !== "return" || document.hidden) return;
      awaiting = "";
      if (!location.hash && !chrome.hidden) location.reload();
    });
  }

  function selectText(node) {
    const range = document.createRange();
    range.selectNodeContents(node);
    const selection = getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  }

  // Recommend an available package only. Device detection stays in this tab.
  const ua = navigator.userAgent, platform = navigator.userAgentData?.platform || navigator.platform || ua;
  const ios = /iPhone|iPad|iPod/i.test(ua) || /iOS/i.test(platform) || (/Mac/i.test(platform) && navigator.maxTouchPoints > 1);
  const android = /Android/i.test(ua) || /Android/i.test(platform);
  const os = ios ? "apple" : android ? "android" : /CrOS/.test(ua) || /Chrome OS/i.test(platform) ? "chrome"
    : /Mac/i.test(platform) ? "apple" : /Win/i.test(platform) ? "windows" : /Linux/i.test(platform) ? "linux" : "device";
  for (const icon of $$("[data-os]")) icon.setAttribute("href", "#os-" + os);

  // Copy a public, localized guide address only. The current URL can contain a private pairing fragment.
  for (const button of $$("[data-setup-link], [data-command]")) {
    const setup = button.hasAttribute("data-setup-link");
    const box = button.parentElement;
    const source = setup ? box.querySelector("code") : button.previousElementSibling;
    const status = setup ? box.querySelector("[role=status]") : button.nextElementSibling;
    if (setup) box.hidden = false;
    else button.hidden = false;
    button.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(source.textContent);
        if (setup) source.hidden = true;
        status.textContent = t("site.copy.copied", "Copied");
      } catch {
        source.hidden = false;
        selectText(source);
        status.textContent = setup
          ? t("site.copy.manualUrl", "Copy the selected address manually")
          : t("site.recover.manualHint", "Clipboard unavailable. Copy the selected line manually.");
      }
    });
  }

  const downloads = document.querySelector(".downloads");
  if (downloads) {
    downloads.dataset.os = ios ? "ios" : os;
    const note = document.querySelector("[data-recommend]");
    const browser = /Firefox\//.test(ua) ? "firefox" : /Chrome\//.test(ua) && !/Edg\/|OPR\//.test(ua) ? "chrome" : null;
    if (ios) {
      downloads.prepend(downloads.querySelector('[data-platform="ios"]'));
      note.textContent = t("site.download.ios", "The iOS app is planned. For now, use the extension on a desktop with access to a Linux computer with KVM.");
    } else if (!android && !/Mobile/.test(ua) && browser) {
      const choice = downloads.querySelector(`[data-browser="${browser}"]`);
      choice.classList.add("solid");
      choice.parentElement.prepend(choice);
      note.textContent = t("site.download.recommend", "We recommend the {{browser}} extension for this browser. Cora’s workspace needs a Linux computer with KVM, which can be a different machine.", { browser: browser === "chrome" ? "Chrome" : "Firefox" });
    }
  }

  // Leave both guides visible without JS. Keep the URL intact for private pairing links.
  for (const install of $$("[data-install]")) {
    for (const button of $$(".copy-url", install)) {
      const address = button.parentElement.querySelector("code"), label = button.textContent;
      let reset;
      button.hidden = false;
      button.addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(address.textContent);
          button.textContent = t("site.copy.copied", "Copied");
        } catch {
          selectText(address);
          button.textContent = t("site.copy.manualUrl", "Copy the selected address manually");
        }
        clearTimeout(reset);
        reset = setTimeout(() => (button.textContent = label), 2500);
      });
    }
    const tabs = $$('[role="tab"]', install);
    const selected = () => tabs.find((tab) => "#" + tab.getAttribute("aria-controls") === location.hash);
    const activate = (choice) => {
      for (const tab of tabs) {
        const panel = document.getElementById(tab.getAttribute("aria-controls"));
        const active = tab === choice;
        tab.setAttribute("aria-selected", String(active));
        tab.tabIndex = active ? 0 : -1;
        panel.setAttribute("role", "tabpanel");
        panel.setAttribute("aria-labelledby", tab.id);
        panel.hidden = !active;
      }
    };
    for (const [i, tab] of tabs.entries()) {
      tab.addEventListener("click", () => activate(tab));
      tab.addEventListener("keydown", (e) => {
        const index = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: tabs.length - 1 }[e.key];
        if (index === undefined) return;
        e.preventDefault();
        const next = tabs[(index + tabs.length) % tabs.length];
        activate(next);
        next.focus();
      });
      for (const a of $$('a[href="#' + tab.getAttribute("aria-controls") + '"]')) {
        a.addEventListener("click", () => activate(tab));
      }
    }
    const follow = () => {
      const tab = selected();
      if (tab) {
        activate(tab);
        install.scrollIntoView();
      }
    };
    activate(selected() || tabs[/Chrome\//.test(navigator.userAgent) ? 1 : 0]);
    install.querySelector(".browser-choice").hidden = false;
    addEventListener("hashchange", follow);
    follow();
  }

  // ---- recovering a name: the line for the new computer, with the name in it ----
  for (const form of $$("[data-recover]")) {
    const input = form.querySelector("input"), copy = form.querySelector("[data-copy]"), box = form.parentElement;
    const line = box.querySelector("[data-line]"), name = line?.querySelector("[data-name]"), hint = box.querySelector("[data-hint]");
    if (!line || !name) continue;
    let copied;
    const show = () => {
      clearTimeout(copied);
      copy.textContent = t("site.recover.copyLine", "Copy command");
      input.value = input.value.toLowerCase().trim();
      const ok = NAME.test(input.value);
      name.textContent = ok ? input.value : input.placeholder;
      copy.disabled = !ok;
      if (hint) hint.textContent = !input.value || ok ? "" : WORDS.bad;
    };
    input.addEventListener("input", show);
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!NAME.test(input.value)) return;
      const command = line.textContent;
      try {
        await navigator.clipboard.writeText(command);
        if (line.textContent !== command) return;
        copy.textContent = t("site.copy.copied", "Copied");
        hint.textContent = t("site.recover.pasteHint", "Paste the line into your terminal on the new computer.");
        clearTimeout(copied);
        copied = setTimeout(() => (copy.textContent = t("site.recover.copyLine", "Copy command")), 1800);
      } catch {
        if (line.textContent !== command) return;
        selectText(line);
        hint.textContent = t("site.recover.manualHint", "Clipboard unavailable. Copy the selected line manually.");
      }
    });
    show();
  }

  // ---- a long page: its list of sections marks the one you are reading ----
  const toc = document.querySelector(".toc");
  if (toc) {
    const mobile = document.createElement("details");
    mobile.className = "contents";
    const label = document.createElement("summary");
    label.textContent = toc.querySelector("p").textContent;
    mobile.append(label, toc.querySelector("ul").cloneNode(true));
    toc.parentElement.querySelector("article").prepend(mobile);
    mobile.addEventListener("click", (e) => {
      if (e.target.closest("a")) mobile.open = false;
    });
    const links = new Map($$("a[href^='#']", toc).map((a) => [a.getAttribute("href").slice(1), a]));
    const heads = [...links.keys()].map((id) => document.getElementById(id)).filter(Boolean);
    const mark = () => {
      // (the last heading above a line a third of the way down the window)
      let at = heads[0];
      for (const h of heads) if (h.getBoundingClientRect().top < innerHeight / 3) at = h;
      if (innerHeight + scrollY >= document.documentElement.scrollHeight - 2) at = heads.at(-1);
      const active = links.get(at?.id);
      if (!active || active.hasAttribute("aria-current")) return;
      for (const a of links.values()) a.removeAttribute("aria-current");
      active.setAttribute("aria-current", "location");
      const row = active.getBoundingClientRect(), list = toc.getBoundingClientRect();
      if (row.bottom > list.bottom) toc.scrollTop += row.bottom - list.bottom;
      if (row.top < list.top) toc.scrollTop -= list.top - row.top;
    };
    let queued = false;
    addEventListener("scroll", () => queued || (queued = true, requestAnimationFrame(() => (queued = false, mark()))), { passive: true });
    mark();
  }
})();
