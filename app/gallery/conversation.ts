import { codeButtons, typed } from "../src/chat.ts";
import { formatSize } from "../src/files.ts";
import { t } from "../src/i18n.ts";
import { ICON } from "../src/icons.ts";
import { composing } from "../src/ime.ts";
import { summary } from "../src/model.ts";
import { el, html, reduced } from "../src/page.ts";
import { esc, md } from "../src/text.ts";
import { type Specimen, tr } from "./shared.ts";

// The app's full ChatView binds the page-wide scroller, dock and verified log. Here each card owns
// its local controls, using the same renderers, catalogs and bubble styles without opening a session.
function thread(root: HTMLElement, content: string) {
  const box = el(`<div class="column gallery-thread">${content}</div>`);
  root.replaceChildren(box);
  return box;
}

const prompt = (text: string) => `<div class="b me">${typed(text)}</div>`;
const reply = (text: string) => `<div class="b cora"><div class="say">${md(text)}</div></div>`;

// Keep only names and sizes. The gallery never reads file contents or submits a message to a server.
function composer(box: HTMLElement, onSend: (text: string) => void, files: Pick<File, "name" | "size">[] = []) {
  const message = esc(t("Message {name}", { name: "Cora" }));
  const form = el(`<form class="composer" autocomplete="off">
    <div class="chips"></div>
    <div class="compose-field"><textarea rows="2" aria-label="${message}" placeholder="${message}"></textarea></div>
    <div class="crow">
      <button class="c-icon" type="button" aria-label="${esc(t("Attach a file"))}">${ICON.clip}</button>
      <input type="file" hidden multiple>
      <span>${tr("Local preview", "Локальный просмотр", "本地预览")}</span>
      <button class="send" type="submit" aria-label="${esc(t("Send"))}">${ICON.up}</button>
    </div>
  </form>`) as HTMLFormElement;
  box.append(form);
  const input = form.querySelector("textarea")!;
  const picker = form.querySelector("input")!;
  const chips = form.querySelector<HTMLElement>(".chips")!;
  const send = form.querySelector<HTMLButtonElement>(".send")!;
  function sync() {
    send.disabled = !input.value.trim() && files.length === 0;
    box.classList.toggle("draft", !send.disabled);
  }
  function drawFiles() {
    html(
      chips,
      files.map(({ name, size }, i) =>
        `<span class="chip">${ICON.clip}<span class="chip-n">${esc(name)}</span>
        <span class="chip-sz">${formatSize(size)}</span>
        <button type="button" class="chip-x" data-i="${i}" aria-label="${
          esc(t("Remove {file}", { file: name }))
        }">${ICON.x}</button>
      </span>`
      ).join(""),
    );
    sync();
  }
  drawFiles();
  form.querySelector<HTMLButtonElement>(".c-icon")!.onclick = () => picker.click();
  picker.onchange = () => {
    for (const { name, size } of picker.files ?? []) files.push({ name, size });
    picker.value = "";
    drawFiles();
    input.focus();
  };
  chips.onclick = (event) => {
    const remove = (event.target as Element).closest<HTMLButtonElement>(".chip-x");
    if (!remove) return;
    files.splice(Number(remove.dataset.i), 1);
    drawFiles();
    input.focus();
  };
  input.oninput = sync;
  input.onkeydown = (event) => {
    if (event.key !== "Enter" || event.shiftKey || composing(event)) return;
    event.preventDefault();
    form.requestSubmit();
  };
  form.onsubmit = (event) => {
    event.preventDefault();
    if (send.disabled) return;
    const attachments = files.map(({ name }) => t("Attached: {file}", { file: name }));
    onSend([input.value.trim(), ...attachments].filter(Boolean).join("\n"));
    input.value = "";
    files = [];
    drawFiles();
    input.focus();
  };
  return input;
}

function welcome(root: HTMLElement) {
  const box = thread(
    root,
    `<div class="hello"><div class="hello-card" data-state="here">
    <h2>${t("What shall we work on?")}</h2>
    <p>${t("I’m {name}, your agent. I have my own virtual computer and browser inside Io.", { name: "Cora" })}</p>
  </div></div><div class="outbox" role="log"></div>`,
  );
  box.classList.add("welcome");
  const input = composer(box, (text) => {
    box.querySelector(".hello")?.remove();
    starters.remove();
    box.querySelector(".outbox")!.append(el(prompt(text)));
    reset.hidden = false;
  });
  const starters = el('<div id="starters"></div>');
  for (
    const [icon, label, draft] of [
      [ICON.project, t("Start a project"), t("Start a new project for ")],
      [ICON.research, t("Research a topic"), t("Research both sides and give me a short brief with sources on ")],
      [ICON.watch, t("Track a webpage"), t("Watch this web page and tell me when it changes: ")],
    ]
  ) {
    const button = el(`<button type="button">${icon}${label}</button>`);
    button.onclick = () => {
      input.value = draft;
      input.dispatchEvent(new Event("input"));
      input.focus();
      input.setSelectionRange(draft.length, draft.length);
    };
    starters.append(button);
  }
  const reset = el(`<button type="button" class="cbtn" hidden>${t("Start over")}</button>`);
  reset.onclick = () => {
    welcome(root);
    root.querySelector("textarea")!.focus();
  };
  box.append(starters, reset);
}

