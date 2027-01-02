import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import tailwind from "@tailwindcss/postcss";
import { chromium } from "playwright";
import { createServer } from "vite";
import { verifyOverlayWheel } from "./scene-review-fixture/verify-overlay-wheel.mjs";

assert.equal(process.env.CP_TEST_DESKTOP_CAMERA_COMMENT, "1");
const {
  backend,
  project,
  id,
  platform,
  wheel,
  renderer = "webgl",
} = JSON.parse(process.env.CP_CAMERA_COMMENT_CONFIG);
assert.equal(new URL(backend).hostname, "127.0.0.1");
assert.ok(process.env.CP_CAMERA_COMMENT_TOKEN);
const root = new URL("../", import.meta.url);
const { compilerOptions } = JSON.parse(
  await readFile(new URL("tsconfig.json", root), "utf8"),
);
const server = await createServer({
  configFile: false,
  root: fileURLToPath(root),
  css: { postcss: { plugins: [tailwind()] } },
  resolve: {
    alias: [
      {
        find: /^next\/navigation$/,
        replacement: fileURLToPath(
          new URL(
            "./scene-review-fixture/fixture-navigation.ts",
            import.meta.url,
          ),
        ),
      },
      {
        find: /^next\/link$/,
        replacement: fileURLToPath(
          new URL("./scene-review-fixture/fixture-link.tsx", import.meta.url),
        ),
      },
      ...Object.entries(compilerOptions.paths)
        .sort(([a], [b]) => b.length - a.length)
        .map(([key, [path]]) => ({
          find: new RegExp(`^${key.replace(/\*/g, "(.*)")}$`),
          replacement: fileURLToPath(new URL(path.replace(/\*/g, "$1"), root)),
        })),
    ],
  },
  server: { host: "127.0.0.1", port: 0, watch: null },
});
const writes = [];
const errors = [];
let send = false;
let browser;
try {
  await server.listen();
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await chromium.launch({
    executablePath: process.env.CP_EDITOR_CHROMIUM_PATH,
    args: [
      "--enable-unsafe-swiftshader",
      "--use-angle=swiftshader",
      ...(renderer === "webgpu"
        ? [
            "--enable-unsafe-webgpu",
            "--use-vulkan=swiftshader",
            "--enable-features=Vulkan",
          ]
        : []),
    ],
  });
  const page = await browser.newPage({
    viewport: { width: 1100, height: 680 },
    ...(platform === "mac" && {
      userAgent:
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/158.0.0.0 Safari/537.36",
    }),
  });
  page.setDefaultTimeout(15000);
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route(`${origin}/api/v1/**`, async (route) => {
    const request = route.request();
    const { pathname, search } = new URL(request.url());
    if (request.method() !== "GET") {
      writes.push({
        method: request.method(),
        pathname,
        body: request.postDataJSON(),
      });
      if (!(
        send &&
        request.method() === "POST" &&
        pathname === `/api/v1/projects/${project}/comment-pins/thread`
      ))
        return route.abort("failed");
      send = false;
    }
    const response = await route.fetch({
      url: `${backend}${pathname}${search}`,
      headers: {
        ...request.headers(),
        Authorization: `Bearer ${process.env.CP_CAMERA_COMMENT_TOKEN}`,
      },
    });
    if (response.headers()["content-type"]?.startsWith("application/json"))
      return route.fulfill({
        response,
        body: (await response.text()).replaceAll(`${backend}/`, "/"),
      });
    return route.fulfill({ response });
  });
  await page.goto(
    `${origin}/scripts/scene-review-fixture/http.html?${new URLSearchParams({ project, model: id, placement: "1", trajectory: "1", ...(wheel && { wheel: "1", renderer }) })}`,
    { waitUntil: "domcontentloaded", timeout: 45000 },
  );
  await page.waitForFunction(
    (renderer) => window.readReviewFrame?.()?.backend === renderer,
    renderer,
    { timeout: 45000 },
  );
  await page
    .getByRole("button", { name: "View from trajectory camera" })
    .click();
  await page.waitForFunction(
    () => window.readReviewFrame().cameraMode === "trajectory",
  );
  if (wheel) {
    await verifyOverlayWheel(page, wheel, renderer);
    assert.deepEqual(writes, []);
    assert.deepEqual(errors, []);
  } else {
    await verifyDesktopPlacement(page);
  }
} finally {
  await browser?.close();
  await server.close();
}

