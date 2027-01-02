import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import tailwind from "@tailwindcss/postcss";
import { chromium } from "playwright";
import { createServer } from "vite";

assert.equal(process.env.CP_TEST_CAMERA_WHEEL_SETTINGS, "1");
const { backend, project, id, platform } = JSON.parse(
  process.env.CP_CAMERA_WHEEL_CONFIG,
);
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

  const url = `${origin}/scripts/scene-review-fixture/http.html?${new URLSearchParams({ project, model: id, placement: "1", trajectory: "1", wheelSettings: "1" })}`;
  const wheel = page.getByRole("checkbox", {
    name: "Invert mouse wheel scrolling in Camera View",
  });
  const touch = page.getByRole("checkbox", {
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
    await wheel.waitFor();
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
    await page.mouse.move(110, 125);
    await page.mouse.wheel(0, delta);
    await page.waitForFunction(
      (time) =>
        Math.abs(window.readReviewFrame().playback.elapsed - time) < 1e-6,
      expected,
    );
    const rendered = await present();
    assert.ok(
      Math.abs(rendered.sceneView.view_matrix[14] - cameraZ) < 1e-4,
      `incorrect camera at ${expected}s`,
    );
  }
  await enter();
  assert.equal(await wheel.isChecked(), false);
  assert.equal(await touch.isChecked(), false);
  await seek(144, 2, -5);
  await seek(-72, 1, -5.5);
  await save(touch, true);
  assert.equal(await wheel.isChecked(), false);
  await seek(72, 2, -5);
  await save(wheel, true);
  assert.equal(await touch.isChecked(), true);
  await seek(72, 1, -5.5);
  await seek(-72, 2, -5);
  await seek(10000, 0, -6);
  await seek(-10000, 4, -4);
  await enter();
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
  assert.deepEqual(writes, [
    { invert_touch_camera_scroll: true },
    { invert_wheel_camera_scroll: true },
  ]);
  assert.deepEqual(errors, []);
  console.log("Camera View wheel inversion and settings reload passed");
} finally {
  await browser?.close();
  await server.close();
}
