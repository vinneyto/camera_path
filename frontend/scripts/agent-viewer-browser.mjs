import assert from "node:assert/strict";
import { chromium } from "playwright";
import { PerspectiveCamera, Vector3, WebGPUCoordinateSystem } from "three";

const origin = process.env.CP_VIEWER_ORIGIN;
const project = process.env.CP_VIEWER_PROJECT;
const failedProject = process.env.CP_VIEWER_FAILED_PROJECT;
const assetPath = process.env.CP_VIEWER_ASSET_PATH;
const revision = Number(process.env.CP_VIEWER_REVISION);
const browser = await chromium.launch({
  executablePath: process.env.CP_VIEWER_CHROMIUM_PATH || undefined,
  args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
});
try {
  const context = await browser.newContext({
    viewport: { width: 850, height: 650 },
  });
  await context.addCookies([
    {
      url: origin,
      name: "camera-path-session",
      value: process.env.CP_VIEWER_TOKEN,
      httpOnly: true,
    },
  ]);
  const page = await context.newPage();
  const route = (id) => `${origin}/projects/${id}/agent-viewer`;
  await page.goto(route(project), { timeout: 120_000 });
  await page.waitForFunction(() => !!window.scene, { timeout: 120_000 });
  assert.equal((await page.locator("canvas").count()) <= 1, true);
  assert.equal(
    await page
      .locator(
        "aside, [aria-label='Scene controls'], [data-project-sidebar], [data-scene-annotation]",
      )
      .count(),
    0,
  );
  const viewport = {
    cssWidth: 600,
    cssHeight: 400,
    rasterWidth: 900,
    rasterHeight: 600,
  };
  const overview = await page.evaluate(async () => window.scene.ready());
  assert.equal(overview.revision, revision);
  assert.equal(overview.renderer, "webgl");
  for (const [offset, gpu] of [
    [50, false],
    [180, true],
  ]) {
    const camera = new PerspectiveCamera(42, 1.5, 0.1, 100);
    if (gpu) camera.coordinateSystem = WebGPUCoordinateSystem;
    camera.position.set(0, 0, 5);
    camera.lookAt(0, 0, 0);
    camera.setViewOffset(800, 400, offset, 0, 600, 400);
    camera.updateMatrixWorld(true);
    const point = new Vector3(0, 0, 0).project(camera);
    const expected = [(point.x + 1) * 450, (1 - point.y) * 300];
    const splat = new Vector3(-1.4, 0, 0).project(camera);
    const splatPosition = [
      Math.round((splat.x + 1) * 450),
      Math.round((1 - splat.y) * 300),
    ];
    const request = {
      view: camera.matrixWorldInverse.toArray(),
      projection: camera.projectionMatrix.toArray(),
      ndcDepth: gpu ? "zero_to_one" : "minus_one_to_one",
    };
    const result = await page.evaluate(
      async ({ request, viewport }) => {
        window.scene.setViewport(viewport);
        window.scene.setCamera(request);
        await window.scene.waitForFrame();
        // A repeated render must preserve the explicit viewpoint.
        return window.scene.capture();
      },
      { request, viewport },
    );
    assert.equal(result.revision, revision);
    assert.ok(
      result.sceneView.view_matrix.every(
        (value, i) => Math.abs(value - request.view[i]) < 1e-10,
      ),
    );
    assert.equal(result.sceneView.raster_width, 900);
    assert.equal(result.sceneView.raster_height, 600);
    assert.equal(result.sceneView.css_width, 600);
    assert.equal(result.sceneView.css_height, 400);
    const pixels = await page.evaluate(
      async ({ png, splatPosition: [sx, sy] }) => {
        const image = new Image();
        image.src = png;
        await image.decode();
        const canvas = document.createElement("canvas");
        canvas.width = image.width;
        canvas.height = image.height;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(image, 0, 0);
        const data = ctx.getImageData(0, 0, image.width, image.height).data;
        let sumX = 0,
          sumY = 0,
          count = 0;
        for (let i = 0; i < data.length; i += 4) {
          if (
            data[i] > 70 &&
            data[i] > 2 * data[i + 1] &&
            data[i] > 2 * data[i + 2]
          ) {
            const index = i / 4;
            sumX += index % image.width;
            sumY += Math.floor(index / image.width);
            count++;
          }
        }
        const brightness = (x, y) => {
          const i = (y * image.width + x) * 4;
          return (data[i] + data[i + 1] + data[i + 2]) / 3;
        };
        return {
          splatContrast: Math.abs(brightness(sx, sy) - brightness(sx, sy + 45)),
          x: sumX / count,
          y: sumY / count,
          count,
          width: image.width,
          height: image.height,
        };
      },
      { png: result.png, splatPosition },
    );
    assert.equal(pixels.width, 900);
    assert.equal(pixels.height, 600);
    assert.ok(pixels.count > 500, "red scene landmark missing from PNG");
    assert.ok(
      pixels.splatContrast > 12,
      `Gaussian splat did not render at expected position: contrast ${pixels.splatContrast}`,
    );
    assert.ok(
      Math.abs(pixels.x - expected[0]) < 22 &&
        Math.abs(pixels.y - expected[1]) < 22,
      `landmark at ${pixels.x},${pixels.y}; expected ${expected}`,
    );
  }
  assert.equal(
    await page.evaluate(() => window.scene.getStatus().state),
    "ready",
  );
  await assert.rejects(
    page.evaluate(() =>
      window.scene.setCamera({
        view: [],
        projection: [],
        ndcDepth: "minus_one_to_one",
      }),
    ),
    /Invalid camera/,
  );
  await assert.rejects(
    page.evaluate(() =>
      window.scene.setViewport({
        cssWidth: 1,
        cssHeight: 2,
        rasterWidth: -1,
        rasterHeight: 5,
      }),
    ),
    /Invalid viewport/,
  );
  // A real Library model whose download fails must not report a blank successful frame.
  await page.route(
    (url) => url.pathname === assetPath,
    (route) => route.abort(),
  );
  await page.goto(route(failedProject), { timeout: 120_000 });
  await page.waitForFunction(() => !!window.scene);
  await assert.rejects(
    page.evaluate(() => window.scene.ready()),
    /Asset|loading|load|fetch|network/i,
  );
  assert.equal(
    await page.evaluate(() => window.scene.getStatus().state),
    "error",
  );
  await page.goto(route(project) + "?renderer=webgpu");
  await page.waitForFunction(() => !!window.scene);
  await assert.rejects(
    page.evaluate(() => window.scene.ready()),
    /Unsupported renderer/,
  );
  // No automation API in the normal editor.
  await page.goto(`${origin}/projects/${project}`, { timeout: 120_000 });
  await page.waitForSelector("canvas", { timeout: 120_000 });
  assert.equal(await page.evaluate(() => typeof window.scene), "undefined");
  // Exercise an access-denied scene response through the actual viewer route.
  const denied = await browser.newContext();
  const anonymousPage = await denied.newPage();
  await anonymousPage.route("**/api/v1/projects/**/scene-objects", (request) =>
    request.fulfill({
      status: 403,
      contentType: "application/json",
      body: '{"detail":"Forbidden"}',
    }),
  );
  await anonymousPage.goto(route(project));
  await anonymousPage.waitForFunction(() => !!window.scene);
  await assert.rejects(
    anonymousPage.evaluate(() => window.scene.ready()),
    /Forbidden/,
  );
  assert.equal(await anonymousPage.locator("canvas").count(), 0);
  await denied.close();
  await context.close();
  console.log("Agent viewer browser contract passed.");
} finally {
  await browser.close();
}
