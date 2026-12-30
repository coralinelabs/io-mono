import assert from "node:assert/strict";

export async function edgeCases(page) {
  const box = (id) => page.locator('[data-state-id="' + id + '"] .specimen-body');
  for (const locale of ["ru", "zh"]) {
    const panel = box("long-" + locale);
    await panel.locator("summary").click();
    assert.ok(await panel.locator('[lang="' + locale + '"] details[open] p').isVisible());
  }
  for (const id of ["long-path", "long-url"]) {
    const panel = box(id);
    const value = await panel.locator("pre").textContent();
    assert.match(value, /^\S{180}$/);
    await panel.locator(".copy").click();
    await panel.locator(".copy.done").waitFor();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), value);
  }
  assert.match(await box("mixed-script").locator(".say").innerText(), /North Pier.*站点_ID/s);
  assert.ok(await box("nested-notes").locator("ol ul ul blockquote blockquote table").isVisible());

  for (
    const [id, expected] of [
      ["reconnecting", "Both messages delivered"],
      ["rate-limit", "HTTP 200"],
      ["empty-workspace", "No files yet"],
      ["helper-retry", "31 readings"],
      ["phone-320", "Ready to download"],
      ["phone-390", "Draft saved"],
    ]
  ) {
    const panel = box(id);
    const status = panel.locator("[role=status]");
    const initial = await status.innerText();
    if (id === "phone-390") await panel.locator("textarea").fill("Offline note");
    await panel.locator(".cbtn").click();
    assert.ok((await status.innerText()).includes(expected), id);
    if (id === "phone-390") assert.ok(await panel.locator("textarea[readonly]").isVisible());
    await panel.locator(".cbtn").click();
    assert.equal(await status.innerText(), initial);
  }
  const tray = box("attachment-tray");
  for (let i = 16; i > 0; i--) {
    assert.equal(await tray.locator(".chip-x").count(), i);
    await tray.locator(".chip-x").last().click();
  }
  assert.match(await tray.locator("[role=status]").innerText(), /^0 \/ 16/);
  await tray.locator(".cbtn").click();
  assert.equal(await tray.locator(".chip-x").count(), 16);
  const search = box("empty-search");
  await search.locator("input").fill("wind");
  assert.equal(await search.locator(".row").count(), 1);
  await search.locator(".cbtn").click();
  assert.equal(await search.locator(".row").count(), 16);

  const review = box("layered-review");
  const commands = review.locator("#review-commands .cmd");
  for (const selector of [".island", ".ask", ".wb-split", ".layer-toast", "#review-commands"]) {
    assert.ok(await review.locator(selector).isVisible(), selector);
  }
  await commands.first().click();
  assert.equal(await review.locator(".wb-split").count(), 0);
  await review.locator(".irow").click();
  await commands.last().click();
  assert.ok(await review.locator(".wb-split").isVisible());
  await review.locator(".layer-toast button").click();
  assert.ok(await review.locator(".layer-toast").isHidden());
  for (const action of ["tick", "run"]) await review.locator("[data-press=" + action + "]").click();
  await review.locator(".replay").click();
  await review.locator("[data-press=no]").click();
  assert.match(await review.locator(".settled").innerText(), /Not run/);
  const undo = box("undo-stack");
  for (let i = 0; i < 2; i++) await undo.locator(".layer-toast:visible button").first().click();
  assert.equal(await undo.locator(".layer-toast:visible").count(), 0);
  await undo.locator(".replay").click();
  assert.equal(await undo.locator(".layer-toast:visible").count(), 2);

  const form = box("keyboard");
  await form.locator("input").first().fill("High tide");
  await form.locator("select").selectOption("HTML");
  await form.locator("[type=checkbox]").uncheck();
  await form.locator("[type=submit]").click();
  assert.match(await form.locator("output").innerText(), /High tide · HTML · No chart/);
  await form.locator("[type=reset]").click();
  assert.equal(await form.locator("output").innerText(), "");
  assert.equal(await form.locator("[aria-current=step]").innerText(), "Report name");
}
