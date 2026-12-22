import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright";

// Run from the frontend workspace with Node 24 and Playwright Chromium.
const renderer = process.env.CP_MEASUREMENT_RENDERER;
assert.ok(
  ["webgpu", "webgl"].includes(renderer),
  "Set CP_MEASUREMENT_RENDERER to webgpu or webgl",
);
const out = process.env.CP_MEASUREMENT_EVIDENCE;
if (out) await mkdir(out, { recursive: true });
const { outputFiles } = await build({
  absWorkingDir: fileURLToPath(new URL("../", import.meta.url)),
  entryPoints: ["scripts/measurement-occlusion-fixture.tsx"],
  bundle: true,
  write: false,
  platform: "browser",
  format: "iife",
  jsx: "automatic",
  define: { "process.env.NODE_ENV": '"production"' },
});
const server = createServer((request, response) => {
  if (request.url === "/fixture.js") {
    response.writeHead(200, { "Content-Type": "text/javascript" });
    response.end(outputFiles[0].contents);
  } else {
    response.writeHead(200, { "Content-Type": "text/html" });
    response.end(
      '<!doctype html><meta charset="utf-8"><div id="root" style="position:fixed;inset:0;background:#000"></div><script src="/fixture.js"></script>',
    );
  }
});
let browser;
try {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const args = ["--enable-unsafe-swiftshader", "--use-angle=swiftshader"];
  if (renderer === "webgpu")
    args.push(
      "--enable-unsafe-webgpu",
      "--use-vulkan=swiftshader",
      "--enable-features=Vulkan",
    );
  browser = await chromium.launch({
    executablePath: process.env.CP_EDITOR_CHROMIUM_PATH,
    args,
  });
  const viewport = { width: 720, height: 480 };
  const page = await browser.newPage({ viewport, deviceScaleFactor: 1 });
  if (renderer === "webgpu") {
    await page.addInitScript(() => {
      const requestAdapter = navigator.gpu.requestAdapter.bind(navigator.gpu);
      navigator.gpu.requestAdapter = async (...args) => {
        const adapter = await requestAdapter(...args);
        if (adapter) {
          const { vendor, architecture, description, isFallbackAdapter } =
            adapter.info;
          window.measurementAdapter = {
            vendor,
            architecture,
            description,
            isFallbackAdapter,
          };
        }
        return adapter;
      };
    });
  }
  const errors = [];
  page.on("pageerror", (error) => {
    errors.push(error.message);
    console.error(error);
  });
  page.on("console", (message) => {
    if (
      message.type() === "error" ||
      /Invalid CommandBuffer|Validation Error/i.test(message.text())
    )
      errors.push(message.text());
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/?${renderer}`);
  await page.waitForFunction(
    () => window.setMeasurementCase && window.captureMeasurementFrame,
  );

  const capture = async (label, lineZ, showDepth = false) => {
    const { image, pixels, samples } = await page.evaluate(
      async ({ lineZ, showDepth }) => {
        window.setMeasurementCase(lineZ, showDepth);
        const { image, samples } = await window.captureMeasurementFrame();
        const bitmap = await createImageBitmap(
          await (await fetch(image)).blob(),
        );
        const ctx = new OffscreenCanvas(bitmap.width, bitmap.height).getContext(
          "2d",
        );
        ctx.drawImage(bitmap, 0, 0);
        const pixels = samples.map(({ pixel: [x, y] }) => {
          const { data } = ctx.getImageData(
            Math.round(x) - 2,
            Math.round(y) - 2,
            5,
            5,
          );
          let maxRedChroma = 0;
          for (let i = 0; i < data.length; i += 4) {
            maxRedChroma = Math.max(
              maxRedChroma,
              data[i] - Math.max(data[i + 1], data[i + 2]),
            );
          }
          return {
            maxRedChroma,
            center: Array.from(
              ctx.getImageData(Math.round(x), Math.round(y), 1, 1).data,
            ),
          };
        });
        bitmap.close();
        return { image, pixels, samples };
      },
      { lineZ, showDepth },
    );
    const png = Buffer.from(image.split(",")[1], "base64");
    if (out) await writeFile(join(out, `${renderer}-${label}.png`), png);
    const observation = {
      label,
      lineZ,
      pixels,
      samples,
      sha256: createHash("sha256").update(png).digest("hex"),
    };
    console.log(JSON.stringify(observation));
    return observation;
  };
  const adapter = await page.evaluate((renderer) => {
    if (renderer === "webgpu") return window.measurementAdapter;
    const gl = document.querySelector("canvas").getContext("webgl2");
    const extension = gl.getExtension("WEBGL_debug_renderer_info");
    return gl.getParameter(extension.UNMASKED_RENDERER_WEBGL);
  }, renderer);
  assert.match(JSON.stringify(adapter), /SwiftShader/i);
  console.log(
    JSON.stringify({
      renderer,
      adapter,
      browser: browser.version(),
      viewport,
      dpr: 1,
    }),
  );
  const baseline = await capture("model-only", null);
  const front = await capture("line-in-front", 2);
  const behind = await capture("line-behind", -2);
  const depthBefore = await capture("depth-model-only", null, true);
  const depthAfter = await capture("depth-line-in-front", 2, true);
  assert.deepEqual(errors, []);
  const mask = ({ pixels }) =>
    pixels.map(({ maxRedChroma }) => maxRedChroma > 35);
  const interior = [false, true, true, false];
  assert.deepEqual(
    baseline.pixels.map(
      ({ center: [r, g, b, a] }) => a === 255 && r === g && r === b && r > 40,
    ),
    interior,
    "the samples straddle a real opaque gray mesh",
  );
  assert.deepEqual(
    mask(baseline),
    [false, false, false, false],
    "no red in the control frame",
  );
  assert.deepEqual(
    mask(behind),
    [true, false, false, true],
    "a behind line is visible only outside the mesh",
  );
  const depthCenters = depthBefore.pixels.map(({ center: [r, g, b, a] }) =>
    a !== 255
      ? "clear"
      : g > Math.max(r, b) + 35
        ? "green"
        : b > Math.max(r, g) + 35
          ? "blue"
          : "other",
  );
  assert.deepEqual(
    depthCenters,
    renderer === "webgpu"
      ? ["blue", "green", "green", "blue"]
      : Array(4).fill("green"),
    "the shared-depth probe is visibly active",
  );
  assert.equal(
    depthAfter.sha256,
    depthBefore.sha256,
    "the foreground decoration never writes shared scene/model depth",
  );
  for (const { samples } of [front, behind]) {
    assert.deepEqual(
      samples.map(({ hits }) => hits),
      [[], ["opaque-plane"], ["opaque-plane"], []],
    );
    assert.ok(
      samples.every(
        ({ lineExcluded, realLineHits, forcedLineHits }) =>
          lineExcluded && realLineHits > 0 && forcedLineHits === 0,
      ),
      "the raycaster must reach line geometry in the positive control, never pick the actual line",
    );
  }
  assert.deepEqual(
    mask(front),
    [true, true, true, true],
    "a foreground line stays visible through the projected mesh interior",
  );
  console.log(
    `PASS ${renderer}: opaque occlusion, shared depth isolation and no picking`,
  );
} finally {
  await browser?.close();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}
