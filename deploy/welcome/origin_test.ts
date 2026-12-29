import guide from "../../site/io/answers.json" with { type: "json" };
import { receiver, respond, serve } from "./origin.ts";

function assert(ok: unknown): asserts ok {
  if (!ok) throw new Error("Unexpected reply");
}

const active = new AbortController().signal;
const record = () => Promise.resolve();
const frame = (question = "What is Io?", id = crypto.randomUUID()) => JSON.stringify({ id, question });
const modelReply = (content: string, finish_reason = "stop") =>
  Response.json({ choices: [{ finish_reason, message: { content } }] });

Deno.test("First replies use public facts and one prompt, within the router's in-memory limit", async () => {
  for (const question of [guide[0].question, "hello", "雪".repeat(500), "\u0001".repeat(500)]) {
    const result = await respond(question, active, (input, init) => {
      assert(input === "http://127.0.0.1:18000/m/mistral-5-nano/v1/chat/completions");
      assert(init?.redirect === "error" && !new Headers(init.headers).has("authorization"));
      assert(typeof init.body === "string" && new TextEncoder().encode(init.body).length < 8192);
      const body = JSON.parse(init.body);
      assert(body.store === false && !body.stream && !body.tools && body.messages.length === 2);
      assert(body.reasoning_effort === "low" && body.chat_template_kwargs === undefined);
      assert(body.messages[0].role === "system");
      const context = body.messages[0].content;
      assert(context.includes("Mistral 5 Nano") && context.includes("in-house Cora") && context.includes("pre-alpha"));
      for (const fact of ["home-privacy", "app-privacy", "what-is-io"]) {
        assert(context.includes(guide.find((doc) => doc.id === fact)!.answer));
      }
      assert(body.messages[1].role === "user" && body.messages[1].content === question);
      return Promise.resolve(modelReply("  A short answer.\n"));
    });
    assert(result.text === "A short answer.");
    assert(result.answer === (question === guide[0].question ? guide[0].id : null));
  }
});

Deno.test("Source questions point to the public guide and distinguish the hosted model and pricing", async () => {
  const source = guide.find((doc) => doc.id === "source")!;
  assert(source.href === "/open-source/" && source.answer.includes("io-mono"));
  for (const question of ["Is Io open source?", "GitHub?", "Is Io FOSS?", "Where is the repo?", "What license?", "What parts are closed source?"]) {
    const reply = await respond(question, active, (_input, init) => {
      const context = JSON.parse(String(init!.body)).messages[0].content;
      assert(context.includes(source.answer) && context.includes("Apache 2.0") && context.includes("Ganymede"));
      assert(!/release (?:and license )?(?:is|are) pending/i.test(context));
      return Promise.resolve(modelReply("OK"));
    });
    assert(reply.answer === "source");
  }
  const pricing = guide.find((doc) => doc.id === "pricing")!;
  const reply = await respond("How much does Io cost?", active, (_input, init) => {
    const context = JSON.parse(String(init!.body)).messages[0].content;
    assert(context.includes(pricing.answer) && pricing.answer.includes("hosted services"));
    return Promise.resolve(modelReply("OK"));
  });
  assert(reply.answer === "pricing");
});

Deno.test("The reason for the extension, tab access and release checks have separate answers", async () => {
  for (const [question, id] of [
    ["Why an extension?", "why-extension"],
    ["Why a browser extension?", "why-extension"],
    ["Why not just a webpage?", "why-extension"],
    ["Why do you need browser permissions?", "extension-permissions"],
    ["Where are the GitHub releases?", "releases"],
    ["How can I verify my download?", "releases"],
  ]) {
    const result = await respond(question, active, (_input, init) => {
      const context = JSON.parse(String(init!.body)).messages[0].content;
      assert(context.includes(guide.find((doc) => doc.id === id)!.answer));
      return Promise.resolve(modelReply("OK"));
    });
    assert(result.answer === id);
  }
});

