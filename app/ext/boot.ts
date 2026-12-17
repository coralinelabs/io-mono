// Firefox only (scripted.ts): after the page script, at a new document's start, in every tab of a normal window while
// a grant stands. It asks the background whether this tab is the agent's, and shows the overlay with her name (and
// holds the person's input while she acts) only if it is; elsewhere it takes the page script out again at once. It
// reads nothing of the page, and the question says nothing: the background goes by which tab the browser says it
// came from.
(async () => {
  const w = globalThis as unknown as {
    __io?: { show(name?: string): unknown; end(): unknown };
    browser: { runtime: { sendMessage(m: unknown): Promise<unknown> } };
  };
  try {
    const mine = await w.browser.runtime.sendMessage({ t: "mine?" }) as { name?: string } | false;
    if (mine && typeof mine.name === "string") w.__io?.show(mine.name);
    else w.__io?.end();
  } catch {
    w.__io?.end(); // (the extension went away)
  }
})();
