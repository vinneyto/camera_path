import assert from "node:assert/strict";
import { join } from "node:path";
import { chromium } from "playwright";

const { origin, project, pin, layout, modelName, assetPath, revision, output } =
  JSON.parse(process.env.CP_NEXT_COMMENT_CAPTURE_CONFIG);
assert.equal(new URL(origin).hostname, "127.0.0.1");
const api = `/api/v1/projects/${project}`;
const draft = "Keep this unsent screenshot draft";
const mobile = layout === "mobile";
const size = mobile
  ? { width: 412, height: 840 }
  : { width: 1100, height: 680 };
const browser = await chromium.launch({
  executablePath: process.env.CP_EDITOR_CHROMIUM_PATH,
  args: ["--enable-unsafe-swiftshader", "--use-angle=swiftshader"],
});
const releaseScene = Promise.withResolvers();
const releaseAsset = Promise.withResolvers();
const writes = [];
const errors = [];
let page;
let context;
try {
  context = await browser.newContext({
    viewport: size,
    isMobile: mobile,
    hasTouch: mobile,
    deviceScaleFactor: 1,
  });
  await context.tracing.start({ screenshots: true, snapshots: true });
  await context.addCookies([
    {
      name: "camera-path-session",
      value: process.env.CP_NEXT_COMMENT_CAPTURE_TOKEN,
      url: origin,
      httpOnly: true,
    },
  ]);
  page = await context.newPage();
  const cdp = mobile ? await context.newCDPSession(page) : null;
  page.setDefaultTimeout(12_000);
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route(`${origin}/api/v1/**`, async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (request.method() !== "GET") {
      writes.push([request.method(), pathname]);
      return route.abort();
    }
    if (pathname === `${api}/scene-objects`) await releaseScene.promise;
    if (pathname === assetPath) await releaseAsset.promise;
    await route.continue();
  });
  async function projectRead(path) {
    const response = await page.waitForResponse(
      (response) => new URL(response.url()).pathname === `${api}${path}`,
    );
    assert.equal(response.status(), 200, path);
    const etag = await response.headerValue("etag");
    assert.equal(etag, `"${revision}"`, path);
    return { data: await response.json(), etag };
  }
  const reads = Promise.all([
    projectRead(""),
    projectRead("/trajectory/compiled"),
    projectRead("/scene-objects"),
  ]);
  const assetRequested = page.waitForRequest(
    (request) => new URL(request.url()).pathname === assetPath,
  );
  // Keep the rejection handled while waiting for UI to release the scene read.
  void reads.catch(() => {});
  void assetRequested.catch(() => {});
  await page.goto(
    `${origin}/projects/${project}${mobile ? "" : `/comment/${pin}`}`,
  );
  const composer = mobile
    ? page.getByRole("dialog", { name: modelName, exact: true })
    : page;
  const screenshot = composer.getByRole("button", {
    name: "Screenshot",
    exact: true,
  });
  const field = composer.getByRole("textbox", {
    name: mobile ? "Comment text" : "Comment message",
    exact: true,
  });
  const viewport = page.locator("[data-project-scene] canvas").first();
  const marks = page.getByLabel("Annotation canvas", { exact: true });
  const image = page.locator(
    "[data-scene-annotation] div[aria-hidden=true] > canvas",
  );
  const failure = composer.getByText(/Your draft is still here\./);
  if (!mobile) await screenshot.waitFor();
  await viewport.waitFor();
  // Let the compiler see the rendered trajectory while the scene GET is still
  // gated. Receiving it later could accidentally invalidate the stale sample.
  await page.getByRole("button", { name: "Play", exact: true }).waitFor();
  assert.ok(await viewport.evaluate((canvas) => canvas.width > 0));
  if (!mobile) await field.fill(draft);
  releaseScene.resolve();
  const [metadata, trajectory, scene] = await reads;
  assert.equal(metadata.data.id, project);
  assert.equal(metadata.data.revision, revision);
  assert.equal(trajectory.data.project_id, project);
  assert.equal(trajectory.data.revision, revision);
  assert.ok(trajectory.data.position_segments.length > 0);
  assert.equal(scene.data.length, 2);
  assert.equal(scene.data[0].project_id, project);
  const etags = {
    metadata: metadata.etag,
    trajectory: trajectory.etag,
    scene: scene.etag,
  };
  const live = await waitForLiveGeometry();
  await assetRequested;
  assert.equal(live.green, 0);
  let emulatedViewport;
  const readRasterSize = () =>
    viewport.evaluate((canvas) => [canvas.width, canvas.height]);
  const placementSize = mobile ? await readRasterSize() : undefined;
  if (mobile) {
    // Let Fiber raycast a real contact on the rendered model, not an already
    // saved pin or a placement injected through a bridge.
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [live.point],
    });
    await composer.waitFor();
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    });
    assert.equal(await field.getAttribute("placeholder"), "Write a comment");
    assert.ok(
      await field.evaluate((field) => document.activeElement === field),
    );
    const before = await page.evaluate(() => visualViewport.height);
    // Headless Chromium has no Android keyboard. Emulate the shortened
    // viewport while the native placement gesture's textarea focus is held.
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: size.width,
      height: 580,
      screenWidth: size.width,
      screenHeight: size.height,
      deviceScaleFactor: 1,
      mobile: true,
    });
    await page.waitForFunction(
      (initial) => visualViewport.height < initial - 100,
      before,
    );
    emulatedViewport = {
      before,
      after: await page.evaluate(() => visualViewport.height),
    };
    assert.ok(
      await field.evaluate((field) => document.activeElement === field),
    );
  }
  const beforeCapture = mobile ? "" : draft;
  assert.equal(await field.inputValue(), beforeCapture);
  assert.equal(
    await page.getByRole("group", { name: "Scene comparison" }).count(),
    0,
  );
  await page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      ),
  );
  const displayedSize = await readRasterSize();
  if (mobile) assert.notDeepEqual(displayedSize, placementSize);
  console.log(
    JSON.stringify({
      layout,
      etags,
      liveRed: live.red,
      assetHeld: true,
      emulatedViewport,
    }),
  );
  const interact = (button) => (mobile ? button.tap() : button.click());
  await interact(screenshot);
  await marks.or(failure).first().waitFor();
  assert.equal(await field.inputValue(), beforeCapture);
  assert.deepEqual(writes, []);
  const captureError = (await failure.allTextContents()).join("; ");
  assert.equal(captureError, "", captureError);
  const pixels = await image.evaluate((canvas) => {
    const { width, height } = canvas;
    const { data } = canvas.getContext("2d").getImageData(0, 0, width, height);
    let red = 0;
    let green = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] !== 255) continue;
      if (
        data[i] > 100 &&
        data[i] > 2 * data[i + 1] &&
        data[i] > 2 * data[i + 2]
      )
        red++;
      if (
        data[i + 1] > 100 &&
        data[i + 1] > 2 * data[i] &&
        data[i + 1] > 2 * data[i + 2]
      )
        green++;
    }
    return { width, height, red, green };
  });
  assert.ok(
    pixels.width > 0 && pixels.height > 0 && pixels.red > 100,
    JSON.stringify(pixels),
  );
  assert.deepEqual(
    [pixels.width, pixels.height],
    placementSize ?? displayedSize,
  );
  assert.equal(pixels.green, 0, "The still-held GLB must not be in the photo");
  const original = await image.evaluate((canvas) => canvas.toDataURL());
  const assetLoaded = page.waitForResponse(
    (response) => new URL(response.url()).pathname === assetPath,
  );
  releaseAsset.resolve();
  assert.equal((await assetLoaded).status(), 200);
  assert.equal(await image.evaluate((canvas) => canvas.toDataURL()), original);
  if (output)
    await page.screenshot({
      path: join(output, "comment-capture-annotation.png"),
    });
  await interact(
    page.getByRole("button", { name: "Close annotation", exact: true }),
  );
  await marks.waitFor({ state: "detached" });
  assert.equal(await field.inputValue(), beforeCapture);
  const liveAfterLoad = await waitForLiveGeometry(true);
  if (mobile) await field.fill(draft);

  await viewport.evaluate(async (canvas) => {
    const extension = canvas
      .getContext("webgl2")
      ?.getExtension("WEBGL_lose_context");
    if (!extension) throw new Error("Expected the native Spark/WebGL canvas");
    const lost = new Promise((resolve) =>
      canvas.addEventListener("webglcontextlost", resolve, { once: true }),
    );
    extension.loseContext();
    await lost;
  });
  await interact(screenshot);
  await composer
    .getByText(
      "The scene graphics context was lost. Your draft is still here.",
      { exact: true },
    )
    .waitFor();
  assert.equal(await marks.count(), 0);
  assert.equal(await field.inputValue(), draft);
  assert.deepEqual(writes, []);
  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify({
      pixels,
      layout,
      loadedAssetGreenPixelsOnscreen: liveAfterLoad.green,
      draftPreservedOnCancel: true,
      draftPreservedOnContextLoss: true,
      writes,
    }),
  );
  async function waitForLiveGeometry(requireGreen = false) {
    // Sample the browser compositor, not a WebGL buffer after presentation.
    const deadline = Date.now() + 8_000;
    do {
      const screenshot = await viewport.screenshot({ scale: "css" });
      const box = await viewport.boundingBox();
      const painted = await page.evaluate(
        async ({ png, box, mobile }) => {
          const bitmap = await createImageBitmap(
            new Blob([Uint8Array.fromBase64(png)], { type: "image/png" }),
          );
          const view = new OffscreenCanvas(bitmap.width, bitmap.height);
          const ctx = view.getContext("2d");
          ctx.drawImage(bitmap, 0, 0);
          bitmap.close();
          const { data } = ctx.getImageData(0, 0, view.width, view.height);
          const isRed = (i) =>
            data[i] > 100 &&
            data[i] > 2 * data[i + 1] &&
            data[i] > 2 * data[i + 2];
          let red = 0;
          let green = 0;
          for (let i = 0; i < data.length; i += 4) {
            if (isRed(i)) red++;
            if (
              data[i + 1] > 100 &&
              data[i + 1] > 2 * data[i] &&
              data[i + 1] > 2 * data[i + 2]
            )
              green++;
          }
          if (mobile) {
            for (let row = 0.35; row < 0.7; row += 0.05) {
              for (let col = 0.25; col < 0.8; col += 0.05) {
                const x = Math.round(box.x + box.width * col);
                const y = Math.round(box.y + box.height * row);
                const pixel =
                  4 *
                  (Math.floor(view.width * col) +
                    Math.floor(view.height * row) * view.width);
                if (
                  isRed(pixel) &&
                  document
                    .elementFromPoint(x, y)
                    ?.matches("[data-project-scene] canvas")
                )
                  return { red, green, point: { x, y } };
              }
            }
          }
          return { red, green };
        },
        { png: screenshot.toString("base64"), box, mobile },
      );
      if (
        requireGreen
          ? painted.green > 100
          : painted.red > 100 && (!mobile || painted.point)
      )
        return painted;
    } while (Date.now() < deadline);
    assert.fail(
      `${requireGreen ? "The released GLB" : "The red fixture geometry"} did not reach the live renderer`,
    );
  }
} catch (error) {
  if (page && output)
    await page
      .screenshot({
        path: join(output, "comment-capture-failure.png"),
        timeout: 3_000,
      })
      .catch(() => {});
  if (context && output)
    await context.tracing
      .stop({ path: join(output, "trace.zip") })
      .catch(() => {});
  throw error;
} finally {
  releaseScene.resolve();
  releaseAsset.resolve();
  await browser.close();
}
