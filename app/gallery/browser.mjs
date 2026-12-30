import { chromium } from "playwright";
import { serve } from "./server.mjs";

export async function withGallery(run) {
  const server = await serve();
  const errors = [];
  let browser;
  try {
    browser = await chromium.launch({ args: ["--disable-gpu"], executablePath: process.env.CHROMIUM_PATH });
    const newPage = async (options) => {
      const page = await browser.newPage(options);
      page.on("pageerror", (error) => errors.push(error.stack));
      page.on("response", (response) => {
        if (response.status() >= 400) errors.push(response.status() + " " + response.url());
      });
      page.on("request", (request) => {
        if (/^https?:/.test(request.url()) && new URL(request.url()).origin !== server.url) errors.push(request.url());
      });
      return page;
    };
    await run({ newPage, version: () => browser.version() }, server.url);
    if (errors.length) throw new Error(errors.join("\n"));
  } finally {
    await browser?.close();
    server.close();
  }
}
