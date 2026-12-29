// Isolated, text-only homepage chat. No tools, account or trial credentials.
import guide from "../../site/io/answers.json" with { type: "json" };
import { recordQuestion, startCleanup } from "./retention.ts";
import { describePage, isPage, type Page } from "./page.ts";

// Keep the host's spelling consistent even when the model starts a sentence with it.
const words = guide.find((doc) => doc.id === "home-model")?.brandWords;
const brand = words && new RegExp("\\b" + words.map(RegExp.escape).join("[ \\t]*") + "\\b", "gi");

const model = "mistral-5-nano";
const endpoint = `http://127.0.0.1:18000/m/${model}/v1/chat/completions`;
const intro =
  `You're Cora in the live chat on Io’s homepage. Be cheerful, candid and specific. Answer in the visitor’s language. You can also help with writing, ideas and code. Don’t pitch Io or add unrelated information.
When asked about your identity or model, always begin “This pre-alpha preview runs Mistral 5 Nano” in the visitor’s language. Name the host and mention the upcoming in-house Cora model. No date announced.
Here you only have text, public page details and this chat’s context. No screen, files, accounts or tools. Never ask for secrets or claim actions. For Io use only the page and guide below. Name the GitHub repository when asked for the code. Never guess prices, vendors or platform support. Don’t promise exact control over agents or sharing.
`;
const style =
  "\nReply in 1-3 short sentences. Use a few steps if needed. No extra topics, filler, Markdown, links, em dashes or closing questions. For questions about the visible page, answer about this demo first.";

const essentials = ["what-is-io", "home-privacy", "app-privacy", "other-agents", "home-brief", "home-model", "source"];
// Segment Han text before matching the same vocabulary as the guide. Punctuation and words in
// other scripts remain separate. Keep aliases out of the model prompt and its byte budget.
const chinese = new Intl.Segmenter("zh", { granularity: "word" });
const topics = guide.map((doc) => ({
  doc,
  fact: (doc.answer.startsWith("Yes.") ? doc.question + " " : "") + doc.answer + "\n",
  words: new Set([...keywords(doc.question), ...keywords(doc.aliases ?? ""), ...(doc.linkTerms ?? [])]),
  details: keywords(doc.answer),
}));

function keywords(text: string) {
  const normalized = text.normalize("NFKC").toLowerCase().replaceAll("ё", "е");
  const tokens = (normalized.match(/[\p{L}\p{N}]+/gu) ?? []).flatMap((part) =>
    /\p{Script=Han}/u.test(part)
      ? Array.from(chinese.segment(part)).filter((w) => w.isWordLike).map((w) => w.segment)
      : [part]
  );
  return new Set(
    tokens.filter((word) =>
      !/^(?:a|an|the|io|cora|is|are|and|or|it|my|do|does|i|on|in|can|how|to|what|from|for|of|where|why|who|you|your|if|this|which|there|when|at|that|she|her|with|be|about|use|me|so|would|could|will|should|did|its|have|has|get|s|t|as|give|they|tell|here|up|them)$/
        .test(word)
    ).map((word) => word.length > 4 ? word.replace(/s$/, "") : word),
  );
}

// Prefer distinctive terms like "vault" over terms found in many answers.
const weights = new Map<string, number>();
for (const t of topics) {
  for (const w of new Set([...t.words, ...t.details])) weights.set(w, (weights.get(w) ?? 0) + 1);
}
function rank(question: string, previous: string) {
  const current = keywords(question), last = keywords(previous);
  return topics.map((topic) => {
    const exact = topic.doc.question.toLowerCase() === question.trim().toLowerCase();
    let score = exact ? 1000 : 0, matches = 0;
    for (const w of new Set([...current, ...last])) {
      const value = topic.words.has(w) ? 3 : topic.details.has(w) ? 1 : 0;
      if (current.has(w) && topic.words.has(w)) matches++;
      if (value) score += value * (current.has(w) ? 1 : .25) / Math.sqrt(weights.get(w)!);
    }
    // A short question like “GitHub?” can identify a guide entry by itself.
    const short = current.size === 1 && topic.doc.linkTerms?.some((w) => current.has(w)) === true;
    // Prefer that explicit match over other questions that mention the same word.
    return { topic, score: short ? 1000 : score, link: exact || matches >= 2 || short };
  }).sort((a, b) => b.score - a.score);
}

type Turn = [question: string, reply: string];
const bytes = new TextEncoder();
const size = (text: string) => bytes.encode(text).length;