async function verifyDesktopPlacement(page) {
  const frame = () => page.evaluate(() => window.readReviewFrame());
  const draft = () => page.evaluate(() => window.readPlacementDraft());
  const close = page.getByRole("button", {
    name: "Close comment",
    exact: true,
  });
  const modifier = platform === "mac" ? "Meta" : "Control";
  const target = async () => {
    const sample = await page.waitForFunction(
      ({ id }) => {
        const hit = window.placementSample?.([0, 1, 1]);
        return hit?.onCanvas && hit.ids[0] === id ? hit : null;
      },
      { id },
    );
    return sample.jsonValue();
  };
  const position = await target();
  await page.mouse.move(position.x, position.y);
  await page.mouse.wheel(0, 100);
  await page.waitForFunction(
    () => window.readReviewFrame().playback.elapsed > 0,
  );
  await page.evaluate(() => window.editor.waitForFrame());
  assert.equal((await frame()).playback.playing, false);
  // Existing plain drag looks around; arming a comment must not reset its heading.
  const authored = await frame();
  await page.mouse.move(position.x, position.y);
  await page.mouse.down();
  await page.mouse.move(position.x + 35, position.y + 10, { steps: 5 });
  await page.mouse.up();
  await page.waitForFunction(
    (camera) =>
      JSON.stringify(window.readReviewFrame().camera) !==
      JSON.stringify(camera),
    authored.camera,
  );
  const looked = await frame();
  assert.equal(looked.playback.elapsed, authored.playback.elapsed);
  const ordinary = await target();
  await page.mouse.click(ordinary.x, ordinary.y);
  assert.equal(await draft(), null);
  const empty = await page.waitForFunction(() => {
    return (
      [
        [-2, 1, 0],
        [2, 1, 0],
        [-1.5, 1, 0],
        [1.5, 1, 0],
        [0, 2.5, 0],
        [0, 2.8, 0],
      ]
        .map((point) => window.placementSample?.(point))
        .find((hit) => hit?.onCanvas && hit.ids.length === 0) ?? null
    );
  });
  const sky = await empty.jsonValue();
  await page.mouse.move(sky.x, sky.y);
  await page.keyboard.down(modifier);
  await page.mouse.click(sky.x, sky.y);
  await page.keyboard.up(modifier);
  assert.equal(await draft(), null);
  await page.evaluate(() => window.setFixtureTool("anchor-height"));
  await page.keyboard.down(modifier);
  await page.mouse.click(ordinary.x, ordinary.y);
  await page.keyboard.up(modifier);
  assert.equal(await draft(), null);
  await page.evaluate(() => window.setFixtureTool(null));
  await page.evaluate(() => window.editor.waitForFrame());
  const again = await target();
  await page.mouse.move(again.x, again.y);
  await page.mouse.down();
  await page.mouse.move(again.x + 25, again.y + 5, { steps: 5 });
  await page.mouse.up();
  await page.evaluate(() => window.editor.waitForFrame());
  async function place() {
    const point = await target();
    const before = await frame();
    await page.mouse.move(point.x, point.y);
    await page.keyboard.down(modifier);
    await page.waitForFunction(() => window.readPlacementTool() === "comment");
    await page.evaluate(() => window.editor.waitForFrame());
    await page.mouse.click(point.x, point.y);
    await page.keyboard.up(modifier);
    await close.waitFor();
    const selected = await draft();
    assert.equal(selected?.kind, "surface");
    assert.equal(selected.hit.sceneObjectId, id);
    assert.equal(writes.length, 0);
    const after = await frame();
    assert.equal(after.cameraMode, "trajectory");
    assert.equal(after.playback.elapsed, before.playback.elapsed);
    for (const [i, value] of before.camera.entries())
      assert.ok(
        Math.abs(value - after.camera[i]) < 1e-6,
        JSON.stringify({
          before: before.camera,
          after: after.camera,
          selected,
        }),
      );
    await page.mouse.wheel(0, 130);
    await page.evaluate(() => window.editor.waitForFrame());
    assert.equal((await frame()).playback.elapsed, before.playback.elapsed);
  }
  await place();
  await close.click();
  assert.equal(await draft(), null);
  await place();
  const field = page.locator("textarea:visible");
  const sendButton = page.getByRole("button", { name: "Send comment" });
  if (platform === "linux") {
    const oldDraft = await draft();
    const oldRevision = (await frame()).revision;
    assert.ok(Number.isInteger(oldRevision));
    assert.equal(oldDraft.placementRevision, oldRevision);
    await field.fill("Unsent draft from the lost renderer");
    await page.evaluate(async () => {
      const canvas = document.querySelector("canvas");
      const gl = canvas.getContext("webgl2");
      const extension = gl.getExtension("WEBGL_lose_context");
      if (!extension) throw new Error("Missing WEBGL_lose_context");
      const lost = new Promise((resolve) =>
        canvas.addEventListener("webglcontextlost", resolve, { once: true }),
      );
      window.restoreCommentContext = () => {
        const restored = new Promise((resolve) =>
          canvas.addEventListener("webglcontextrestored", resolve, {
            once: true,
          }),
        );
        extension.restoreContext();
        return restored;
      };
      extension.loseContext();
      await lost;
      if (!gl.isContextLost()) throw new Error("Expected WebGL context loss");
    });
    await page.evaluate(() => window.restoreCommentContext());
    await page.evaluate(() => window.editor.waitForFrame());
    assert.deepEqual(await draft(), oldDraft);
    assert.equal((await frame()).revision, oldRevision);
    assert.equal((await frame()).cameraMode, "trajectory");
    await sendButton.click();
    await page.getByText(/the scene changed. place a new comment/i).waitFor();
    assert.equal(
      await field.inputValue(),
      "Unsent draft from the lost renderer",
    );
    assert.equal(
      writes.length,
      0,
      "the restored renderer cannot submit the old contact",
    );
    await close.click();
    await place();
  }
  const composerPose = await frame();
  await field.pressSequentially("wasd");
  await page.evaluate(() => window.editor.waitForFrame());
  assert.deepEqual((await frame()).camera, composerPose.camera);
  await field.fill("Paused Camera View comment");
  send = true;
  await sendButton.click();
  await page
    .getByRole("button", { name: "Open comment: Paused Camera View comment" })
    .waitFor();
  assert.equal((await frame()).cameraMode, "trajectory");
  assert.equal(writes.length, 1);

  // Exercise real editor keyboard ownership and the delayed Play handoff.
  if (await close.isVisible()) await close.click();
  const flightPoint = await page.evaluate(() => {
    const canvas = document.querySelector("[data-scene-input-surface] canvas");
    const bounds = canvas.getBoundingClientRect();
    for (const fx of [0.3, 0.5, 0.7]) {
      for (const fy of [0.5, 0.35, 0.65]) {
        const x = bounds.left + bounds.width * fx;
        const y = bounds.top + bounds.height * fy;
        if (document.elementFromPoint(x, y) === canvas) return { x, y };
      }
    }
    return null;
  });
  assert.ok(flightPoint, "no unoccluded scene canvas for keyboard focus");
  await page.mouse.click(flightPoint.x, flightPoint.y);
  await page.evaluate(() => window.editor.waitForFrame());
  const beforeFlight = await frame();
  await page.keyboard.down("w");
  const moved = await page.waitForFunction(
    (before) =>
      Math.hypot(
        ...window
          .readReviewFrame()
          .camera.slice(0, 3)
          .map((v, i) => v - before[i]),
      ) > 0.05,
    beforeFlight.camera,
  );
  await moved.dispose();
  await page.keyboard.up("w");
  await page.evaluate(() => window.editor.waitForFrame());
  const flown = await frame();
  assert.equal(flown.playback.elapsed, beforeFlight.playback.elapsed);
  assert.equal(flown.playback.playing, false);
  await page.evaluate(() => window.editor.waitForFrame());
  assert.deepEqual((await frame()).camera, flown.camera);
  await page.mouse.wheel(0, 100);
  await page.evaluate(() => window.editor.waitForFrame());
  assert.equal((await frame()).playback.elapsed, flown.playback.elapsed);

  const play = page.getByRole("button", { name: "Play", exact: true });
  // Record presentation samples on animation frames, including the exact
  // authored sample before the playback clock starts moving.
  await page.evaluate(() => {
    window.flightSamples = [];
    const sample = () => {
      const frame = window.readReviewFrame();
      window.flightSamples.push(frame);
      if (!frame.playback.playing && window.flightSamples.length < 500)
        requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });
  await play.click();
  await page.waitForFunction(
    (elapsed) => window.readReviewFrame().playback.elapsed > elapsed,
    flown.playback.elapsed,
  );
  const samples = await page.evaluate(() => window.flightSamples);
  assert.ok(
    samples.some(
      (f) =>
        f.playback.elapsed === flown.playback.elapsed &&
        Math.abs(f.camera[2] - f.poseZ) < 1e-6 &&
        Math.abs(f.camera[0]) < 1e-6 &&
        Math.abs(f.camera[1] - 1) < 1e-6 &&
        Math.abs(f.camera[3]) + Math.abs(f.camera[4]) + Math.abs(f.camera[5]) <
          1e-6,
    ),
    "no exact authored frame at the held playhead before playback",
  );
  assert.equal(writes.length, 1);
  assert.deepEqual(errors, []);
  console.log("Camera View desktop comment passed", platform);
}
