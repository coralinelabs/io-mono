import { mkdirSync, writeFileSync } from "node:fs";
import { withGallery } from "../browser.mjs";
import { here } from "../server.mjs";
import { staticAudit } from "./static.mjs";
import { interactiveAudit } from "./interactive.mjs";
import { responsiveAudit } from "./responsive.mjs";

const checks = [await staticAudit()];
let version;
await withGallery(async (browser, url) => {
  version = browser.version();
  for (const audit of [interactiveAudit, responsiveAudit]) {
    try {
      checks.push(await audit(browser, url));
    } catch (error) {
      const message = audit.name + " failed\n\n```\n" + error.message + "\n```";
      checks.push({ failures: [message], markdown: message });
      console.error(error);
    }
  }
});
const failures = checks.flatMap((row) => row.failures);
const summary = failures.length
  ? "**Failed** with " + failures.length + " findings."
  : "**Passed** with no unresolved findings in the checks below.";
const report = [
  "# Shore zero-stub audit",
  summary + " Run `npm run audit` in `app/gallery` to reproduce the checks. Browser checks used Chromium " + version +
  ".",
  "The first pass identified 16 unreferenced CSS class names. Review confirmed obsolete folder, account, welcome, screen, keyboard, decision and setup selectors. These were removed while keeping the active selectors in shared rules. The helper list also extended 5 px beyond its preview area. It now uses the card margins.",
  "Visual review of the 24 captures in the [screenshot matrix](../screenshots/README.md) led to two more changes. Completed steps use the app’s check icon so their appearance no longer depends on a font glyph. The code example now fits on a phone across multiple lines. See the [accessibility audit](a11y.md) for contrast, keyboard, focus and reduced motion results.",
  ...checks.map((row) => row.markdown.trim()),
].join("\n\n") + "\n";
mkdirSync(here + "reports", { recursive: true });
writeFileSync(here + "reports/zero-stub-audit.md", report);
console.log(summary);
if (failures.length) {
  console.error(failures.join("\n"));
  process.exitCode = 1;
}
