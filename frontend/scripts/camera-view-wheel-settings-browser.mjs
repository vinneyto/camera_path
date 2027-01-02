import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import tailwind from "@tailwindcss/postcss";
import { chromium } from "playwright";
import { createServer } from "vite";
import { verifyOverlayWheel } from "./scene-review-fixture/verify-overlay-wheel.mjs";

assert.equal(process.env.CP_TEST_CAMERA_WHEEL_SETTINGS, "1");
const {
  backend,
  project,
  id,
  route: routeKind,
  wheel: overlayIds,
} = JSON.parse(process.env.CP_CAMERA_WHEEL_CONFIG);
assert.equal(new URL(backend).hostname, "127.0.0.1");
assert.ok(process.env.CP_CAMERA_WHEEL_TOKEN);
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
let browser;
try {
  await server.listen();
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await chromium.launch({
    executablePath: process.env.CP_EDITOR_CHROMIUM_PATH,
    args: ["--enable-unsafe-swiftshader", "--use-angle=swiftshader"],
  });
  async function newPage() {
    // browser.newPage creates a fresh, isolated BrowserContext with no
    // existing cookies or localStorage. Both contexts use the real API session.
    const page = await browser.newPage({
      viewport: { width: 1100, height: 680 },
    });
    page.setDefaultTimeout(15000);
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route(`${origin}/api/v1/**`, async (route) => {
      const request = route.request();
      const { pathname, search } = new URL(request.url());
      if (request.method() !== "GET") {
        assert.equal(request.method(), "PATCH");
        assert.equal(pathname, "/api/v1/profile/editor-settings");
        writes.push(request.postDataJSON());
      }
      const response = await route.fetch({
        url: `${backend}${pathname}${search}`,
        headers: {
          ...request.headers(),
          Authorization: `Bearer ${process.env.CP_CAMERA_WHEEL_TOKEN}`,
        },
      });
      if (response.headers()["content-type"]?.startsWith("application/json"))
        return route.fulfill({
          response,
          body: (await response.text()).replaceAll(`${backend}/`, "/"),
        });
      return route.fulfill({ response });
    });
    return page;
  }
  let page = await newPage();

  const url = `${origin}/scripts/scene-review-fixture/http.html?${new URLSearchParams({ project, model: id, placement: "1", trajectory: "1", wheelSettings: "1", ...(overlayIds && { wheel: "1" }) })}`;
  const wheel = () =>
    page.getByRole("checkbox", {
      name: "Invert mouse wheel scrolling in Camera View",
    });
  const touch = () =>
    page.getByRole("checkbox", {
      name: "Invert touch scrolling in Camera View",
    });
  const frame = () => page.evaluate(() => window.readReviewFrame());
  const present = () => page.evaluate(() => window.editor.waitForFrame());
  async function enter() {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 });
    await page.waitForFunction(
      () => window.readReviewFrame?.()?.backend === "webgl",
      null,
      { timeout: 45000 },
    );
    await wheel().waitFor();
    await page
      .getByRole("button", { name: "View from trajectory camera" })
      .click();
    await page.waitForFunction(
      () => window.readReviewFrame().cameraMode === "trajectory",
    );
    await present();
  }
  async function save(checkbox, value) {
    const response = page.waitForResponse(
      (r) =>
        r.url().endsWith("/api/v1/profile/editor-settings") &&
        r.request().method() === "PATCH",
    );
    await checkbox.setChecked(value);
    assert.equal((await response).status(), 200);
  }
  async function seek(delta, expected, cameraZ) {
    assert.ok(
      await page.evaluate(
        () =>
          document.elementFromPoint(110, 125) ===
          document.querySelector("[data-scene-input-surface] canvas"),
      ),
      "wheel must hit the real bare canvas",
    );
    await page.mouse.move(110, 125);
    await page.mouse.wheel(0, delta);
    await page.waitForFunction(
      (time) =>
        Math.abs(window.readReviewFrame().playback.elapsed - time) < 1e-6,
      expected,
    );
    const rendered = await present();
    assert.equal(rendered.renderer, "webgl");
    const playback = (await frame()).playback;
    if (routeKind === "legacy") {
      assert.ok(Math.abs(playback.touchRoute.progress - expected / 4) < 1e-6);
      assert.ok(Math.abs(playback.pathPosition - expected / 4) < 1e-6);
    } else {
      assert.equal(playback.touchRoute, undefined);
    }
    assert.ok(
      Math.abs(rendered.sceneView.view_matrix[14] - cameraZ) < 1e-4,
      `incorrect camera at ${expected}s`,
    );
  }
  await enter();
  assert.equal(await wheel().isChecked(), false);
  assert.equal(await touch().isChecked(), false);
  await seek(144, 2, -5);
  await seek(-72, 1, -5.5);
  await save(touch(), true);
  assert.equal(await wheel().isChecked(), false);
  await seek(72, 2, -5);
  await save(wheel(), true);
  assert.equal(await touch().isChecked(), true);
  await seek(72, 1, -5.5);
  await seek(-72, 2, -5);
  await seek(10000, 0, -6);
  await seek(-10000, 4, -4);

  // A reload of the same context can mask a failed account write. Verify the
  // authoritative settings from a different context and then the rendered pose.
  const previousContext = page.context();
  await previousContext.close();
  page = await newPage();
  assert.notEqual(page.context(), previousContext);
  await page.addInitScript(() => {
    window.wheelSettingsInitialStorage = Object.keys(localStorage).filter(
      (key) => key.startsWith("camera-path-invert-"),
    );
  });
  const freshRead = page.waitForResponse(
    (r) =>
      r.url().endsWith("/api/v1/profile/editor-settings") &&
      r.request().method() === "GET" &&
      r.status() === 200,
  );
  await enter();
  const persisted = await (await freshRead).json();
  assert.equal(persisted.invert_wheel_camera_scroll, true);
  assert.equal(persisted.invert_touch_camera_scroll, true);
  assert.deepEqual(
    await page.evaluate(() => window.wheelSettingsInitialStorage),
    [],
  );
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll("input[type=checkbox]")].filter(
        (el) =>
          el.checked &&
          el.parentElement?.textContent?.includes("scrolling in Camera View"),
      ).length === 2,
  );
  await seek(-72, 1, -5.5);
  await seek(72, 0, -6);
  if (overlayIds) {
    // Dismiss only the test fixture's settings overlay, which is not part of the
    // product viewport and could overlap the real comment history. Keep the
    // authenticated preference provider mounted with the newly read setting.
    await page.locator("[data-wheel-settings-fixture]").evaluate((element) => {
      element.hidden = true;
    });
    await verifyOverlayWheel(page, overlayIds, "webgl", { inverted: true });
  }
  assert.deepEqual(writes, [
    { invert_touch_camera_scroll: true },
    { invert_wheel_camera_scroll: true },
  ]);
  assert.deepEqual(errors, []);
  console.log(
    "Camera View wheel inversion and fresh account settings passed",
    routeKind,
  );
} finally {
  await browser?.close();
  await server.close();
}
