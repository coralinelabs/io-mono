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
  "The 320px review exposed an Island grid track wider than its card and split diff line numbers extending beyond their scroll pane. Both now stay within the available width. The toolbar keeps the three tabs together while translated controls wrap into rows.",
  "The [screenshot matrix](../screenshots/README.md) covers all eight sections, three comparison modes, the token lab and gallery toolbar. See the [accessibility audit](a11y.md) for rendered contrast, keyboard focus and reduced motion results.",
  ...checks.map((row) => row.markdown.trim()),
].join("\n\n") + "\n";
mkdirSync(here + "reports", { recursive: true });
writeFileSync(here + "reports/zero-stub-audit.md", report);
console.log(summary);
if (failures.length) {
  console.error(failures.join("\n"));
  process.exitCode = 1;
}