// Preserve every turn and its roles, even with long or heavily escaped text.
// Only shorten oversized messages, keeping each one's beginning and end.
function fitHistory(turns: Turn[], fits: (turns: Turn[]) => boolean) {
  if (fits(turns)) return turns;
  const points = turns.map((pair) => pair.map((text) => Array.from(text)));
  function shorten(chars: string[], n: number) {
    return chars.length <= 2 * n + 1 ? chars.join("") : chars.slice(0, n).join("") + "…" + chars.slice(-n).join("");
  }
  let low = 1, high = 801;
  const cut = (n: number) => points.map(([q, a]): Turn => [shorten(q, n), shorten(a, n)]);
  while (low + 1 < high) {
    const n = Math.floor((low + high) / 2);
    if (fits(cut(n))) low = n;
    else high = n;
  }
  return cut(low);
}

// Only this process can open a context. The tab cannot supply assistant
// turns, system messages or a counter to continue past the fourth reply.
const lifetime = 30 * 60_000;
const contextKey = crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);

async function seal(turns: Turn[]) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const expires = Date.now() + lifetime;
  const encode = (recent: Turn[]) => bytes.encode(JSON.stringify({ expires, recent }));
  const plain = encode(fitHistory(turns, (t) => encode(t).length <= 4096));
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await contextKey, plain);
  return btoa(String.fromCharCode(...iv, ...new Uint8Array(data)));
}

async function openContext(token: string): Promise<Turn[] | null> {
  try {
    const data = Uint8Array.from(atob(token), (c) => c.charCodeAt(0));
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: data.subarray(0, 12) },
      await contextKey,
      data.subarray(12),
    );
    const { expires, recent } = JSON.parse(new TextDecoder().decode(plain));
    return expires > Date.now() && recent.length < 4 ? recent : null;
  } catch {
    return null;
  }
}

function prepare(question: string, history: Turn[], page?: Page) {
  const ranked = rank(question, history.at(-1)?.[0] ?? "");
  // Only the public guide can supply a link. Never treat model prose as markup or navigation.
  const answer = ranked[0].link ? ranked[0].topic.doc.id : null;
  const scene = describePage(page);
  const encode = (facts: string, turns: Turn[]) =>
    JSON.stringify({
      model,
      messages: [
        {
          role: "system",
          content: intro + scene +
            `Prompt ${history.length + 1} of 4 in this chat. Use the previous turns below for follow-ups.\n` + facts +
            style,
        },
        ...turns.flatMap(([q, a]) => [{ role: "user", content: q }, { role: "assistant", content: a }]),
        { role: "user", content: question },
      ],
      temperature: 0.4,
      max_tokens: 512,
      stream: false,
      store: false,
      reasoning_effort: "low",
    });
  // The local router may spool requests of 8 KiB or more to disk. Reserve
  // core facts and the best match first, then history and related topics.
  const keep = new Set(topics.filter((t) => essentials.includes(t.doc.id) || t === ranked[0].topic));
  const facts = () => topics.filter((t) => keep.has(t)).map((t) => t.fact).join("");
  const required = facts();
  const turns = fitHistory(history, (t) => size(encode(required, t)) < 8192);
  let budget = 8191 - size(encode(required, turns));
  for (const { topic } of ranked) {
    if (keep.has(topic)) continue;
    const cost = size(JSON.stringify(topic.fact)) - 2;
    if (cost > budget) continue;
    keep.add(topic);
    budget -= cost;
  }
  const body = encode(facts(), turns);
  if (size(body) >= 8192) throw new Error("Guide too large");
  return { body, answer };
}

