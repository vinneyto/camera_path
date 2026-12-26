import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { createServer } from "vite";

if (process.env.CP_TEST_GROUP_FOCUS_RENDERERS !== "1") {
  throw new Error(
    "Opt in with CP_TEST_GROUP_FOCUS_RENDERERS=1 (loopback fixture)",
  );
}
const renderer = process.argv[2];
assert.ok(["webgpu", "webgl"].includes(renderer), "pass webgpu or webgl");
const portableRadix =
  process.env.CP_FOCUS_PORTABLE_RADIX === "1" && renderer === "webgpu";
const root = new URL("../", import.meta.url);
const { compilerOptions } = JSON.parse(
  await readFile(new URL("tsconfig.json", root), "utf8"),
);
const assets = new Map([
  ["/focus-blend.glb", blendGlb()],
  ["/focus-red.ply", splatPly([1.66, -1.32, -1.25], 0.62)],
  ["/focus-blue.ply", splatPly([-1.38, 0.4, 1.65], 0.41)],
]);
const server = await createServer({
  configFile: false,
  root: fileURLToPath(root),
  resolve: {
    alias: Object.entries(compilerOptions.paths)
      .sort(([a], [b]) => b.length - a.length)
      .map(([pattern, [path]]) => ({
        find: new RegExp(`^${pattern.replace(/\*/g, "(.*)")}$`),
        replacement: fileURLToPath(new URL(path.replace(/\*/g, "$1"), root)),
      })),
  },
  server: { host: "127.0.0.1", port: 0, watch: null },
  plugins: [
    {
      name: "synthetic-focus-renderer-assets",
      configureServer(vite) {
        vite.middlewares.use((request, response, next) => {
          const asset = assets.get(request.url);
          if (!asset) return next();
          response.setHeader("Content-Type", "application/octet-stream");
          response.end(asset);
        });
      },
    },
  ],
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
  const page = await browser.newPage({ viewport: { width: 400, height: 300 } });
  if (portableRadix) {
    // Test the dependency's native portable radix path, not a mock kernel.
    await page.addInitScript(() => {
      const requestDevice = GPUAdapter.prototype.requestDevice;
      GPUAdapter.prototype.requestDevice = function (descriptor = {}) {
        return requestDevice.call(this, {
          ...descriptor,
          requiredFeatures: [...(descriptor.requiredFeatures ?? [])].filter(
            (feature) => feature !== "subgroups",
          ),
        });
      };
    });
  }
  page.setDefaultTimeout(30_000);
  const errors = [];
  page.on("pageerror", (error) => {
    errors.push(error.message);
    console.error(error);
  });
  page.on("console", (message) => {
    if (
      /GPUValidationError|Invalid CommandBuffer|Error while parsing WGSL|Error while validating|THREE\.TSL:|WebGL: INVALID|Shader Error/.test(
        message.text(),
      )
    ) {
      errors.push(message.text());
      console.error(message.text());
    }
  });
  await page.goto(
    `http://127.0.0.1:${server.httpServer.address().port}/scripts/group-focus-renderer-fixture/?${renderer}`,
  );
  await page.waitForFunction(() =>
    Object.values(window.focusProbe?.snapshot() ?? { waiting: {} }).every(
      ({ uuid }) => uuid,
    ),
  );
  const state = (enabled, effect = true) =>
    page.evaluate(
      ([enabled, effect]) => window.focusProbe.step(enabled, effect),
      [enabled, effect],
    );
  const points = await page.evaluate(() => window.focusProbe.points);
  const canvas = page.locator("canvas");
  const output = process.env.CP_FOCUS_CAPTURE_DIR;
  async function capture(label, backdrop) {
    await page.evaluate((color) => {
      document.body.style.background = color;
    }, backdrop);
    const png = await canvas.screenshot({
      ...(output && label
        ? { path: `${output}/${renderer}-${label}.png` }
        : {}),
    });
    return page.evaluate(
      async ({ image, points }) => {
        const img = new Image();
        img.src = `data:image/png;base64,${image}`;
        await img.decode();
        const target = document.createElement("canvas");
        target.width = img.width;
        target.height = img.height;
        const pixels = target.getContext("2d");
        pixels.drawImage(img, 0, 0);
        return Object.fromEntries(
          Object.entries(points).map(([id, [x, y]]) => [
            id,
            [...pixels.getImageData(x, y, 1, 1).data].slice(0, 3),
          ]),
        );
      },
      { image: png.toString("base64"), points },
    );
  }
  const primary = "#234b77";
  const alternate = "#99c1ed";
  const initial = await state(false);
  let baseline;
  for (let attempt = 0; attempt < 8; attempt++) {
    baseline = await capture(null, primary);
    if (
      baseline.splatNear[0] > baseline.empty[0] + 35 &&
      baseline.splatMix[0] > baseline.empty[0] + 15
    )
      break;
    await state(false);
  }
  baseline = await capture("inactive", primary);
  const baselineAlt = await capture("inactive-alt", alternate);
  const active = await state(true);
  const focused = await capture("active", primary);
  const focusedAlt = await capture("active-alt", alternate);
  const restored = await state(false);
  const after = await capture("restored", primary);
  const effectOff =
    renderer === "webgpu"
      ? (await state(true, false), await capture("active-no-effect", primary))
      : null;
  const tileStatus = await page.evaluate(() => window.focusProbe.tileStatus());
  console.log(
    JSON.stringify(
      {
        renderer,
        initial,
        active,
        restored,
        baseline,
        baselineAlt,
        focused,
        focusedAlt,
        after,
        effectOff,
        errors,
        tileStatus,
      },
      null,
      2,
    ),
  );
  assert.deepEqual(errors, []);
  if (renderer === "webgpu") assert.equal(tileStatus?.initialized, true);
  if (portableRadix) assert.equal(tileStatus?.radixBackend, "workgroup");
  for (const id of ["meshNear", "splatNear"]) {
    assert.equal(
      initial[id].picked,
      true,
      `${id} must be pickable before focus`,
    );
    assert.equal(
      active[id].picked,
      false,
      `${id} must not be pickable outside focus`,
    );
    assert.deepEqual(active[id], {
      ...initial[id],
      outside: true,
      picked: false,
    });
    assert.deepEqual(restored[id], initial[id]);
  }
  for (const id of ["meshInside", "splatInside"]) {
    assert.equal(initial[id].picked, true);
    assert.deepEqual(active[id], initial[id]);
    assert.deepEqual(restored[id], initial[id]);
  }
  const delta = (a, b) => a.map((v, i) => v - b[i]);
  const distance = (a, b) => Math.max(...delta(a, b).map(Math.abs));
  const close = (a, b, tol, label) =>
    assert.ok(distance(a, b) <= tol, `${label}: ${a} vs ${b}`);
  for (const type of ["mesh", "splat"]) {
    close(
      baseline[`${type}Near`],
      baseline[`${type}Inside`],
      4,
      `${type} baseline outside/inside`,
    );
    close(
      focused[`${type}Near`],
      focused[`${type}Far`],
      4,
      `${type} equal focused near/far`,
    );
    assert.ok(
      baseline[`${type}Near`][0] > baseline.empty[0] + 35,
      `${type} must produce actual red pixels`,
    );
  }
  for (const id of [
    "meshNear",
    "meshFar",
    "premul",
    "overlapFront",
    "overlapBack",
    "inFront",
    "splatNear",
    "splatFar",
    "splatMix",
    "opaqueOutside",
  ]) {
    assert.ok(
      distance(baseline[id], focused[id]) > 7,
      `${id} must visibly fog`,
    );
    close(
      delta(baselineAlt[id], baseline[id]),
      delta(focusedAlt[id], focused[id]),
      3,
      `${id} unchanged coverage across two backdrops`,
    );
  }
  for (const id of ["meshNear", "splatNear", "splatMix"]) {
    const backdropContribution = distance(baselineAlt[id], baseline[id]);
    assert.ok(
      backdropContribution > 10 && backdropContribution < 105,
      `${id} has genuine fractional coverage`,
    );
  }
  for (const id of [
    "meshInside",
    "splatInside",
    "bareOpaque",
    "occluded",
    "splatOccluded",
    "helper",
    "empty",
  ]) {
    close(focused[id], baseline[id], 2, `${id} untouched while active`);
  }
  close(
    focused.premul,
    focused.meshNear,
    3,
    "premultiplied and straight inputs agree",
  );
  close(
    focused.occluded,
    focused.bareOpaque,
    2,
    "opaque panel occludes blended mesh",
  );
  close(
    focused.splatOccluded,
    focused.bareOpaque,
    2,
    "opaque panel occludes native splat",
  );
  assert.ok(
    distance(focused.inFront, focused.bareOpaque) > 10,
    "front blended mesh is not occluded by an opaque panel behind it",
  );
  assert.ok(
    distance(focused.overlapFront, focused.overlapBack) > 10,
    "different transparent order must remain distinguishable",
  );
  assert.ok(
    distance(baseline.splatMix, baseline.splatNear) > 10,
    "inside blue and outside red composite together",
  );
  assert.ok(
    distance(
      delta(baselineAlt.splatMix, baseline.splatMix),
      delta(baselineAlt.splatNear, baseline.splatNear),
    ) > 8,
    "the second splat contributes real coverage",
  );
  for (const id of Object.keys(points))
    close(after[id], baseline[id], 2, `${id} restored`);
  if (renderer === "webgl") {
    const fog = [139, 146, 158];
    const strength = 0.62;
    const tinted = (before, fogged) =>
      before * (1 - strength) + fogged * strength;
    close(baseline.outsideDirect, [218, 22, 8], 1, "unfogged red panel");
    assert.ok(
      baseline.throughGlass[0] < baseline.outsideDirect[0] - 8 &&
        baseline.throughGlass[0] > 170,
      "in-group glass must shade the sampled red panel",
    );
    close(
      focused.outsideDirect,
      baseline.outsideDirect.map((v, i) => tinted(v, fog[i])),
      1,
      "the directly visible panel receives sRGB presentation fog",
    );
    close(
      focused.meshNear,
      baseline.meshNear.map((v, i) =>
        tinted(v, fog[i] * 0.45 + baseline.empty[i] * 0.55),
      ),
      2,
      "GLB BLEND applies the same sRGB fog at its original 0.45 alpha",
    );
    close(
      focused.throughGlass,
      baseline.throughGlass,
      2,
      "in-group glass must sample the unfogged transmission pass",
    );
  }
  if (effectOff) {
    for (const id of ["meshNear", "splatNear"])
      assert.ok(
        distance(focused[id], effectOff[id]) > 5,
        `${id} remains downstream of post effects`,
      );
  }
  console.log(`Group focus renderer probe passed: ${renderer}`);
} finally {
  await browser?.close();
  await server.close();
}

function blendGlb() {
  // Center probes lie away from a shared triangle edge. Keep geometry bounded
  // so nearby projection probes do not see a neighbor's oversized triangle.
  const data = Buffer.alloc(36);
  [-0.9, -0.75, 0, 0.9, -0.75, 0, 0, 0.85, 0].forEach((value, i) =>
    data.writeFloatLE(value, i * 4),
  );
  const material = (rgba, alphaMode) => ({
    pbrMetallicRoughness: { baseColorFactor: rgba },
    extensions: { KHR_materials_unlit: {} },
    alphaMode,
  });
  const doc = {
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0, 1, 2] }],
    extensionsUsed: ["KHR_materials_unlit"],
    nodes: ["blend-source", "blend-blue", "opaque-source"].map(
      (name, mesh) => ({ name, mesh }),
    ),
    meshes: [0, 1, 2].map((material) => ({
      primitives: [{ attributes: { POSITION: 0 }, material }],
    })),
    materials: [
      material([0.87, 0.035, 0.018, 0.45], "BLEND"),
      material([0.03, 0.14, 0.88, 0.55], "BLEND"),
      material([0.035, 0.62, 0.39, 1], "OPAQUE"),
    ],
    buffers: [{ byteLength: data.length }],
    bufferViews: [{ buffer: 0, byteLength: data.length }],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: 3,
        type: "VEC3",
        min: [-0.9, -0.75, 0],
        max: [0.9, 0.85, 0],
      },
    ],
  };
  const json = JSON.stringify(doc);
  const chunk = Buffer.from(json.padEnd(Math.ceil(json.length / 4) * 4, " "));
  const glb = Buffer.alloc(28 + chunk.length + data.length);
  for (const [offset, value] of [
    [0, 0x46546c67],
    [4, 2],
    [8, glb.length],
    [12, chunk.length],
    [16, 0x4e4f534a],
    [20 + chunk.length, data.length],
    [24 + chunk.length, 0x004e4942],
  ])
    glb.writeUInt32LE(value, offset);
  chunk.copy(glb, 20);
  data.copy(glb, 28 + chunk.length);
  return glb;
}

function splatPly(rgb, opacity) {
  const fields =
    "x y z f_dc_0 f_dc_1 f_dc_2 opacity scale_0 scale_1 scale_2 rot_0 rot_1 rot_2 rot_3".split(
      " ",
    );
  const header = Buffer.from(
    `ply\nformat binary_little_endian 1.0\nelement vertex 1\n${fields.map((name) => `property float ${name}\n`).join("")}end_header\n`,
  );
  const row = [
    0,
    0,
    0,
    ...rgb,
    Math.log(opacity / (1 - opacity)),
    -1.0,
    -1.0,
    -1.0,
    1,
    0,
    0,
    0,
  ];
  const data = Buffer.alloc(row.length * 4);
  row.forEach((value, i) => data.writeFloatLE(value, i * 4));
  return Buffer.concat([header, data]);
}
