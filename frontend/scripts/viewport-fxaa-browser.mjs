import assert from "node:assert/strict";
import { chromium } from "playwright";
import { createServer } from "vite";
import { fileURLToPath } from "node:url";

const server = await createServer({
  configFile: false,
  root: fileURLToPath(new URL("../", import.meta.url)),
  resolve: { tsconfigPaths: true },
  server: { host: "127.0.0.1", port: 0, watch: null },
});
let browser;
try {
  await server.listen();
  browser = await chromium.launch({
    executablePath: process.env.CP_EDITOR_CHROMIUM_PATH,
    args: [
      "--enable-unsafe-swiftshader",
      "--use-angle=swiftshader",
      "--enable-unsafe-webgpu",
      "--use-vulkan=swiftshader",
      "--enable-features=Vulkan",
    ],
  });
  for (const renderer of ["webgl", "webgpu"]) {
    const page = await browser.newPage();
    const warnings = [];
    page.on("console", (message) => {
      if (/validation|invalid.*pipeline|GPU error/i.test(message.text()))
        warnings.push(message.text());
    });
    page.on("pageerror", (error) => warnings.push(error.message));
    const base = `http://127.0.0.1:${server.httpServer.address().port}`;
    await page.goto(`${base}/scripts/viewport-fxaa-fixture/?${renderer}`);
    await page.waitForFunction(() => typeof window.measure === "function");
    for (const [dpr, width, dark] of [
      [1, 180, false],
      [1.5, 203, false],
      [1, 180, true],
    ]) {
      const off = await page.evaluate(
        ([dpr, width, dark]) => window.measure(false, dpr, width, dark),
        [dpr, width, dark],
      );
      const on = await page.evaluate(
        ([dpr, width, dark]) => window.measure(true, dpr, width, dark),
        [dpr, width, dark],
      );
      console.log({ renderer, dpr, width, dark, off, on });
      assert.equal(off.sceneDraws, 20);
      assert.equal(on.sceneDraws, off.sceneDraws);
      assert.deepEqual(on.size, off.size);
      assert.deepEqual([on.interior, on.exterior], [255, 0]);
      assert.ok(
        on.edges > off.edges,
        "FXAA should soften additional edge pixels",
      );
      assert.ok(
        on.halos < on.edges * 0.05,
        "filtered edge should preserve the silhouette color",
      );
    }
    if (renderer === "webgpu") {
      const textures = await page.evaluate(() => window.rebuildFxaaGraph());
      assert.equal(textures.length, 8);
      assert.ok(
        textures.every((count) => count === textures[0]),
        JSON.stringify(textures),
      );
    }
    assert.deepEqual(warnings, []);
    await page.close();
  }
} finally {
  await browser?.close();
  await server.close();
}