export async function respond(
  question: string,
  signal: AbortSignal = AbortSignal.timeout(10_000),
  post: typeof fetch = fetch,
  history: Turn[] = [],
  page?: Page,
): Promise<{ text: string; answer: string | null }> {
  const { body, answer } = prepare(question, history, page);
  const response = await post(endpoint, {
    method: "POST",
    redirect: "error",
    headers: {
      "content-type": "application/json",
      "x-ganymede-caller": "io-homepage",
      "x-priority": "realtime",
      "x-timeout-ms": "10000",
    },
    body,
    signal,
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error("Model unavailable");
  }
  const choice = (await response.json())?.choices?.[0];
  const value = choice?.message?.content;
  if (typeof value !== "string" || !value.trim() || value.length > 1599 || value.includes("\0")) {
    throw new Error("Invalid model response");
  }
  const text = brand && words ? value.replace(brand, words.join("")) : value;
  if (choice.finish_reason === "length") {
    // Keep a useful partial answer if the model runs out of room.
    return { text: text.trimEnd() + "…", answer };
  }
  if (choice.finish_reason !== "stop") throw new Error("Incomplete model response");
  return { text: text.trim(), answer };
}

type RecordQuestion = (question: string) => Promise<void>;
type Respond = (question: string, signal: AbortSignal, history: Turn[], page?: Page) => ReturnType<typeof respond>;
type Reply = {
  id: string;
  answer: string | null;
  text?: string;
  turn?: number;
  context?: string;
  error?: true;
  expired?: true;
};
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

/** Share the two inference slots across reconnects. Only the Worker queues prompts. */
export function receiver(
  record: RecordQuestion,
  reply: Respond = (q, signal, history, page) => respond(q, signal, fetch, history, page),
) {
  const busy = new Set<string>();
  return async (raw: string, closed: AbortSignal): Promise<Reply | undefined> => {
    if (raw.length > 9000 || closed.aborted) return;
    let request;
    try {
      request = JSON.parse(raw);
    } catch {
      return;
    }
    const { id, question, context, page } = request ?? {};
    if (typeof id !== "string" || !uuid.test(id) || busy.has(id)) return;
    const error = { id, answer: null, error: true } as const;
    if (
      typeof question !== "string" || !question.trim() || question.length > 500 || question.includes("\0") ||
      (page !== undefined && !isPage(page)) ||
      (context !== undefined && (typeof context !== "string" || context.length > 5500)) || busy.size >= 2
    ) {
      return error;
    }
    busy.add(id);
    const signal = AbortSignal.any([closed, AbortSignal.timeout(10_000)]);
    try {
      const history = context === undefined ? [] : await openContext(context);
      if (!history) return { id, answer: null, expired: true };
      signal.throwIfAborted();
      await record(question);
      signal.throwIfAborted();
      const result = await reply(question, signal, history, page);
      signal.throwIfAborted();
      const turn = history.length + 1;
      const next = turn === 4 ? undefined : await seal([...history, [question, result.text]]);
      return { id, ...result, turn, context: next };
    } catch {
      return error;
    } finally {
      busy.delete(id);
    }
  };
}

/** Send text pings for the hibernating Worker. Stop in-flight work on disconnect. */
export function serve(socket: WebSocket, receive: ReturnType<typeof receiver>): Promise<void> {
  return new Promise((resolve) => {
    const closed = new AbortController();
    let pulse: ReturnType<typeof setInterval> | undefined;
    let deadline = setTimeout(end, 15_000);
    function end() {
      if (closed.signal.aborted) return;
      closed.abort();
      clearInterval(pulse);
      clearTimeout(deadline);
      socket.close();
      resolve();
    }
    function send(text: string) {
      if (socket.readyState !== WebSocket.OPEN) return end();
      try {
        socket.send(text);
      } catch {
        end();
      }
    }
    socket.onclose = socket.onerror = end;
    socket.onopen = () => {
      if (closed.signal.aborted) return;
      clearTimeout(deadline);
      console.info("Welcome origin connected");
      pulse = setInterval(() => {
        deadline = setTimeout(end, 15_000);
        send("ping");
      }, 30_000);
    };
    socket.onmessage = ({ data }) => {
      if (data === "pong") return clearTimeout(deadline);
      if (typeof data !== "string") return;
      void receive(data, closed.signal).then((reply) => {
        if (reply && !closed.signal.aborted) send(JSON.stringify(reply));
      });
    };
  });
}

if (import.meta.main) {
  const address = Deno.env.get("IO_WELCOME_URL");
  const key = Deno.env.get("WELCOME_KEY");
  if (!address || !key || key.length < 40 || /\s/.test(key)) {
    throw new Error("Missing or invalid welcome origin configuration");
  }
  const url = new URL(address);
  if (url.protocol !== "wss:" || url.username || url.password || url.search || url.hash) {
    throw new Error("Expected a secure welcome origin URL without credentials, query or fragment");
  }
  await startCleanup();
  const receive = receiver(recordQuestion);
  let delay = 1000;
  while (true) {
    const since = Date.now();
    try {
      await serve(new WebSocket(url, { headers: { authorization: `Bearer ${key}` } }), receive);
    } catch {
      // Never log an exception that might contain headers, a prompt or a response.
    }
    if (Date.now() - since > 30_000) delay = 1000;
    console.warn("Welcome origin disconnected, retrying");
    await new Promise((resolve) => setTimeout(resolve, delay));
    delay = Math.min(30_000, delay * 2);
  }
}