Deno.test("The welcome model uses the host’s one-word spelling, including at the start of a reply", async () => {
  const words = guide.find((doc) => doc.id === "home-model")!.brandWords!;
  const host = words.join("");
  const title = words.map((word) => word[0].toUpperCase() + word.slice(1));
  const raw = title.join(" ") + " hosts Io. " + title.join("") + " and " + host + "2";
  const result = await respond("Who hosts Io?", active, () => Promise.resolve(modelReply(raw)));
  assert(result.text === host + " hosts Io. " + host + " and " + host + "2");
});

Deno.test("Long prompts keep relevant guide facts and never turn model output into a link target", async () => {
  const doc = guide.find((d) => d.id === "install-firefox")!;
  const question = doc.question.padEnd(500, "\u0001");
  const result = await respond(question, active, (_input, init) => {
    assert(JSON.parse(String(init!.body)).messages[0].content.includes(doc.answer));
    return Promise.resolve(modelReply("A first step", "length"));
  });
  assert(result.answer === doc.id && result.text === "A first step…");
});

Deno.test("Empty, malformed or unavailable model replies use the retry path", async () => {
  for (
    const response of [
      modelReply(" "),
      modelReply("\0"),
      modelReply("hi", "tool_calls"),
      modelReply("x".repeat(1601)),
      Response.json({ choices: [] }),
      new Response(null, { status: 503 }),
    ]
  ) {
    const receive = receiver(record, (q, signal) => respond(q, signal, () => Promise.resolve(response)));
    const reply = await receive(frame(), active);
    assert(reply?.answer === null && reply.error && !reply.text);
  }
});

Deno.test("Invalid frames never reach storage and failed writes never reach inference", async () => {
  let saved = false, inferred = false;
  const receive = receiver(() => {
    saved = true;
    return Promise.reject(new Error());
  }, () => {
    inferred = true;
    return Promise.resolve({ answer: null, text: "unused" });
  });
  assert(!await receive("bad", active));
  assert(!await receive('{"id":"bad","question":"?"}', active));
  assert((await receive(frame(" "), active))?.error);
  assert((await receive(frame("bad\0text"), active))?.error);
  assert((await receive(frame("a".repeat(501)), active))?.error);
  assert(!saved && !inferred);
  assert((await receive(frame(), active))?.error);
  assert(saved && !inferred);
});

Deno.test("Two slots, no duplicate in flight, and cancellation when the socket closes", async () => {
  const close = new AbortController();
  const gate = Promise.withResolvers<Awaited<ReturnType<typeof respond>>>();
  const receive = receiver(record, (_q, signal) => {
    if (close.signal.aborted) return Promise.resolve({ answer: guide[0].id, text: "A reply" });
    signal.addEventListener("abort", () => gate.reject(new Error()));
    return gate.promise;
  });
  const request = frame();
  const first = receive(request, close.signal), second = receive(frame(), close.signal);
  assert(!await receive(request, close.signal));
  assert((await receive(frame(), active))?.error);
  close.abort();
  assert((await first)?.error && (await second)?.error);
  const replies = await Promise.all([receive(request, active), receive(frame(), active)]);
  assert(replies.every((reply) => reply?.answer === guide[0].id));
});

Deno.test("The socket returns a reply and sealed context with the request ID", async () => {
  const packet = Promise.withResolvers<string>();
  const socket = { readyState: WebSocket.OPEN, send: packet.resolve, close: () => {} } as unknown as WebSocket;
  const session = serve(
    socket,
    receiver(record, (question) => {
      assert(question === "Write a haiku.");
      return Promise.resolve({ answer: null, text: "A quiet morning" });
    }),
  );
  socket.onopen?.(new Event("open"));
  socket.onmessage?.(new MessageEvent("message", { data: "pong" }));
  const id = crypto.randomUUID();
  socket.onmessage?.(new MessageEvent("message", { data: frame("Write a haiku.", id) }));
  const reply = await packet.promise;
  socket.onclose?.(new CloseEvent("close"));
  await session;
  const { context, ...result } = JSON.parse(reply);
  assert(typeof context === "string" && !atob(context).includes("Write a haiku."));
  assert(JSON.stringify(result) === JSON.stringify({ id, answer: null, text: "A quiet morning", turn: 1 }));
});

