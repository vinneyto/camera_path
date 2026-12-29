import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { createServer } from "vite";
import { verifyPersistedVisibility } from "./timeline-visibility-fixture/verify-persisted-visibility.mjs";
import { verifyAdmission } from "./timeline-visibility-fixture/verify-admission.mjs";

// Native reproduction, not an authored timeline or a renderer replacement.
// Default: the original ungated RED diagnostic. --owner exercises production admission.
const useOwner = process.argv.includes("--owner");
const captureConflict = process.argv.includes("--capture-conflict");
const heldEdits = process.argv.includes("--held-edits");
const lateExit = process.argv.includes("--late-exit");
const regression = process.argv.includes("--expect-regression");
const mounted = process.argv.includes("--mounted");
const webgpu = process.argv.includes("--webgpu");
const bare = process.argv.includes("--bare");
const admission = process.argv
  .find((arg) => arg.startsWith("--admission="))
  ?.split("=")[1];
const persisted = process.env.CP_VISIBILITY_BROWSER_CONFIG;
const root = new URL("../", import.meta.url);
const { compilerOptions } = JSON.parse(
  await readFile(new URL("tsconfig.json", root), "utf8"),
);
const server = await createServer({
  configFile: false,
  root: fileURLToPath(root),
  ...(mounted || persisted
    ? {
        optimizeDeps: {
          entries: ["scripts/timeline-visibility-fixture/index.html"],
        },
      }
    : {}),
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
      name: "timeline-spark-witness",
      resolveId: (id) => (id === "/spark-probe.js" ? "\0spark-probe.js" : null),
      load(id) {
        if (id !== "\0spark-probe.js") return;
        return `
          import * as three from 'three';
          import { SparkGaussianRenderingBackend } from '@camera-path/scene-runtime/surface/adapters/spark/spark-gaussian-rendering-backend';
          import { raycastPlacementSurfaces } from '@camera-path/scene-runtime/picking/raycast-placement-surfaces';
          ${
            useOwner
              ? `
            import { ViewportTimelineFrame } from '@camera-path/scene-runtime/viewport/viewport-timeline-frame';
            import { viewportTimelinePlacements } from '@camera-path/scene-runtime/viewport/viewport-timeline-placements';
          `
              : ""
          }
          window.runProbe = () => (${probe.toString()})(three, SparkGaussianRenderingBackend, raycastPlacementSurfaces${useOwner ? `, ViewportTimelineFrame, viewportTimelinePlacements, ${captureConflict}` : ""});
        `;
      },
      configureServer(vite) {
        vite.middlewares.use((request, response, next) => {
          if (
            /^\/timeline-test-(red|blue|blocker|hidden)\.ply$/.test(request.url)
          ) {
            const rgb = request.url.includes("red")
              ? [1.66, -1.66, -1.66]
              : [-1.66, -1.66, 1.66];
            response.setHeader("Content-Type", "application/octet-stream");
            return response.end(Buffer.from(ply(rgb)));
          }
          if (request.url !== "/spark-witness.html") return next();
          response.setHeader("Content-Type", "text/html");
          response.end('<script type="module" src="/spark-probe.js"></script>');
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
      ...(webgpu
        ? [
            "--enable-unsafe-webgpu",
            "--use-vulkan=swiftshader",
            "--enable-features=Vulkan",
          ]
        : []),
    ],
  });
  const page = await browser.newPage({ viewport: { width: 800, height: 480 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  if (persisted) {
    const report = await verifyPersistedVisibility(
      page,
      origin,
      JSON.parse(persisted),
    ).catch((error) => {
      console.error("Browser page errors:", errors);
      throw error;
    });
    console.log(
      JSON.stringify({ chromium: browser.version(), ...report }, null, 2),
    );
  } else if (mounted) {
    const report = await (
      admission
        ? verifyAdmission(page, origin, admission)
        : verifyMounted(page, origin, webgpu)
    ).catch((error) => {
      console.error("Browser page errors:", errors);
      throw error;
    });
    console.log(
      JSON.stringify({ chromium: browser.version(), ...report }, null, 2),
    );
  } else {
    await page.goto(`${origin}/spark-witness.html`);
    await page.waitForFunction(() => window.runProbe);
    const report = await page.evaluate(() => window.runProbe());
    console.log(
      JSON.stringify({ chromium: browser.version(), ...report }, null, 2),
    );
    assert.deepEqual(errors, []);
    if (captureConflict) {
      assert.equal(report.before.elapsed, 0.999);
      assert.equal(report.after.elapsed, report.before.elapsed);
      assert.equal(report.after.onscreen, report.before.onscreen + 1);
      assert.deepEqual(report.after.target, [0, 0, 0, 255]);
      assert.equal(report.after.pick, true);
    } else {
      const { baseline, hide, hidden, show, restored } = report;
      assert.ok(baseline.target[0] > 100 && baseline.control[2] > 100);
      assert.ok(baseline.pick && baseline.controlPick);
      assert.deepEqual(hide.frame.target, baseline.target);
      assert.equal(hide.frame.pick, useOwner);
      if (!useOwner) assert.ok(hide.explicitUpdateReturnedWhileSortHeld);
      assert.notEqual(hide.frame.currentMapping, hide.frame.displayMapping);
      assert.deepEqual(hide.afterOffscreen, hide.frame);
      assert.deepEqual(hidden.target, [0, 0, 0, 255]);
      assert.equal(hidden.pick, false);
      assert.deepEqual(show.frame.target, hidden.target);
      assert.equal(show.frame.pick, !useOwner);
      if (!useOwner) assert.ok(show.explicitUpdateReturnedWhileSortHeld);
      assert.notEqual(show.frame.currentMapping, show.frame.displayMapping);
      assert.deepEqual(show.afterOffscreen, show.frame);
      assert.deepEqual(restored.target, baseline.target);
      assert.equal(restored.pick, true);
      if (useOwner) {
        assert.equal(hide.frame.onscreen, baseline.onscreen);
        assert.equal(show.frame.onscreen, hidden.onscreen);
        assert.equal(hide.frame.elapsed, 0.999);
        assert.equal(hidden.elapsed, 1);
        assert.equal(show.frame.elapsed, 1);
        assert.equal(restored.elapsed, 2);
        assert.equal(report.backward.elapsed, 1);
        assert.equal(report.backward.pick, false);
        assert.deepEqual(report.backward.target, hidden.target);
        assert.equal(report.replace.frame.pick, true);
        assert.equal(report.replace.frame.elapsed, 1.5);
        assert.equal(
          report.afterRetiredSort.onscreen,
          report.replace.frame.onscreen,
        );
        assert.equal(report.afterRetiredSort.pick, true);
        assert.deepEqual(report.afterRetiredSort.target, baseline.target);
        assert.equal(report.replaced.elapsed, 1.5);
        assert.equal(report.replaced.pick, true);
        assert.deepEqual(report.replaced.target, baseline.target);
        assert.equal(report.capture.elapsed, 1.5);
        assert.equal(report.exit.elapsed, null);
        assert.equal(report.exit.pick, true);
      }
      for (const frame of [hide.frame, hidden, show.frame, restored]) {
        assert.deepEqual(frame.control, baseline.control);
        assert.equal(frame.controlPick, true);
      }
    }
  }
  assert.deepEqual(errors, []);
} finally {
  await browser?.close();
  await server.close();
}

async function verifyMounted(page, origin, gpu) {
  const writes = [];
  await page.route("**/api/v1/**", (route) => {
    if (route.request().method() !== "GET")
      writes.push(route.request().method());
    return route.fulfill({
      status: 404,
      json: { detail: "Not part of this fixture" },
    });
  });
  await page.goto(
    `${origin}/scripts/timeline-visibility-fixture/?${gpu ? "webgpu" : "webgl"}${bare ? "&bare" : ""}`,
  );
  const read = () => page.evaluate(() => window.visibilityFixture.snapshot());
  if (bare) {
    await page.waitForFunction(() => {
      const state = window.visibilityFixture?.snapshot();
      return (
        state?.draws > 10 && state.nativeMembership === 2 && !state.sorting
      );
    });
    return { bare: await read() };
  }
  const seek = (elapsed) =>
    page.evaluate((value) => window.visibilityFixture.seek(value), elapsed);
  const mode = (value) =>
    page.evaluate((value) => window.visibilityFixture.source(value), value);
  const wait = (elapsed, pick) =>
    page.waitForFunction(
      ([elapsed, pick]) => {
        const frame = window.visibilityFixture?.snapshot();
        return (
          frame?.draws > 0 &&
          frame.elapsed === elapsed &&
          frame.picks.target === pick &&
          frame.picks.control === "control" &&
          (frame.nativeMembership === undefined ||
            frame.nativeMembership === (pick ? 2 : 1))
        );
      },
      [elapsed, pick],
      { timeout: 15_000 },
    );
  async function click(id) {
    const points = await page.evaluate(() => window.visibilityFixture.points());
    await page.mouse.click(...points[id]);
    return (await read()).hits;
  }
  async function stage() {
    const snapshot = await read();
    if (!gpu) return snapshot;
    const canvas = page.locator("canvas");
    const bounds = await canvas.boundingBox();
    const points = await page.evaluate(() => window.visibilityFixture.points());
    const image = (await canvas.screenshot()).toString("base64");
    snapshot.pixels = await page.evaluate(
      async ({ image, points, bounds }) => {
        const source = new Image();
        source.src = `data:image/png;base64,${image}`;
        await source.decode();
        const target = document.createElement("canvas");
        target.width = source.width;
        target.height = source.height;
        const context = target.getContext("2d");
        context.drawImage(source, 0, 0);
        return Object.fromEntries(
          Object.entries(points).map(([id, [x, y]]) => [
            id,
            [
              ...context.getImageData(
                Math.floor(((x - bounds.x) * source.width) / bounds.width),
                Math.floor(((y - bounds.y) * source.height) / bounds.height),
                1,
                1,
              ).data,
            ],
          ]),
        );
      },
      { image, points, bounds },
    );
    return snapshot;
  }
  await wait(0, "target");
  if (!gpu)
    await page
      .waitForFunction(
        () => {
          const { pixels } = window.visibilityFixture.snapshot();
          return (
            pixels?.target[0] > pixels?.target[2] + 30 &&
            pixels?.control[2] > pixels?.control[0] + 30
          );
        },
        undefined,
        { timeout: 15_000 },
      )
      .catch(async (error) => {
        console.error("Mounted warm-up", JSON.stringify(await read(), null, 2));
        throw error;
      });
  const baseline = await stage();
  assert.equal(baseline.renderer, gpu ? "webgpu" : "webgl");
  assert.equal(baseline.revision, 7);
  assert.deepEqual(baseline.picks, {
    target: "target",
    control: "control",
    child: null,
  });
  assert.ok(baseline.pixels.target[0] > baseline.pixels.target[2] + 30);
  assert.ok(baseline.pixels.control[2] > baseline.pixels.control[0] + 30);
  const baselineHits = await click("target");
  assert.equal(baselineHits.at(-1), "target");
  if (heldEdits) {
    await page.waitForFunction(
      () => !window.visibilityFixture.snapshot().sorting,
    );
    await page.evaluate(() => {
      window.visibilityFixture.hold();
      window.visibilityFixture.seek(1);
    });
    await page.waitForFunction(
      () => window.visibilityFixture.snapshot().entered,
    );
    const stale = await page.evaluate(() => {
      const fixture = window.visibilityFixture;
      fixture.offsetTarget(0.9);
      return {
        movedPick: fixture.pickAt(-0.7),
        movedPoint: fixture.point(-0.7),
        state: fixture.snapshot(),
      };
    });
    await page.mouse.click(...stale.movedPoint);
    const contact = await read();
    assert.deepEqual(stale.state.pixels, baseline.pixels);
    assert.equal(stale.state.elapsed, 0);
    assert.equal(stale.movedPick, regression ? "target" : null);
    assert.deepEqual(
      contact.hits,
      regression ? [...baselineHits, "target"] : baselineHits,
    );
    assert.deepEqual(contact.liveHits, regression ? [true, true] : [false]);
    await page.evaluate(() => {
      window.visibilityFixture.offsetTarget(-0.9);
      window.visibilityFixture.release();
    });
    await wait(1, null);
    await seek(2);
    await wait(2, "target");
    const recovered = await stage();
    assert.deepEqual(recovered.pixels, baseline.pixels);
    return { baseline, stale, contact, recovered, writes };
  }
  let holdHide, holdShow;
  if (!gpu) {
    await page.waitForFunction(
      () => !window.visibilityFixture.snapshot().sorting,
    );
    await page.evaluate(() => {
      window.visibilityFixture.hold();
      window.visibilityFixture.seek(1);
    });
    await page.waitForFunction(
      () => window.visibilityFixture.snapshot().entered,
    );
    holdHide = await read();
    assert.equal(holdHide.elapsed, 0);
    assert.equal(holdHide.picks.target, "target");
    assert.deepEqual(holdHide.liveHits, [true]);
    assert.deepEqual(holdHide.pixels, baseline.pixels);
    const offscreen = await page.evaluate(() =>
      window.visibilityFixture.offscreen(),
    );
    assert.equal(offscreen.elapsed, holdHide.elapsed);
    assert.equal(offscreen.draws, holdHide.draws);
    await page.evaluate(() => window.visibilityFixture.release());
  } else await seek(1);
  await wait(1, null);
  const hidden = await stage();
  assert.equal(hidden.group, false);
  assert.deepEqual(hidden.liveHits, [false]);
  if (lateExit) {
    await page.waitForFunction(
      () => !window.visibilityFixture.snapshot().sorting,
    );
    await page.evaluate(() => {
      window.visibilityFixture.hold();
      window.visibilityFixture.source("exit");
    });
    await page.waitForFunction(
      () => window.visibilityFixture.snapshot().entered,
    );
    const start = await page.evaluate(() => performance.now());
    await page.waitForFunction(
      (start) => performance.now() - start > 4300,
      start,
    );
    const expired = await read();
    assert.equal(expired.sorting, true);
    assert.equal(expired.autoUpdate, !regression);
    if (regression) assert.equal(expired.elapsed, 1);
    else {
      assert.equal(expired.elapsed, null);
      assert.equal(expired.picks.control, null);
      assert.deepEqual(expired.pixels.control, baseline.pixels.child);
    }
    await page.evaluate(() => window.visibilityFixture.release());
    await page.waitForFunction(() => {
      const state = window.visibilityFixture.snapshot();
      return !state.sorting && state.nativeMembership === 2;
    });
    if (!regression) await wait(null, "target");
    else
      await page.waitForFunction(
        (start) => performance.now() - start > 400,
        await page.evaluate(() => performance.now()),
      );
    const recovered = await read();
    assert.equal(recovered.autoUpdate, !regression);
    assert.equal(recovered.elapsed, regression ? 1 : null);
    assert.equal(recovered.picks.target, regression ? null : "target");
    assert.deepEqual(
      recovered.pixels,
      regression ? hidden.pixels : baseline.pixels,
    );
    return { baseline, hidden, expired, recovered, writes };
  }
  const hiddenHits = await click("target");
  assert.deepEqual(hiddenHits, baselineHits);
  assert.notDeepEqual(hidden.pixels.target, baseline.pixels.target);
  assert.deepEqual(hidden.pixels.control, baseline.pixels.control);
  assert.deepEqual(hidden.pixels.child, baseline.pixels.child);
  if (!gpu) {
    await page.waitForFunction(
      () => !window.visibilityFixture.snapshot().sorting,
    );
    await page.evaluate(() => {
      window.visibilityFixture.hold();
      window.visibilityFixture.seek(2);
    });
    await page.waitForFunction(
      () => window.visibilityFixture.snapshot().entered,
    );
    holdShow = await read();
    assert.equal(holdShow.elapsed, 1);
    assert.equal(holdShow.picks.target, null);
    assert.deepEqual(holdShow.pixels, hidden.pixels);
    await page.evaluate(() => window.visibilityFixture.release());
  } else await seek(2);
  await wait(2, "target");
  const shown = await stage();
  assert.equal(shown.group, true);
  assert.equal(shown.picks.child, null);
  assert.deepEqual(shown.pixels, baseline.pixels);
  assert.equal((await click("target")).at(-1), "target");
  assert.deepEqual((await read()).liveHits, [false, true]);
  await seek(1);
  await wait(1, null);
  const backward = await stage();
  assert.deepEqual(backward.pixels, hidden.pixels);
  await mode("empty");
  await wait(null, "target");
  const replaced = await read();
  assert.equal(replaced.group, null);
  assert.equal(replaced.revision, null);
  await mode("initial");
  await wait(1, null);
  await mode("exit");
  await wait(null, "target");
  const exited = await read();
  assert.deepEqual(exited.picks, baseline.picks);
  assert.equal(exited.saved, baseline.saved);
  await mode("initial");
  await seek(0.75);
  await wait(0.75, "target");
  await page.evaluate(() => window.visibilityFixture.play(true));
  await page.waitForFunction(
    () => {
      const frame = window.visibilityFixture.snapshot();
      return (
        frame.elapsed > 1 &&
        frame.group === false &&
        frame.picks.target === null
      );
    },
    undefined,
    { timeout: 10_000 },
  );
  const pausedAt = await page.evaluate(() =>
    window.visibilityFixture.play(false),
  );
  await page.waitForFunction(
    (elapsed) => window.visibilityFixture.snapshot().elapsed === elapsed,
    pausedAt,
  );
  const played = await read();
  assert.ok(played.elapsed > 1);
  await page.waitForFunction(
    (draws) => window.visibilityFixture.snapshot().draws >= draws + 2,
    played.draws,
  );
  assert.equal((await read()).elapsed, played.elapsed);
  assert.deepEqual(writes, []);
  return {
    baseline,
    holdHide,
    hidden,
    holdShow,
    shown,
    backward,
    replaced,
    exited,
    played,
    writes,
  };
}

function ply(rgb) {
  const fields =
    "x y z f_dc_0 f_dc_1 f_dc_2 opacity scale_0 scale_1 scale_2 rot_0 rot_1 rot_2 rot_3".split(
      " ",
    );
  const bytes = new TextEncoder().encode(
    `ply\nformat binary_little_endian 1.0\nelement vertex 1\n${fields.map((name) => `property float ${name}\n`).join("")}end_header\n`,
  );
  const values = [0, 0, 0, ...rgb, 3, -1.2, -1.2, -1.2, 1, 0, 0, 0];
  const buffer = new Uint8Array(bytes.length + values.length * 4);
  buffer.set(bytes);
  const view = new DataView(buffer.buffer);
  values.forEach((v, i) => view.setFloat32(bytes.length + i * 4, v, true));
  return buffer.buffer;
}

async function probe(
  three,
  Backend,
  raycast,
  Owner,
  placements,
  captureConflict,
) {
  const {
    Group,
    PerspectiveCamera,
    Raycaster,
    Scene,
    Vector2,
    Vector3,
    WebGLRenderer,
    WebGLRenderTarget,
  } = three;
  const renderer = new WebGLRenderer({
    antialias: false,
    preserveDrawingBuffer: true,
  });
  renderer.setSize(256, 128);
  document.body.append(renderer.domElement);
  const backend = new Backend({ renderer });
  backend.setBackground([0, 0, 0, 1]);
  const scene = new Scene();
  const owner = Owner && new Owner(scene, backend);
  const camera = new PerspectiveCamera(50, 2, 0.1, 100);
  camera.position.set(0, 0, 6);
  camera.updateMatrixWorld();
  const spark = backend.container;
  const offscreen = new WebGLRenderTarget(256, 128);
  const gl = renderer.getContext();
  const adapter = gl.getExtension("WEBGL_debug_renderer_info");
  const adapterName =
    adapter && gl.getParameter(adapter.UNMASKED_RENDERER_WEBGL);
  const target = new Group();
  const control = new Group();
  target.position.x = -1.6;
  control.position.x = 1.6;
  scene.add(spark, target, control);
  placements?.set(target, "target");
  placements?.set(control, "control");
  const initialSource = {
    revision: 7,
    objects: [
      { id: "parent", parent_id: null, group: true, visible: true },
      { id: "target", parent_id: "parent", visible: true },
      { id: "control", parent_id: null, visible: true },
    ],
    tracks: [
      {
        property: "visible",
        target: { kind: "group", id: "parent" },
        enabled: true,
        keys: [
          { id: "hide", time_seconds: 1, value: false },
          { id: "show", time_seconds: 2, value: true },
        ],
      },
    ],
  };
  let onscreen = 0;
  let elapsed = 0.999;
  let source = initialSource;

  function ply(rgb) {
    const fields =
      "x y z f_dc_0 f_dc_1 f_dc_2 opacity scale_0 scale_1 scale_2 rot_0 rot_1 rot_2 rot_3".split(
        " ",
      );
    const bytes = new TextEncoder().encode(
      `ply\nformat binary_little_endian 1.0\nelement vertex 1\n${fields.map((name) => `property float ${name}\n`).join("")}end_header\n`,
    );
    const values = [0, 0, 0, ...rgb, 3, -1.2, -1.2, -1.2, 1, 0, 0, 0];
    const buffer = new Uint8Array(bytes.length + values.length * 4);
    buffer.set(bytes);
    const view = new DataView(buffer.buffer);
    values.forEach((v, i) => view.setFloat32(bytes.length + i * 4, v, true));
    return buffer.buffer;
  }
  await Promise.all(
    [
      [target, [1.66, -1.66, -1.66]],
      [control, [-1.66, -1.66, 1.66]],
    ].map(async ([parent, rgb]) => {
      const cloud = await backend.createCloud({
        kind: "buffer",
        buffer: ply(rgb),
        name: "witness.ply",
      });
      cloud.object.userData.sceneSurfacePickable = true;
      parent.add(cloud.object);
    }),
  );

  function point(group) {
    return new Vector3()
      .setFromMatrixPosition(group.matrixWorld)
      .project(camera);
  }
  function pick(group) {
    const { x, y } = point(group);
    const raycaster = new Raycaster();
    raycaster.setFromCamera(new Vector2(x, y), camera);
    return !!raycast(scene, raycaster);
  }
  function pixel(group) {
    const { x, y } = point(group);
    const pixels = new Uint8Array(4);
    gl.readPixels(
      Math.floor((x + 1) * 128),
      Math.floor((y + 1) * 64),
      1,
      1,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      pixels,
    );
    return [...pixels];
  }
  function readCanvas() {
    const targetPixel = pixel(target);
    const controlPixel = pixel(control);
    const glError = gl.getError();
    if (glError) throw new Error(`Unexpected WebGL error ${glError}`);
    return {
      target: targetPixel,
      control: controlPixel,
      pick: pick(target),
      controlPick: pick(control),
      displayMapping: spark.display.mappingVersion,
      currentMapping: spark.current.mappingVersion,
      ...(owner && {
        onscreen,
        elapsed: owner.readPresented()?.elapsedSeconds ?? null,
      }),
    };
  }
  function frame(capture = false, samplePixels = true) {
    // This is the default framebuffer, not the accumulation or depth target.
    if (renderer.getRenderTarget() !== null)
      throw new Error("Wrong render target");
    const draw = () => {
      renderer.render(scene, camera);
      onscreen++;
    };
    if (owner)
      owner.submit({
        source,
        elapsedSeconds: elapsed,
        camera,
        draw,
        capture,
        canDraw: () =>
          renderer.getRenderTarget() === null && !gl.isContextLost(),
      });
    else draw();
    return samplePixels ? readCanvas() : undefined;
  }
  async function until(predicate, description) {
    const deadline = performance.now() + 10_000;
    while (!predicate()) {
      if (performance.now() > deadline) throw new Error(description);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
  async function transition(visible, options = {}) {
    const readback = spark.readbackDepth;
    const gate = Promise.withResolvers();
    let entered = false;
    spark.readbackDepth = async function (options) {
      entered = true;
      await gate.promise;
      return readback.call(this, options);
    };
    try {
      if (owner) elapsed = visible ? 2 : 1;
      else target.visible = visible;
      let sample = frame();
      await until(
        () => entered,
        "No native sort readback after first viewport draw",
      );
      // Even the public awaited update does not fence an already running sort.
      if (!owner) {
        let returned = false;
        const update = spark.update({ scene, camera }).then(() => {
          returned = true;
        });
        await until(
          () => returned,
          "Explicit update did not return under the native hold",
        );
        await update;
      }
      if (options.replace) {
        source = { ...initialSource, tracks: [] };
        elapsed = 1.5;
        sample = frame();
      }
      renderer.setRenderTarget(offscreen);
      try {
        if (owner)
          owner.submit({
            source,
            elapsedSeconds: 30,
            camera,
            draw: () => {
              throw new Error("Offscreen draw admitted");
            },
            canDraw: () => renderer.getRenderTarget() === null,
          });
        renderer.render(scene, camera);
      } finally {
        renderer.setRenderTarget(null);
      }
      return {
        frame: sample,
        afterOffscreen: readCanvas(),
        explicitUpdateReturnedWhileSortHeld: entered && spark.sorting,
      };
    } finally {
      spark.readbackDepth = readback;
      gate.resolve();
      await until(
        () => !spark.sorting && spark.current === spark.display,
        "Native mapping did not settle after sort release",
      );
    }
  }
  try {
    if (owner) renderer.render(scene, camera);
    else frame();
    await until(
      () => spark.display.mapping.length === 2 && !spark.sorting,
      "The editor's default Spark mode did not sort both synthetic clouds",
    );
    const baseline = frame();
    if (captureConflict) {
      elapsed = 1;
      // Do not sample the canvas while Spark has its GPU sort pack-buffer bound.
      frame(true, false);
      await until(
        () => !spark.sorting && spark.display.mapping.length === 1,
        "Capture candidate did not finish its native sort",
      );
      return { adapterName, before: baseline, after: frame(true) };
    }
    const hide = await transition(false);
    const hidden = frame();
    const show = await transition(true);
    const restored = frame();
    if (!owner) return { adapterName, baseline, hide, hidden, show, restored };
    await transition(false);
    const backward = frame();
    await transition(true);
    frame();
    const replace = await transition(false, { replace: true });
    const afterRetiredSort = frame();
    await until(
      () => !spark.sorting && spark.display.mapping.length === 2,
      "Replacement did not sort",
    );
    const replaced = frame();
    elapsed = 1.75;
    const capture = frame(true);
    source = undefined;
    const exit = frame();
    return {
      adapterName,
      baseline,
      hide,
      hidden,
      show,
      restored,
      backward,
      replace,
      afterRetiredSort,
      replaced,
      capture,
      exit,
    };
  } finally {
    owner?.reset();
    backend.dispose();
    offscreen.dispose();
    renderer.dispose();
  }
}
