import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright";

const cfg = JSON.parse(process.env.CP_NEXT_PREVIEW_CAPTURE_CONFIG);
const {
  origin,
  project,
  source,
  proposal,
  proposalRevision,
  sendCount,
  output,
} = cfg;
assert.equal(new URL(origin).hostname, "127.0.0.1");
const api = `/api/v1/projects/${project}`;
const create = `${api}/comment-pins/thread`;
const browser = await chromium.launch({
  executablePath: process.env.CP_EDITOR_CHROMIUM_PATH,
  args: ["--enable-unsafe-swiftshader", "--use-angle=swiftshader"],
});
const writes = [];
const violations = [];
const completed = [];
const cameras = [];
let permit;
let page;
try {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 660 },
    serviceWorkers: "block",
  });
  await context.route("**/*", (route) =>
    new URL(route.request().url()).origin === origin
      ? route.continue()
      : route.abort(),
  );
  await context.routeWebSocket("**/*", (route) => {
    if (new URL(route.url()).host === new URL(origin).host)
      route.connectToServer();
    else void route.close();
  });
  await context.addCookies([
    {
      name: "camera-path-session",
      value: process.env.CP_NEXT_PREVIEW_CAPTURE_TOKEN,
      url: origin,
      httpOnly: true,
    },
  ]);
  await context.addInitScript(() => {
    const sample = document.createElement("canvas");
    sample.width = 80;
    sample.height = 52;
    const ctx = sample.getContext("2d", { willReadFrequently: true });
    window.samplePreviewCapture = (canvas) => {
      ctx.clearRect(0, 0, 80, 52);
      ctx.drawImage(canvas, 0, 0, 80, 52);
      const bytes = ctx.getImageData(0, 0, 80, 52).data;
      const green = new Set();
      let blue = 0;
      for (let i = 0; i < bytes.length; i += 4) {
        const [r, g, b, a] = bytes.subarray(i, i + 4);
        if (a < 240) continue;
        if (g > 80 && g > 2 * r && g > 2 * b) green.add(i / 4);
        if (b > 80 && b > 1.5 * r && b > 1.2 * g) blue++;
      }
      const rect = canvas.getBoundingClientRect();
      const points = [];
      for (const i of green) {
        if (
          ![-81, -80, -79, -1, 0, 1, 79, 80, 81].every((n) => green.has(i + n))
        )
          continue;
        const x = Math.round(rect.left + (((i % 80) + 0.5) * rect.width) / 80);
        const y = Math.round(
          rect.top + ((Math.floor(i / 80) + 0.5) * rect.height) / 52,
        );
        if (document.elementFromPoint(x, y) === canvas) points.push({ x, y });
      }
      return { green: green.size, blue, points };
    };
    window.previewCaptureHits = [];
    window.addEventListener(
      "pointerup",
      (event) => {
        if (
          event.ctrlKey &&
          event.target.matches?.("[data-project-scene] canvas")
        )
          window.previewCaptureHits.push(event.isTrusted);
      },
      true,
    );
  });
  page = await context.newPage();
  page.setDefaultTimeout(16000);
  page.on("pageerror", (error) => violations.push(error.message));
  await page.route(`${origin}/api/v1/**`, (route) => {
    const request = route.request();
    if (request.method() === "GET") return route.continue();
    const allowed = permit;
    permit = undefined; // one dispatch; do not retry an uncertain Send
    const reject = () => {
      violations.push(
        `Unexpected write ${request.method()} ${new URL(request.url()).pathname}`,
      );
      return route.abort();
    };
    if (
      !allowed ||
      request.method() !== "POST" ||
      new URL(request.url()).pathname !== create
    )
      return reject();
    const body = request.postDataJSON();
    if (
      !body ||
      request.headers()["if-match"] !== allowed.etag ||
      body.text !== allowed.text ||
      body.preview_hit?.proposal_id !== proposal ||
      body.preview_hit?.revision !== proposalRevision ||
      typeof body.client_message_id !== "string" ||
      body.annotation !== undefined ||
      !Number.isFinite(body.position?.[2]) ||
      Math.abs(body.position[2] - 0.2) > 0.0001
    )
      return reject();
    writes.push(body.client_message_id);
    return route.continue();
  });
  const button = (name) => page.getByRole("button", { name, exact: true });
  const field = page.getByRole("textbox", {
    name: "Comment message",
    exact: true,
  });
  const scene = page.locator("[data-project-scene] canvas");
  const annotation = page.locator(
    "[data-scene-annotation] div[aria-hidden=true] > canvas",
  );
  const banner = page.getByText(/Your draft is still here\./);
  const pointerSites = [];
  async function waitForPixels(after) {
    await page.waitForFunction((after) => {
      const canvas = document.querySelector("[data-project-scene] canvas");
      if (!canvas) return false;
      const { green, blue, points } = window.samplePreviewCapture(canvas);
      return (
        blue >= 18 && (after ? green >= 18 && points.length > 10 : green === 0)
      );
    }, after);
  }
  async function place(i) {
    await waitForPixels(true);
    const { points } = await scene.evaluate((canvas) =>
      window.samplePreviewCapture(canvas),
    );
    const sites = points.filter(({ x, y }) =>
      pointerSites.every((p) => Math.hypot(p.x - x, p.y - y) >= 30),
    );
    const p = sites[Math.floor(sites.length * [0.26, 0.75, 0.52, 0.9][i])];
    assert.ok(p, "Expected an exposed interior hit on the proposal-only mesh");
    pointerSites.push(p);
    await page.keyboard.down("Control");
    try {
      await page.mouse.move(p.x, p.y);
      await page.evaluate(() => new Promise(requestAnimationFrame));
      await page.mouse.click(p.x, p.y);
    } finally {
      await page.keyboard.up("Control");
    }
    await page
      .getByRole("complementary", { name: "New comment", exact: true })
      .waitFor();
    assert.equal(
      await page.evaluate(() => window.previewCaptureHits.at(-1)),
      true,
    );
  }
  await page.goto(`${origin}/projects/${project}/comment/${source}`, {
    waitUntil: "domcontentloaded",
    timeout: 60000,
  });
  await button("After").click();
  await page.waitForFunction(
    () => window.editor?.getStatus().state === "ready",
  );
  await page.evaluate(async () => {
    await window.editor.waitForFrame();
    window.editor.setCamera({
      ...window.editor.getCamera(),
      position: [-1.05, 0, 6],
      target: [-1.05, 0, 0],
      fov: 42,
      zoom: 1,
    });
    await window.editor.waitForFrame();
  });
  await waitForPixels(true);
  await button("Before").click();
  await waitForPixels(false);
  await button("After").click();
  await waitForPixels(true);
  await button("Close comment").click();
  for (let i = 0; i < sendCount; i++) {
    await place(i);
    const text = `Preview text-only Send ${i + 1}`;
    await field.fill(text);
    const baseRevision = cfg.sceneRevision + i;
    const saved = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === create &&
        response.request().method() === "POST",
    );
    // Observe the application's real discovery refresh; do not fill its cache.
    const discovered = page.waitForResponse(
      async (response) =>
        new URL(response.url()).pathname === `${api}/comment-scene-diffs` &&
        response.request().method() === "GET" &&
        response.ok() &&
        (await response.json()).scene_revision === baseRevision + 1,
    );
    permit = { text, etag: `"${baseRevision}"` };
    await button("Send comment").click();
    const response = await saved;
    assert.equal(response.status(), 201);
    assert.equal(response.headers().etag, `"${baseRevision + 1}"`);
    const { pin, message } = await response.json();
    assert.equal(message.text, text);
    assert.equal(message.annotation, null);
    completed.push({
      pin: pin.id,
      message: message.id,
      etag: response.headers().etag,
    });
    // Focus is a read-only refresh trigger if invalidation did not itself fetch.
    await page
      .getByLabel("Comment history")
      .getByText(text, { exact: true })
      .waitFor();
    await page.evaluate(() => {
      window.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("focus"));
    });
    await discovered;
    await button("After").waitFor();
    // This camera contract intentionally starts after After is visible again.
    // No claim about continuity or loader activity during the Sends.
    await waitForPixels(true);
    await button("Close comment").click();
  }
  await place(sendCount);
  const unsent = "Keep this unsent After draft";
  await field.fill(unsent);
  await waitForPixels(true);
  const start = performance.now();
  await button("Screenshot").click();
  await annotation.or(banner).first().waitFor();
  const error = (await banner.allTextContents()).join("; ");
  cameras.push({ error, millis: Math.round(performance.now() - start) });
  assert.equal(error, "");
  const raster = await annotation.evaluate((canvas) => {
    const { green, blue } = window.samplePreviewCapture(canvas);
    return { green, blue, width: canvas.width, height: canvas.height };
  });
  cameras[0].raster = raster;
  assert.ok(
    raster.green >= 18 &&
      raster.blue >= 18 &&
      raster.width > 0 &&
      raster.height > 0,
    `Expected frozen After pixels: ${JSON.stringify(raster)}`,
  );
  await button("Close annotation").click();
  assert.equal(await field.inputValue(), unsent);
  assert.equal(writes.length, sendCount);
  assert.deepEqual(violations, []);
} catch (error) {
  if (page)
    await page
      .screenshot({
        path: join(output, "preview-capture-failure.png"),
        timeout: 3000,
      })
      .catch(() => {});
  throw error;
} finally {
  await writeFile(
    join(output, "browser.json"),
    JSON.stringify({ writes, violations, completed, cameras }, null, 2),
  );
  await browser.close();
}