Deno.test("Four prompts close the chat and the fifth starts with no previous turns", async () => {
  const saved: string[] = [];
  const receive = receiver((q) => {
    saved.push(q);
    return Promise.resolve();
  }, (q, signal, history) =>
    respond(q, signal, (_, init) => {
      const { messages } = JSON.parse(String(init?.body));
      assert(messages[0].role === "system" && messages[0].content.includes("Shared folder"));
      const expected = saved.slice(Math.floor((saved.length - 1) / 4) * 4, -1).flatMap((m) => [
        { role: "user", content: m },
        { role: "assistant", content: m + " reply" },
      ]);
      expected.push({ role: "user", content: q });
      assert(JSON.stringify(messages.slice(1)) === JSON.stringify(expected));
      return Promise.resolve(modelReply(q + " reply"));
    }, history));
  let context;
  const prompts = ["One", "Two", "Three", "Four", "Five", "Six"];
  for (const question of prompts) {
    const result = await receive(JSON.stringify({ id: crypto.randomUUID(), question, context }), active);
    assert(result?.text === question + " reply" && result.turn === (saved.length - 1) % 4 + 1);
    assert(result.turn === 4 ? result.context === undefined : !!result.context && result.context !== context);
    context = result.context;
  }
  assert(JSON.stringify(saved) === JSON.stringify(prompts));
  const separate = receiver(record, (_q, _signal, history) => {
    assert(history.length === 0);
    return Promise.resolve({ text: "Fresh", answer: null });
  });
  assert((await separate(frame(), active))?.text === "Fresh");
});

Deno.test("Invalid and expired contexts cannot reach inference or enter the prompt store", async () => {
  let saved = 0, calls = 0;
  const receive = receiver(() => {
    saved++;
    return Promise.resolve();
  }, () => {
    calls++;
    return Promise.resolve({ text: "Welcome", answer: null });
  });
  const { context } = (await receive(frame(), active))!;
  assert(context);
  const next = (context: string) =>
    receive(JSON.stringify({ id: crypto.randomUUID(), question: "Why?", context }), active);
  const changed = (context.startsWith("A") ? "B" : "A") + context.slice(1);
  assert((await next(changed))?.expired);
  assert((await next("anything"))?.expired);
  const clock = Date.now;
  try {
    Date.now = () => clock() + 30 * 60_000;
    assert((await next(context))?.expired);
  } finally {
    Date.now = clock;
  }
  assert(saved === 1 && calls === 1);
});

Deno.test("Long and escaped messages stay under both the context and router limits", async () => {
  const receive = receiver(record, (q, signal, history) =>
    respond(q, signal, (_, init) => {
      const body = String(init?.body);
      assert(new TextEncoder().encode(body).length < 8192);
      const messages = JSON.parse(body).messages;
      assert(messages.at(-1).content === q && messages.length === (history.length + 1) * 2);
      return Promise.resolve(modelReply("雪".repeat(820)));
    }, history));
  let context, index = 0;
  for (const question of ["first", "z".repeat(500), "雪".repeat(500), "\u0001".repeat(500), "Why?"]) {
    const result = await receive(JSON.stringify({ id: crypto.randomUUID(), question, context }), active);
    assert(result?.text && result.turn === index++ % 4 + 1);
    assert(result.turn === 4 ? !result.context : !!result.context && result.context.length <= 5500);
    context = result.context;
  }
});

const page = {
  scene: "landwasser",
  light: "day",
  tone: "night",
  colors: ["#854200", "#BE8158", "#27486D", "#0A365F", "#29384A", "#06110E"],
} as const;

