import { Chat, Roster } from "../../../src/core/log.ts";
import { ChatView } from "../../src/chat.ts";
import { Conversation } from "../../src/model.ts";
import { html, S } from "../../src/page.ts";
import { md } from "../../src/text.ts";

// One ChatView per benchmark page, just as in the app. Fail immediately if the fixture
// accidentally exercises a signed action, session or workspace that it does not provide.
function unexpected(): never {
  throw new Error("Unexpected workspace action during a read-only chat benchmark");
}

let live: { view: ChatView; conversation: Conversation } | undefined;

export function mountChat(root: HTMLElement, streaming: boolean): HTMLElement {
  html(
    root,
    `<main class="chat" id="chat" aria-label="Conversation">
    <div class="scroller" id="scroller">
      <div class="column" id="column">
        <div class="history" id="history"></div>
        <div class="tear" id="tear" hidden><svg><path></path></svg><span></span></div>
        <div class="now" id="now" aria-live="polite"></div>
        <div class="room" id="room"></div>
      </div>
    </div>
    <div class="dock" id="dock"><div class="composer"><textarea rows="2" aria-label="Message Cora"></textarea></div></div>
  </main>`,
  );
  const conversation = new Conversation();
  const logs = { chat: new Chat("gallery"), roster: new Roster("gallery", "gallery") };
  const now = Date.now();
  S.me = "gallery";
  S.agents = [{ name: "lead", state: streaming ? "working" : "idle" }];
  S.live.clear();
  const count = streaming ? 1 : 2500;
  for (let n = 0; n < count; n++) {
    const first = { seq: n * 2, at: now - (count - n) * 10_000 };
    const last = { seq: first.seq + 1, at: first.at + 5000 };
    const text = streaming
      ? "Summarize all 75 stations with code samples."
      : `Check the latest tide at station ${n + 1}.`;
    const range = ((n % 43 + 7) / 10).toFixed(1);
    const reply = `**Station ${n + 1}** recorded a tidal range of \`${range} m\`.` +
      (n % 5 === 0 ? `\n\n\`\`\`js\nconst range = ${range};\n\`\`\`` : " Both readings were recorded at the pier.");
    conversation.turns.push({
      n,
      first,
      last: streaming ? first : last,
      you: { ...first, by: { kind: "you", device: S.me }, text },
      steps: [],
      items: streaming ? [] : [{ kind: "say", line: { ...last, by: { kind: "agent", name: "lead" }, text: reply } }],
    });
  }
  conversation.last = conversation.turns.at(-1)!.last;
  const view = new ChatView(() => conversation, () => ({ live: true, now, confirmed: -1, logs }), {
    openFile: unexpected,
    decide: unexpected,
    revoke: unexpected,
    stop: unexpected,
    answer: unexpected,
    giveSecret: unexpected,
    useModel: unexpected,
    preferences: unexpected,
    device: unexpected,
    model: unexpected,
    retryTurn: unexpected,
    explain: unexpected,
  });
  live = streaming ? { view, conversation } : undefined;
  view.renderAll(true);
  return view.scroller;
}

// Synthetic tokens are repeatable pieces of markdown, including punctuation and fenced code.
// Schedule against a monotonic deadline to avoid compounded timer drift under load.
export async function stream() {
  if (!live) throw new Error("Mount the streaming fixture first");
  const { view, conversation } = live;
  const turn = conversation.answering()!;
  const chunks = Array.from({ length: 75 }, (_, i) => [
    "**Station",
    " " + (i + 1),
    "**",
    " recorded",
    " a",
    " tidal",
    " range",
    " of",
    " 3.2",
    " m.",
    "\n\n```js\n",
    "const",
    " station",
    " = ",
    (i + 1) + ";",
    "\n```\n\n",
  ]).flat();
  if (chunks.length !== 1200) throw new Error("Expected 120 tokens/s for 10s");
  let text = "", tokens = 0, thinkingUpdates = 0;
  const start = performance.now();
  while (tokens < chunks.length) {
    const wait = start + (tokens + 1) * 1000 / 120 - performance.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    if (tokens % 30 === 0) {
      turn.steps[0] = {
        agent: "lead",
        seq: 1,
        at: Date.now(),
        state: "running",
        text: `Checking tide series ${++thinkingUpdates}`,
      };
    }
    text += chunks[tokens++];
    S.live.set("lead", text);
    view.live();
  }
  // ChatView coalesces expensive updates. Wait for the last rendered block, not just token delivery.
  const expected = document.createElement("template");
  html(expected, md(text));
  const deadline = performance.now() + 2000;
  while (view.now.querySelector(".live .say")?.innerHTML !== expected.innerHTML) {
    if (performance.now() > deadline) throw new Error("The final streamed markdown did not reach the DOM");
    await new Promise(requestAnimationFrame);
  }
  return { tokens, thinkingUpdates };
}
