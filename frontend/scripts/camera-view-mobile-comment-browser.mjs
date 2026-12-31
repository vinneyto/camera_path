import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import tailwind from "@tailwindcss/postcss";
import { chromium } from "playwright";
import { createServer } from "vite";

assert.equal(process.env.CP_TEST_CAMERA_VIEW_COMMENT, "1");
const { backend, project, id, route } = JSON.parse(
  process.env.CP_CAMERA_COMMENT_CONFIG,
);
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
let browser;
try {
  await server.listen();
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await chromium.launch({
    executablePath: process.env.CP_EDITOR_CHROMIUM_PATH,
    args: ["--enable-unsafe-swiftshader", "--use-angle=swiftshader"],
  });
  const page = await browser.newPage({
    viewport: { width: 393, height: 852 },
    hasTouch: true,
    isMobile: true,
    deviceScaleFactor: 2,
  });
  page.setDefaultTimeout(15000);
  page.on("pageerror", (error) => errors.push(error.message));
  let send = false;
  await page.route(`${origin}/api/v1/**`, async (route) => {
    const request = route.request();
    const { pathname, search } = new URL(request.url());
    if (request.method() !== "GET") {
      writes.push({
        method: request.method(),
        pathname,
        body: request.postDataJSON(),
      });
      assert.ok(
        send &&
          request.method() === "POST" &&
          pathname === `/api/v1/projects/${project}/comment-pins/thread`,
        JSON.stringify(writes),
      );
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
    `${origin}/scripts/scene-review-fixture/http.html?${new URLSearchParams({ project, model: id, placement: "1", trajectory: "1" })}`,
    { waitUntil: "domcontentloaded", timeout: 45000 },
  );
  await page.waitForFunction(
    () => window.readReviewFrame?.()?.backend === "webgl",
    null,
    { timeout: 45000 },
  );
  await page.getByRole("button", { name: "View from trajectory camera" }).tap();
  await page.waitForFunction(
    () => window.readReviewFrame().cameraMode === "trajectory",
  );
  const cdp = await page.context().newCDPSession(page);
  const touch = (type, touchPoints) =>
    cdp.send("Input.dispatchTouchEvent", { type, touchPoints });
  const frame = () => page.evaluate(() => window.readReviewFrame());
  const close = page.getByRole("button", { name: "Close", exact: true });
  const target = async () => {
    const sample = await page.waitForFunction(
      ({ id, route }) => {
        const hit = window.placementSample?.(
          route === "grid"
            ? [0, 0, 2]
            : route === "splat"
              ? [0, 1.14, 1]
              : [0, 1, 1],
        );
        return hit?.onCanvas &&
          (route === "grid"
            ? hit.ids.length === 0
            : route === "splat"
              ? hit.ids.length === 0 || hit.ids[0] === id
              : hit.ids[0] === id)
          ? hit
          : null;
      },
      { id, route },
    );
    return sample.jsonValue();
  };
  await page.evaluate(() => window.editor.ready());
  const position = await target();
  await touch("touchStart", [{ x: position.x, y: position.y }]);
  for (const dy of [15, 30, 45, 60, 75, 90]) {
    await touch("touchMove", [{ x: position.x, y: position.y - dy }]);
    await page.waitForTimeout(30);
  }
  await touch("touchEnd", []);
  await page.waitForFunction(
    () => window.readReviewFrame().playback.elapsed > 0,
  );
  await page.waitForTimeout(650);
  assert.equal(await page.evaluate(() => window.readPlacementDraft()), null);
  assert.equal(writes.length, 0);
  async function hold() {
    const point = await target();
    const before = await frame();
    await touch("touchStart", [{ x: point.x, y: point.y }]);
    try {
      await close.waitFor({ timeout: 3000 });
    } catch (error) {
      console.log(
        "FAILED_HOLD",
        JSON.stringify({
          route,
          before,
          point,
          after: await frame(),
          draft: await page.evaluate(() => window.readPlacementDraft()),
          errors,
        }),
      );
      throw error;
    }
    const draft = await page.evaluate(() => window.readPlacementDraft());
    assert.equal(draft?.kind, "surface");
    assert.equal(draft.modelId, route === "grid" ? null : id);
    await touch("touchEnd", []);
    const after = await frame();
    assert.equal(after.cameraMode, "trajectory");
    assert.equal(after.playback.elapsed, before.playback.elapsed);
    assert.deepEqual(after.camera, before.camera);
    assert.equal(writes.length, 0);
  }
  await hold();
  await close.tap();
  await hold();
  await page.locator("textarea:visible").fill("Paused Camera View comment");
  send = true;
  await page.getByRole("button", { name: "Send comment" }).tap();
  await page
    .getByRole("button", { name: "Open comment: Paused Camera View comment" })
    .waitFor();
  await page
    .getByRole("button", { name: "Open comment: Paused Camera View comment" })
    .tap();
  await close.waitFor();
  assert.equal((await frame()).cameraMode, "trajectory");
  assert.equal(writes.length, 1);
  assert.deepEqual(errors, []);
  console.log("Camera View mobile comment passed", route);
} finally {
  await browser?.close();
  await server.close();
}
