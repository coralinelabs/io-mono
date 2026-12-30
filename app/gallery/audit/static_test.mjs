import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import test from "node:test";
import { staticAudit } from "./static.mjs";

test("static review locates seeded UI faults and accepts input hints and dynamic class names", async (t) => {
  const before = await staticAudit();
  const read = fs.readFile;
  const lines = [
    'const row = `<button data-go="fake-widget"></button><a href="#"></a>`;',
    'const button = document.createElement("button");',
    "button.onclick = () => { /* empty */ };",
    'button.addEventListener("click", function () {',
    "  return;",
    "});",
    't("Missing test translation");',
    "// TODO FIXME placeholder stub not implemented",
    'const field = `<input placeholder="Search" class="generated-${mode}">`;',
  ];
  // Exercise the real directory walk and parser. Only the returned strings change.
  t.mock.method(fs, "readFile", async (path, options) => {
    const content = await read(path, options);
    if (path.endsWith("/app.css")) return content + "\n.seeded-orphan, .generated-dark { color: red }";
    if (path.endsWith("/src/island.ts")) return content + "\n" + lines.join("\n");
    return content;
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  const after = await staticAudit();
  const faults = after.failures.filter((item) => !before.failures.includes(item));
  const expected = [
    "Unclassified TODO marker",
    "Unclassified FIXME marker",
    "Unclassified placeholder marker",
    "Unclassified stub marker",
    "Unclassified not implemented marker",
    "Inert href",
    'Unknown translation "Missing test translation"',
    "Empty event handler",
    "Empty event handler",
    "Missing Island action fake-widget",
    "Unreferenced CSS class .seeded-orphan",
  ];
  for (const fault of faults) assert.match(fault, /^app\/(?:src\/island\.ts|app\.css):\d+ — /);
  assert.deepEqual(faults.map((fault) => fault.split(" — ")[1]).sort(), expected.sort());
  assert.match(after.markdown, /Possible generated class \.generated-dark/);
});
