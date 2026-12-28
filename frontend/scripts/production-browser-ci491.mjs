import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright";

const {
  origin,
  backend,
  project,
  initialEtag,
  initialPlacement,
  lateAsset,
  artifacts,
} = JSON.parse(process.env.CP491_FIXTURE);
const scenePath = `/api/v1/projects/${project}/scene-objects`;
const canvasSelector = "[data-project-scene] canvas";
const evidence = { project, responses: [], errors: [], pixels: {} };
const browser = await chromium.launch({
  timeout: 15_000,
  args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
});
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
  await context.tracing.start({ screenshots: true, snapshots: true });
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  page.on("pageerror", (error) => evidence.errors.push(error.message));
  page.on("response", (response) => {
    const { pathname } = new URL(response.url());
    if (pathname.startsWith("/api/v1/")) {
      evidence.responses.push({ path: pathname, status: response.status() });
    }
  });

  // Compare actual compositor pixels, not renderer objects or a whole-page golden image.
  const canvas = page.locator(canvasSelector);
  async function pixels() {
    const clip = await canvas.boundingBox();
    assert.ok(clip, "missing visible scene canvas");
    const png = await page.screenshot({ clip, timeout: 12_000 });
    const counts = await page.evaluate(async (data) => {
      const image = new Image();
      image.src = `data:image/png;base64,${data}`;
      await image.decode();
      const sample = document.createElement("canvas");
      sample.width = image.width;
      sample.height = image.height;
      const ctx = sample.getContext("2d");
      ctx.drawImage(image, 0, 0);
      const rgba = ctx.getImageData(0, 0, image.width, image.height).data;
      let red = 0;
      let blue = 0;
      for (let i = 0; i < rgba.length; i += 4) {
        const [r, g, b] = [rgba[i], rgba[i + 1], rgba[i + 2]];
        if (r > 90 && r > 2 * g && r > 2 * b) red++;
        if (b > 90 && b > 2 * r && b > 2 * g) blue++;
      }
      return { red, blue };
    }, png.toString("base64"));
    return { counts, png };
  }
  async function expectPixels(name, wantBlue) {
    const end = Date.now() + 10_000;
    // A few axis/grid pixels can share the asset's hue, but never its area.
    const blueMatches = (blue) => (wantBlue ? blue > 500 : blue < 100);
    let sample;
    do {
      sample = await pixels();
      if (sample.counts.red > 500 && blueMatches(sample.counts.blue)) break;
    } while (Date.now() < end);
    evidence.pixels[name] = sample.counts;
    await writeFile(join(artifacts, `${name}.png`), sample.png);
    assert.ok(sample.counts.red > 500, `${name}: missing original red mesh`);
    assert.ok(
      blueMatches(sample.counts.blue),
      `${name}: unexpected blue pixel count ${sample.counts.blue}`,
    );
  }

  const held = Promise.withResolvers();
  const release = Promise.withResolvers();
  // The trace must still be written if setup fails before the held GET is awaited.
  void held.promise.catch(() => {});
  try {
    const streamReady = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname ===
          `/api/v1/projects/${project}/events` && response.ok(),
    );
    void streamReady.catch(() => {});
    const document = await page.goto(`${origin}/projects/${project}`, {
      waitUntil: "domcontentloaded",
    });
    assert.equal(document?.status(), 200);
    await page
      .getByRole("heading", { name: "Production browser scene", exact: true })
      .waitFor();
    await streamReady;
    await page.waitForFunction(
      () =>
        window.editor?.getStatus().state === "ready" &&
        window.editor.getStatus().canEdit,
    );
    assert.equal(
      await page.evaluate(() => window.editor.getStatus().renderer),
      "webgl",
    );
    await page.evaluate(() => {
      window.editor.setCamera({
        ...window.editor.getCamera(),
        position: [0, 0, 5],
        target: [0, 0, 0],
      });
    });
    await expectPixels("initial", false);
    const owner = await page.evaluateHandle(
      (selector) => ({
        editor: window.editor,
        canvas: document.querySelector(selector),
      }),
      canvasSelector,
    );
    const sameOwner = () =>
      owner.evaluate(
        ({ editor, canvas }, selector) =>
          window.editor === editor &&
          document.querySelector(selector) === canvas,
        canvasSelector,
      );

    // Hold only the new scene snapshot. The real EventSource and the rest of the
    // compiled project queries run normally; the response bytes come from Next.
    await page.route(`${origin}${scenePath}`, async (route) => {
      try {
        const upstream = await route.fetch({ timeout: 8_000, maxRedirects: 0 });
        assert.equal(upstream.status(), 200);
        const ids = (await upstream.json())
          .filter((item) => item.library_asset_id === lateAsset)
          .map((item) => item.id);
        if (ids.length > 0) {
          held.resolve({ ids, etag: upstream.headers().etag });
          await release.promise;
        }
        await route.fulfill({ response: upstream });
      } catch (error) {
        held.reject(error);
        await route.abort().catch(() => {});
      }
    });
    const mutation = await fetch(`${backend}${scenePath}`, {
      method: "POST",
      redirect: "error",
      headers: {
        Authorization: `Bearer ${process.env.CP491_EDITOR_TOKEN}`,
        "Content-Type": "application/json",
        "If-Match": initialEtag,
      },
      body: JSON.stringify({
        library_asset_id: lateAsset,
        position: [0.6, 0, 0],
      }),
      signal: AbortSignal.timeout(8_000),
    });
    assert.equal(mutation.status, 201);
    const saved = await mutation.json();
    assert.notEqual(saved.id, initialPlacement);
    const etag = mutation.headers.get("etag");
    assert.match(etag, /^"\d+"$/);
    assert.notEqual(etag, initialEtag);
    const deadline = setTimeout(
      () =>
        held.reject(
          new Error("No updated scene GET followed the real project event"),
        ),
      12_000,
    );
    try {
      assert.deepEqual(await held.promise, { ids: [saved.id], etag });
    } finally {
      clearTimeout(deadline);
    }
    await page
      .getByText(`Revision ${JSON.parse(etag)}`, { exact: true })
      .waitFor();
    assert.ok(await sameOwner(), "scene remounted before the new query result");
    await expectPixels("held", false);
    release.resolve();
    await expectPixels("released", true);
    assert.ok(
      await sameOwner(),
      "late query only appeared after a scene remount",
    );
    assert.equal(page.url(), `${origin}/projects/${project}`);

    // Use real pointer events, not window.editor.setCamera, for the gesture check.
    const previousPosition = await page.evaluate(
      () => window.editor.getCamera().position,
    );
    const bounds = await canvas.boundingBox();
    assert.ok(bounds);
    const x = bounds.x + bounds.width * 0.5;
    const y = bounds.y + bounds.height * 0.45;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 75, y + 15, { steps: 6 });
    await page.mouse.up();
    await page.waitForFunction(
      (previous) =>
        window.editor
          .getCamera()
          .position.some((value, i) => Math.abs(value - previous[i]) > 0.15),
      previousPosition,
    );
    assert.ok(await sameOwner(), "orbit remounted the viewport");
    assert.deepEqual(evidence.errors, []);
    assert.equal(
      evidence.pixels.released.blue,
      -1,
      "CP491_NEGATIVE_PROBE: deliberate impossible blue-pixel count",
    );
    console.log(
      JSON.stringify({
        revision: JSON.parse(etag),
        renderedPixels: evidence.pixels,
        sameOwner: true,
        nativeOrbit: true,
      }),
    );
  } catch (error) {
    await page
      .screenshot({ path: join(artifacts, "failure.png"), timeout: 3000 })
      .catch(() => {});
    throw error;
  } finally {
    release.resolve();
    await writeFile(
      join(artifacts, "browser-evidence.json"),
      JSON.stringify(evidence, null, 2),
    );
    await context.tracing.stop({ path: join(artifacts, "trace.zip") });
  }
} finally {
  await browser.close();
}
