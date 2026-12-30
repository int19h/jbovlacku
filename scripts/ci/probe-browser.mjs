import { chromium, firefox, webkit } from "playwright";

const browsers = { chromium, firefox, webkit };
const name = process.argv[2];
const browserType = browsers[name];
if (!browserType) {
  console.error(`Unknown browser: ${name}. Use chromium, firefox, or webkit.`);
  process.exit(2);
}
const browser = await browserType.launch();
await browser.close();
console.log(`${name} launched and closed.`);
