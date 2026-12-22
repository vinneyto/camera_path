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
const dpr = Number(process.env.CP_MEASUREMENT_DPR ?? 1);
const zoom = Number(process.env.CP_MEASUREMENT_ZOOM ?? 1);
assert.ok(dpr >= 1 && dpr <= 2 && zoom >= 1 && zoom <= 1.65);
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
  const page = await browser.newPage({ viewport, deviceScaleFactor: dpr });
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
  await page.goto(
    `http://127.0.0.1:${server.address().port}/?renderer=${renderer}&zoom=${zoom}`,
  );
  await page.waitForFunction(
    () => window.setMeasurementCase && window.captureMeasurementFrame,
  );

  const capture = async (label, lineZ, showDepth = false, showGrid = false) => {
    await page.evaluate(
      ([lineZ, showDepth, showGrid]) => {
        window.setMeasurementCase(lineZ, showDepth, showGrid);
      },
      [lineZ, showDepth, showGrid],
    );
    await page.waitForFunction(
      (key) => window.measurementCaseReady === key,
      JSON.stringify([lineZ, showDepth, showGrid]),
    );
    const { image, pixels, samples, raster } = await page.evaluate(
      async (dpr) => {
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
          const radius = Math.ceil(5 * dpr);
          const rows = ctx.getImageData(
            Math.round(x),
            Math.round(y) - radius,
            1,
            2 * radius + 1,
          ).data;
          // Measure the entire cross section, weighting partial pixels by
          // coverage. Canvas readback returns straight (not premultiplied) RGB.
          const profile = Array.from({ length: rows.length / 4 }, (_, n) => {
            const [r, g, b, a] = rows.subarray(n * 4, n * 4 + 4);
            return (Math.max(0, r - Math.max(g, b)) * a) / 255;
          });
          const peak = Math.max(...profile);
          return {
            maxRedChroma,
            widthDevicePx:
              peak === 0 ? 0 : profile.reduce((a, b) => a + b) / peak,
            coloredRows: profile.filter((chroma) => chroma > 35).length,
            center: Array.from(
              ctx.getImageData(Math.round(x), Math.round(y), 1, 1).data,
            ),
          };
        });
        const raster = [bitmap.width, bitmap.height];
        bitmap.close();
        return { image, pixels, samples, raster };
      },
      dpr,
    );
    assert.deepEqual(raster, [viewport.width * dpr, viewport.height * dpr]);
    const png = Buffer.from(image.split(",")[1], "base64");
    if (out) await writeFile(join(out, `${renderer}-${label}.png`), png);
    const observation = {
      label,
      lineZ,
      pixels,
      samples,
      raster,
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
      dpr,
      zoom,
    }),
  );
  const baseline = await capture("model-only", null);
  const front = await capture("line-in-front", 2);
  const behind = await capture("line-behind", -2);
  const depthBefore = await capture("depth-model-only", null, true);
  const depthAfter = await capture("depth-line-in-front", 2, true);
  const gridFront = await capture("grid-line-in-front", 2, false, true);
  // The line is behind the opaque plane, but the translucent grid is close
  // enough to contribute a nearer resolved depth at part of the stroke.
  const gridBehind = await capture("grid-line-behind", -0.08, false, true);
  const gridDepthBefore = await capture(
    "depth-grid-model-only",
    null,
    true,
    true,
  );
  const gridDepthAfter = await capture(
    "depth-grid-line-in-front",
    2,
    true,
    true,
  );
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
  assert.ok(
    behind.pixels.every(
      ({ widthDevicePx }, i) => !interior[i] || widthDevicePx === 0,
    ),
    "the hidden line must not leak red even at its edges",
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
  assert.equal(
    gridDepthAfter.sha256,
    gridDepthBefore.sha256,
    "coplanar grid ordering still must not affect shared scene/model depth",
  );
  for (const { samples } of [front, behind, gridFront, gridBehind]) {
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
  assert.deepEqual(mask(gridBehind), [true, false, false, true]);
  assert.ok(
    gridBehind.pixels.every(
      ({ widthDevicePx }, i) => !interior[i] || widthDevicePx === 0,
    ),
  );
  for (const { label, pixels } of [front, gridFront]) {
    for (const [i, { widthDevicePx, coloredRows }] of pixels.entries()) {
      // The existing WebGPU compositor compares one resolved depth against
      // resolved color. Over opaque pixels it can drop a partially covered AA
      // edge row; the clear samples still measure the full rasterized width.
      const minDevicePx =
        3 * dpr - (renderer === "webgpu" && interior[i] ? 1 : 0.45);
      assert.ok(
        coloredRows >= 3 * dpr &&
          widthDevicePx >= minDevicePx &&
          widthDevicePx / dpr <= 3.45,
        `${label}: expected ~3 CSS px at DPR ${dpr}, zoom ${zoom}; measured ${widthDevicePx} device px across ${coloredRows} colored rows`,
      );
    }
  }
  console.log(
    `PASS ${renderer}: 3 CSS px, opaque occlusion, shared depth isolation and no picking`,
  );
} finally {
  await browser?.close();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}
