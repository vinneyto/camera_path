import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright";

const { origin, source, artifacts } = JSON.parse(process.env.CP491_FIXTURE);
const sourcePath = `/projects/${source.id}`;
const canvasSelector = "[data-project-scene] canvas";
const browser = await chromium.launch({
  timeout: 15_000,
  args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
});
const evidence = { attempts: [], samples: {} };
try {
  const context = await browser.newContext({
    viewport: { width: 820, height: 460 },
    deviceScaleFactor: 1,
  });
  await context.addCookies([
    {
      url: origin,
      name: "camera-path-session",
      value: process.env.CP491_EDITOR_TOKEN,
      httpOnly: true,
    },
  ]);
  const page = await context.newPage();
  page.setDefaultTimeout(25_000);
  page.on("pageerror", (error) => console.error(error.message));

  async function sample(seconds, predicate, filename) {
    await page
      .getByRole("slider", { name: "Playback position" })
      .fill(String(seconds));
    const canvas = page.locator(canvasSelector);
    const deadline = Date.now() + 10_000;
    let measured;
    do {
      await page.evaluate(async () => {
        await window.editor.waitForFrame();
        await new Promise(requestAnimationFrame);
      });
      const image = await canvas.screenshot({ timeout: 8_000 });
      measured = await page.evaluate(async (data) => {
        const source = new Image();
        source.src = `data:image/png;base64,${data}`;
        await source.decode();
        const canvas = document.createElement("canvas");
        canvas.width = source.width;
        canvas.height = source.height;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(source, 0, 0);
        const { data: pixels } = ctx.getImageData(
          0,
          0,
          source.width,
          source.height,
        );
        let count = 0;
        let ySum = 0;
        for (let i = 0; i < pixels.length; i += 4) {
          const [red, green, blue] = [pixels[i], pixels[i + 1], pixels[i + 2]];
          if (red > 90 && red > 2 * green && red > 2 * blue) {
            count++;
            ySum += Math.floor(i / 4 / source.width);
          }
        }
        return { count, y: count ? ySum / count : 0 };
      }, image.toString("base64"));
      if (predicate(measured)) {
        await writeFile(join(artifacts, `${filename}-${seconds}.png`), image);
        return measured;
      }
    } while (Date.now() < deadline);
    assert.fail(`${filename} at ${seconds}s: ${JSON.stringify(measured)}`);
  }

  async function playback(label, title) {
    await page.getByRole("heading", { name: title, exact: true }).waitFor();
    await page.waitForFunction(
      () => window.editor?.getStatus().state === "ready",
    );
    await page.evaluate(async () => {
      window.editor.setCamera({
        ...window.editor.getCamera(),
        position: [0, 0, 5],
        target: [0, 0, 0],
      });
      await window.editor.waitForFrame();
    });
    // First wait for visible model pixels so an unloaded mesh cannot satisfy
    // the two invisible samples. Drop-in moves the visible triangle upward.
    const still = await sample(3, ({ count }) => count > 300, label);
    const drop = await sample(
      1,
      ({ count, y }) => count > 300 && y < still.y - 15,
      label,
    );
    const start = await sample(0, ({ count }) => count < 100, label);
    const hidden = await sample(5.5, ({ count }) => count < 100, label);
    evidence.samples[label] = { start, drop, still, hidden };
  }

  await page.goto(`${origin}${sourcePath}`, { waitUntil: "domcontentloaded" });
  await playback("source", source.name);

  let copy;
  await page.route(`**/api/v1${sourcePath}/duplicate`, async (route) => {
    const request = route.request();
    assert.equal(request.method(), "POST");
    const body = request.postDataJSON();
    const etag = request.headers()["if-match"];
    assert.equal(etag, `"${source.revision}"`);
    assert.deepEqual(Object.keys(body), ["request_id"]);
    assert.match(
      body.request_id,
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    const receipt = await route.fetch();
    assert.equal(receipt.status(), 201);
    assert.equal(receipt.headers().etag, '"0"');
    const data = await receipt.json();
    evidence.attempts.push({ etag, body, result: data.id });
    if (!copy) {
      copy = data;
      assert.notEqual(copy.id, source.id);
      assert.equal(copy.name, `${source.name} (copy)`);
      await route.abort("failed");
    } else {
      assert.deepEqual(data, copy);
      await route.fulfill({ response: receipt });
    }
  });
  await page.goto(origin, { waitUntil: "domcontentloaded" });
  // The create field is only visible after the app accepts the editor session.
  await page.getByRole("textbox", { name: "Project name" }).waitFor();
  async function duplicateFromMenu() {
    await page
      .getByRole("link", { name: source.name, exact: true })
      .click({ button: "right" });
    await page
      .getByRole("menuitem", { name: "Duplicate project", exact: true })
      .click();
  }
  await duplicateFromMenu();
  await page
    .getByRole("alert")
    .filter({ hasText: /Could not confirm the project copy/ })
    .waitFor();
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.getByRole("textbox", { name: "Project name" }).waitFor();
  await duplicateFromMenu();
  await page.waitForURL(`${origin}/projects/${copy.id}`);
  assert.equal(evidence.attempts.length, 2);
  assert.deepEqual(evidence.attempts[0], evidence.attempts[1]);
  await playback("copy", copy.name);
  for (const phase of ["drop", "still"]) {
    const a = evidence.samples.source[phase];
    const b = evidence.samples.copy[phase];
    assert.ok(
      Math.abs(a.count - b.count) < Math.max(50, a.count * 0.1),
      `${phase}: pixel counts differ`,
    );
    assert.ok(Math.abs(a.y - b.y) < 3, `${phase}: projected positions differ`);
  }
  console.log(
    "Editor menu, lost-response retry, copy navigation, and WebGL playback match.",
  );
} finally {
  await writeFile(
    join(artifacts, "browser-evidence.json"),
    JSON.stringify(evidence, null, 2),
  );
  await browser.close();
}