function queue(root: HTMLElement) {
  const box = thread(
    root,
    `<div class="outbox" role="log"></div>
    <button type="button" class="cbtn">${
      tr("Deliver queued messages", "Доставить сообщения", "发送排队的消息")
    }</button>`,
  );
  const list = box.querySelector<HTMLElement>(".outbox")!;
  const deliver = box.querySelector("button")!;
  function enqueue(text: string) {
    list.append(el(`<div class="b me sending">${typed(text)}<span class="on-way">${t("Sending…")}</span></div>`));
    list.scrollTop = list.scrollHeight;
    deliver.disabled = false;
  }
  enqueue(tr("Check the tide logs for May.", "Проверь данные о приливах за май.", "检查五月的潮汐记录。"));
  enqueue(tr("Include both stations.", "Нужны обе станции.", "请包含两个站点。"));
  const input = composer(box, enqueue, [{ name: "pier.csv", size: 14577 }, { name: "bay.csv", size: 8532 }]);
  input.value = tr("Highlight missing dates.", "Отметь пропущенные даты.", "请标出缺失的日期。");
  deliver.onclick = () => {
    for (const item of list.querySelectorAll(".sending")) {
      item.classList.remove("sending");
      item.querySelector(".on-way")!.textContent = tr("Delivered", "Доставлено", "已送达");
    }
    deliver.disabled = true;
    input.focus();
  };
}

function streaming(root: HTMLElement) {
  const steps = [
    tr("Read pier.csv", "Изучен pier.csv", "已读取 pier.csv"),
    tr("Read bay.csv", "Изучен bay.csv", "已读取 bay.csv"),
    tr("Matched dates for May", "Сопоставлены даты за май", "已匹配五月的日期"),
    tr("Checked 62 measurements", "Проверены 62 замера", "已检查 62 次测量"),
  ].map((text, seq) => ({ text, seq, at: 0, agent: "lead" }));
  const rows = steps.map(({ text }, i) =>
    `<div class="${i < 2 ? "earlier" : ""}">
    <div class="step" data-state="done"><span class="sm" role="img" aria-label="${
      t("Done")
    }">${ICON.check}</span>${text}</div>
  </div>`
  );
  const box = thread(
    root,
    `${prompt(tr("Did we miss any days?", "Есть пропущенные дни?", "有没有遗漏的日期？"))}
    <div class="b cora live">
      <div class="steps">
        <button type="button" class="work-more" aria-expanded="false" title="${t("Earlier steps")}">
          ${ICON.next}<span>${summary(steps.slice(0, 2))}</span>
        </button>${rows.join("")}
      </div>
      <div class="say" aria-live="off"></div>
    </div>
    <button type="button" class="cbtn"></button>`,
  );
  const trace = box.querySelector<HTMLButtonElement>(".work-more")!;
  trace.onclick = () => trace.setAttribute("aria-expanded", String(trace.getAttribute("aria-expanded") !== "true"));
  const say = box.querySelector<HTMLElement>(".say")!;
  const play = box.querySelector<HTMLButtonElement>(".cbtn")!;
  const text = tr(
    "Both stations recorded **all 31 days** in May.\n\nThe pier recorded its highest tide on May 12. The bay peaked one day later.",
    "Обе станции вели замеры **все 31 день** мая.\n\nУ пирса самый высокий прилив отмечен 12 мая, а в бухте на день позже.",
    "两个站点都有五月**全部 31 天**的记录。\n\n码头的最高潮位出现在五月十二日，海湾则晚了一天。",
  );
  let timer = 0;
  let end = reduced ? text.length : 0;
  const draw = () => {
    const done = end >= text.length;
    if (done) {
      clearInterval(timer);
      timer = 0;
    }
    html(
      say,
      md(text.slice(0, end)) + (done ? "" : '<span class="typing" aria-hidden="true"><i></i><i></i><i></i></span>'),
    );
    play.textContent = done
      ? tr("Replay response", "Повторить ответ", "回放回复")
      : timer
      ? tr("Pause", "Пауза", "暂停")
      : t("Continue");
  };
  play.onclick = () => {
    if (timer) {
      clearInterval(timer);
      timer = 0;
    } else {
      if (end >= text.length) end = 0;
      timer = setInterval(() => {
        end += 2;
        draw();
      }, 100);
    }
    draw();
  };
  draw();
  const observer = new IntersectionObserver(([entry]) => {
    if (entry.isIntersecting && !timer && !end && !reduced) play.click();
  });
  observer.observe(box);
  return () => {
    observer.disconnect();
    clearInterval(timer);
  };
}

