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
    const base = `http://127.0.0.1:${server.httpServer.address().port}`;
    await page.goto(`${base}/scripts/viewport-fade-fixture/?${renderer}`);
    await page.waitForFunction(() => typeof window.probe === "function");
    const run = (mode, glass = false) =>
      page.evaluate(
        ([mode, glass]) => window.probe(mode, glass),
        [mode, glass],
      );
    const annotations = await page.evaluate(() => window.measureAnnotations());
    const factors = [0, 0.5, 1, 0.5, 0, 0.5];
    for (const [index, { geometry, badges }] of annotations.entries()) {
      const factor = factors[index];
      assert.deepEqual(badges, Array(3).fill([factor === 0, factor]));
      for (const [channel, sum] of geometry.entries()) {
        const opaque = annotations[2].geometry[channel];
        assert.ok(opaque > 500, JSON.stringify({ renderer, annotations }));
        if (factor === 0)
          assert.equal(sum, 0, JSON.stringify({ renderer, annotations }));
        else if (factor < 1)
          assert.ok(
            sum > 0 && sum < opaque,
            JSON.stringify({ renderer, annotations }),
          );
      }
    }
    assert.deepEqual(
      annotations[1],
      annotations[3],
      `${renderer}: same envelope on fade-in and fade-out`,
    );
    assert.deepEqual(
      annotations[1],
      annotations[5],
      `${renderer}: same envelope after backward seek`,
    );
    const opaque = await run("OPAQUE");
    const mask = await run("MASK");
    const blend = await run("BLEND");
    assert.ok(Math.abs(opaque[1][0] - opaque[1][1]) <= 2);
    assert.ok(opaque[1][0] > 30 && opaque[1][0] < opaque[0][0] - 25);
    assert.ok(mask[1][0] < 5 && Math.abs(mask[1][1] - opaque[1][1]) <= 2);
    assert.ok(
      blend[1][0] < 5 && blend[1][1] > 20 && blend[1][1] < opaque[1][1] - 5,
    );
    const glass = renderer === "webgl" ? await run("OPAQUE", true) : undefined;
    if (glass) assert.ok(glass[1][0] > 25 && glass[1][0] < glass[0][0] - 15);
    console.log(
      JSON.stringify({ renderer, annotations, opaque, mask, blend, glass }),
    );
    await page.close();
  }
} finally {
  await browser?.close();
  await server.close();
}
