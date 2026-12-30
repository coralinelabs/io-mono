const labels = {
  chat: "5,000 messages",
  csv: "10,000 CSV rows",
  diff: "2,500 diff lines",
  stream: "120 tokens/s",
  studio: "51 Studio nodes",
};

function fixed(n) {
  return n.toFixed(1);
}

function comparison(before, current) {
  if (!before || !current) return "";
  const rows = [];
  const compare = (label, a, b) => {
    const change = a ? (b - a) / a * 100 : null;
    rows.push(`| ${label} | ${fixed(a)} | ${fixed(b)} | ${change == null ? "—" : fixed(change) + "%"} |`);
  };
  for (const [name, label] of Object.entries(labels)) {
    const a = before.tests[name], b = current.tests[name];
    compare(label + " · mount (ms)", a.mount.mountMs, b.mount.mountMs);
    if (name === "csv") {
      compare("CSV sort (ms)", a.actions.sortMs, b.actions.sortMs);
      compare("Mean filter key (ms)", a.actions.meanKeyMs, b.actions.meanKeyMs);
    } else {
      compare(label + " · FPS", a.work.fps, b.work.fps);
    }
  }
  return `## Before and after

The baseline ran at ${before.captured} in Chromium ${before.chromium} with ${
    fixed(before.idle.fps)
  } FPS at idle. Changes are relative to that single run. Lower latency and higher FPS are preferable.

| Metric | Before | After | Change |
| --- | ---: | ---: | ---: |
${rows.join("\n")}

The current implementation avoids filtering a moving full-screen layer behind the opaque Shore canvas. Glass surfaces retain their own backdrop blur. The browser defers layout of older offscreen chat turns while preserving decision cards. CSV filtering retains matching rows in place as a search narrows.

`;
}

export function markdown({ before, current }) {
  const run = current ?? before;
  const { csv, chat, stream, studio, diff } = run.tests;
  const rows = (describe) => Object.entries(run.tests).map(([name, test]) => describe(labels[name], test)).join("\n");
  return `# Shore UI performance benchmark

${run.captured} · Chromium ${run.chromium} · Node ${run.node} · ${run.deno} · Navy, ${run.viewport.width} × ${run.viewport.height} CSS pixels. Chromium ran with GPU acceleration disabled. The Shore backdrop alone measured ${
    fixed(run.idle.fps)
  } FPS during a 1.2-second calibration.

${comparison(before, current)}## Initial render

Mount includes fixture generation and two animation frames. Sync covers the synchronous portion only. Nodes count the live document tree, including text. Heap is the JavaScript memory in use reported by CDP before interactions, without forced garbage collection.

| Workload | Sync (ms) | Mount (ms) | DOM nodes | Heap (MiB) | Tasks >50 ms |
| --- | ---: | ---: | ---: | ---: | ---: |
${
    rows((label, { mount: m }) =>
      `| ${label} | ${fixed(m.syncMs)} | ${fixed(m.mountMs)} | ${m.domNodes} | ${
        m.heapBytes == null ? "n/a" : fixed(m.heapBytes / 1048576)
      } | ${m.longTasks} |`
    )
  }

## Interactions

| Workload | Duration (ms) | FPS | p95 frame (ms) | Missed frames | Tasks >50 ms | Blocking (ms) | Layouts | Layout (ms) | CLS |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
${
    rows((label, { work: w }) =>
      `| ${label} | ${fixed(w.durationMs)} | ${fixed(w.fps)} | ${
        fixed(w.p95FrameMs)
      } | ${w.missedFrames} | ${w.longTasks} | ${fixed(w.blockingMs)} | ${w.layouts} | ${
        fixed(w.layoutMs)
      } | ${w.cls} |`
    )
  }

- ChatView rendered 2,500 user and assistant pairs. The scroll traversed ${chat.actions.distance} px.
- The CSV viewer sorted 10,000 readings numerically in **${fixed(csv.actions.sortMs)} ms**. Typing \`pier 0\` took **${
    fixed(csv.actions.meanKeyMs)
  } ms** per key on average, with a maximum of ${
    fixed(csv.actions.worstKeyMs)
  } ms. The parser read four files of 2,500 rows within the app's per-file limits. One table handled all sorting and filtering.
- The diff traversed ${diff.actions.distance} px across ten files, each with 125 removed and 125 added lines. The workload renders every change at once, beyond the app's normal 200-change page.
- The stream delivered ${stream.actions.tokens} markdown pieces, 75 code fences and ${stream.actions.thinkingUpdates} thinking updates over ${
    fixed(stream.work.durationMs / 1000)
  } s. The final formatted output must match the complete source. Each synthetic token directly invokes ChatView, exceeding the normal app delivery rate of at most one delta refresh per animation frame.
- A 48-step pointer drag panned the canvas ${studio.actions.pan.x} × ${studio.actions.pan.y} px in ${
    fixed(studio.actions.pan.dragMs)
  } ms including Playwright dispatch. Six zoom operations took up to ${
    fixed(studio.actions.worstZoomMs)
  } ms. Three complete 17-node Studio maps share a board to respect production graph limits.

## Web bundle budgets

| Asset | Bytes | Limit | Gzip bytes | Gzip limit | Result |
| --- | ---: | ---: | ---: | ---: | --- |
${
    run.assets.map((a) =>
      `| ${a.file} | ${a.raw} | ${a.rawLimit} | ${a.gzip} | ${a.gzipLimit} | ${a.pass ? "Pass" : "Over budget"} |`
    ).join("\n")
  }

Exact byte lengths of the minified Deno browser IIFE from app/src/main.ts and the unchanged bytes of app/app.css. Counts exclude the deployment-specific installer and domain prelude, fonts, images and gallery code. Each file is gzipped independently at level 9. The runner exits unsuccessfully if either budget is exceeded.

## Method and reproduction

Run \`node bench/run.mjs\` in app/gallery with the Playwright browser installed. Pass \`--baseline\` to deliberately replace the reference measurement before a change. Each workload gets a fresh page. Full samples, counters and reference data are in [the JSON report](perf-benchmark.json).

Smooth scroll follows a cosine curve over 2.4 seconds. FPS uses animation frame callbacks, and missed frames are estimated by rounding each interval to 60 Hz slots (16.67 ms budget). Input latency spans the event through the second animation frame. PerformanceObserver measures tasks over 50 ms, their excess duration, and the largest cumulative layout shift session excluding recent input. CDP reports layout work. These are headless diagnostics and depend on browser, CPU, graphics and background load.
`;
}