function markdown(root: HTMLElement) {
  const station = tr("Station", "Станция", "站点");
  const low = tr("Low", "Мин.", "最低");
  const high = tr("High", "Макс.", "最高");
  const table = `| ${station} | ${low} | ${high} |\n| --- | ---: | ---: |\n| Pier | 0.4 | 3.6 |\n| Bay | 0.6 | 2.9 |`;
  const note = tr("**Note** All heights are in metres.", "**Замеры** приведены в метрах.", "**注意** 高度单位为米。");
  const box = thread(
    root,
    `
    ${prompt(tr("Compare the tides.", "Сравни приливы.", "比较潮汐。"))}
    ${reply(`${table}\n\n> ${note}`)}
    ${prompt(tr("What’s the range at the pier?", "Каков размах у пирса?", "码头的潮差是多少？"))}
    ${reply("Δh = 3.6 − 0.4 = **3.2 m**\n\n```js\nfunction range(high, low) {\n  return high - low;\n}\n```")}
  `,
  );
  codeButtons(box.querySelectorAll<HTMLPreElement>(".say pre"));
}

function recovery(root: HTMLElement, offline: boolean) {
  const box = thread(
    root,
    offline
      ? `<div class="bar-l quiet-l down">
        <span class="bar-t" role="status">${
        t("Can’t connect to Io. Check that the computer running Io is online.")
      }</span>
        <button class="cbtn" type="button">${t("Try now")}</button>
      </div>`
      : `<div class="b cora fail"><div class="said-io"><span class="fm" aria-hidden="true"></span>
        <div><p role="status">${tr("The model timed out.", "Модель не ответила вовремя.", "模型响应超时。")}</p>
          <div class="fail-actions"><button class="s-link" type="button" data-fail="retry">${
        t("Try again")
      }</button></div>
          <details class="why"><summary>${t("Details")}</summary><div class="quote">504 Gateway Timeout</div></details>
        </div>
      </div></div>`,
  );
  const status = box.querySelector<HTMLElement>('[role="status"]')!;
  const button = box.querySelector("button")!;
  const message = status.textContent, label = button.textContent;
  let timer = 0;
  button.onclick = () => {
    if (button.getAttribute("aria-disabled") === "true") return;
    if (timer) {
      timer = 0;
      status.textContent = message;
      button.textContent = label;
      box.classList.remove("recovering");
      return;
    }
    button.setAttribute("aria-disabled", "true");
    status.textContent = offline ? t("Reconnecting…") : t("Working");
    box.classList.add("recovering");
    timer = setTimeout(() => {
      status.textContent = offline ? t("Connected.") : tr("Report saved.", "Отчёт сохранён.", "报告已保存。");
      button.textContent = t("Start over");
      button.removeAttribute("aria-disabled");
    }, 1400);
  };
  return () => clearTimeout(timer);
}

export const conversation: Specimen[] = [
  {
    id: "welcome",
    get title() {
      return tr("Shore welcome", "Приветствие", "欢迎页");
    },
    keywords: "empty starters composer",
    render: welcome,
  },
  {
    id: "streaming",
    get title() {
      return tr("Streaming & thinking", "Ответ и ход работы", "流式回复与思考过程");
    },
    keywords: "active response trace collapsed expanded steps",
    render: streaming,
  },
  {
    id: "markdown",
    get title() {
      return tr("Rich conversation", "Диалог с разметкой", "富文本对话");
    },
    keywords: "multi-turn markdown table code copy callout math",
    render: markdown,
  },
  {
    id: "queue",
    get title() {
      return tr("Attachments & queue", "Вложения и очередь", "附件与队列");
    },
    keywords: "composer queued messages draft sending",
    render: queue,
  },
  {
    id: "retry",
    get title() {
      return tr("Failed response", "Ошибка ответа", "回复失败");
    },
    keywords: "error retry details",
    render: (root) => recovery(root, false),
  },
  {
    id: "reconnect",
    get title() {
      return tr("Connection lost", "Связь прервана", "连接中断");
    },
    keywords: "disconnected reconnecting offline banner",
    render: (root) => recovery(root, true),
  },
];