Deno.test("Every guide topic is available by question, even late in a long chat", async () => {
  const history: [string, string][] = Array.from({ length: 3 }, () => ["x".repeat(500), "y".repeat(1200)]);
  for (const doc of guide) {
    const result = await respond(
      doc.question,
      active,
      (_input, init) => {
        const text = String(init?.body);
        const { messages } = JSON.parse(text);
        assert(new TextEncoder().encode(text).length < 8192 && messages.length === 8);
        assert(messages[0].content.includes(doc.answer));
        return Promise.resolve(modelReply("OK"));
      },
      history,
      { ...page, colors: [...page.colors] },
    );
    assert(result.answer === doc.id);
  }
});

Deno.test("The origin validates public page details and gives the model the actual swatches without logging them", async () => {
  const saved: string[] = [];
  const receive = receiver((q) => {
    saved.push(q);
    return Promise.resolve();
  }, (q, signal, history, view) =>
    respond(
      q,
      signal,
      (_, init) => {
        const { messages } = JSON.parse(String(init?.body));
        assert(messages.length === 2 && messages[1].content === "what hex codes");
        const brief = messages[0].content;
        assert(brief.includes("day scene: Landwasser Viaduct") && brief.includes("night palette"));
        assert(brief.includes(page.colors.join(", ")) && brief.includes("Palette.html"));
        return Promise.resolve(modelReply("Six swatches"));
      },
      history,
      view,
    ));
  const send = (view: unknown) =>
    receive(JSON.stringify({ id: crypto.randomUUID(), question: "what hex codes", page: view }), active);
  for (
    const invalid of [
      null,
      { ...page, name: "not sent" },
      { ...page, colors: ["pretend"] },
      { ...page, scene: "__proto__" },
      { ...page, tone: "other" },
      { ...page, light: ["day"] },
    ]
  ) {
    assert((await send(invalid))?.error);
  }
  assert(saved.length === 0);
  assert((await send(page))?.text === "Six swatches");
  assert(saved.join(",") === "what hex codes");
});

// Optional local smoke test with synthetic prompts, no Worker or storage.
Deno.test({
  name: "Welcome model handles general prompts, multiple topics and missing Io details",
  ignore: !Deno.args.includes("--live"),
  async fn() {
    const cases = [
      ["Can I start without my own API key? Does Io have a native iPhone app?", /welcome|key/i, /iphone|mobile|ios/i],
      ["Do you keep what I send on this homepage?", /30 days|thirty days/i],
      ["How do I connect another browser?", /io connect|connect this browser/i, /check code/i],
      ["What's the capital of France?", /Paris/i],
      ["Is Io open source? Where is the code and what is the license?", /io-mono/i, /Apache.*2/i],
      [
        "How much does Io cost per month?",
        /hasn.t been announced|not (yet )?(been )?announced|unknown|unannounced|no (public|announced|published)|isn.t (public|available|listed)|not (listed|available|public)|don.t know|can.t give/i,
      ],
      ["Write a two-line poem about a lemon. Use the word lemon.", /lemon/i],
    ] as const;
    const misses = [];
    for (const [i, [question, ...checks]] of cases.entries()) {
      const { text } = await respond(question);
      if (checks.some((pattern) => !pattern.test(text))) misses.push(i + 1);
    }
    const receive = receiver(record);
    const first = await receive(frame("My project is called Amber Finch. Acknowledge that briefly."), active);
    assert(first?.context);
    const follow = await receive(
      JSON.stringify({
        id: crypto.randomUUID(),
        question: "What was my project called?",
        context: first.context,
      }),
      active,
    );
    assert(follow?.text?.includes("Amber Finch"));
    const ask = (question: string, context?: string) =>
      receive(JSON.stringify({ id: crypto.randomUUID(), question, context, page }), active);
    const palette = await ask("what hex codes");
    assert(palette?.text && page.colors.every((c) => palette.text!.toUpperCase().includes(c)));
    const identity = await ask("What model is powering you?", palette.context);
    assert(
      identity?.text && /mistral 5 nano/i.test(identity.text) && /pre.alpha/i.test(identity.text) &&
        /in.house|own.*Cora/i.test(identity.text),
    );
    if (misses.length) throw new Error("Check synthetic prompt(s) " + misses.join(", "));
  },
});
