import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import tailwind from "@tailwindcss/postcss";
import { chromium } from "playwright";
import { createServer } from "vite";

assert.equal(process.env.CP_TEST_PLACEMENT_PREVIEW, "1");
const { backend, project, layout, capture, id, sort, text, targets } =
  JSON.parse(process.env.CP_PLACEMENT_CONFIG);
assert.equal(new URL(backend).hostname, "127.0.0.1");
assert.ok(process.env.CP_PLACEMENT_TOKEN);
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
const mobile = layout === "mobile";
const viewport = mobile
  ? { width: 393, height: 852 }
  : { width: 1100, height: 680 };
const deviceScaleFactor = mobile ? 2 : 1;
const commentPath = `/api/v1/projects/${project}/comment-pins/thread`;
const writes = [];
const errors = [];
let browser;
let explicitSubmit = false;

try {
  await server.listen();
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await chromium.launch({
    executablePath: process.env.CP_EDITOR_CHROMIUM_PATH,
    args: ["--enable-unsafe-swiftshader", "--use-angle=swiftshader"],
  });
  const page = await browser.newPage({
    viewport,
    hasTouch: mobile,
    isMobile: mobile,
    deviceScaleFactor,
  });
  page.setDefaultTimeout(12000);
  page.on("pageerror", (error) => errors.push(error.message));
  const pendingRoutes = new Set();
  let draining = false;
  async function handleApiRoute(route) {
    const request = route.request();
    const { pathname, search } = new URL(request.url());
    if (request.method() !== "GET") {
      writes.push({
        method: request.method(),
        pathname,
        payload: request.postDataJSON(),
      });
      if (
        !explicitSubmit ||
        pathname !== commentPath ||
        request.method() !== "POST" ||
        writes.length !== 1
      )
        return route.abort("failed");
    }
    const response = await route.fetch({
      url: `${backend}${pathname}${search}`,
      headers: {
        ...request.headers(),
        Authorization: `Bearer ${process.env.CP_PLACEMENT_TOKEN}`,
      },
      maxRetries: 0,
    });
    if (response.headers()["content-type"]?.startsWith("application/json"))
      return route.fulfill({
        response,
        body: (await response.text()).replaceAll(`${backend}/`, "/"),
      });
    return route.fulfill({ response });
  }
  await page.route(`${origin}/api/v1/**`, (route) => {
    if (draining && route.request().method() === "GET") return;
    const pending = handleApiRoute(route);
    pendingRoutes.add(pending);
    return pending.finally(() => pendingRoutes.delete(pending));
  });
  const query = new URLSearchParams({ project, model: id, placement: "1" });
  await page.goto(`${origin}/scripts/scene-review-fixture/http.html?${query}`, {
    waitUntil: "commit",
  });
  await page.bringToFront();
  await page.waitForFunction(
    () => window.readReviewFrame?.()?.backend === "webgl",
    null,
    { timeout: 45000 },
  );
  await page.evaluate(async (mobile) => {
    await window.editor.ready();
    const current = window.editor.getCamera();
    window.editor.setCamera({
      ...current,
      position: mobile ? [0, 4.7, 22] : [0, 3.2, 14.8],
      target: [0, 0, 0],
    });
    await window.editor.waitForFrame();
  }, mobile);
  // Wait for discovery, the replacement GLB, and the changed ordering on the
  // exposed saved target before beginning input or collecting frame evidence.
  await page.waitForFunction(
    ({ targets, sort }) =>
      targets.every(({ point, id }) => {
        const observed = window.placementSample?.(point);
        return observed?.ids[0] === id && observed.sort === sort - 1;
      }),
    { targets, sort },
  );
  const sample = async (target, requireCanvas = true) => {
    const observed = await page.evaluate(
      (point) => window.placementSample(point),
      target.point,
    );
    if (requireCanvas)
      assert.ok(
        observed.onCanvas,
        `projected target is covered by DOM or outside the viewport: ${JSON.stringify(observed)}`,
      );
    assert.equal(
      observed.ids[0],
      target.id,
      `unexpected nearest mesh: ${JSON.stringify(observed)}`,
    );
    if (target.behind)
      assert.ok(
        observed.ids.includes(target.behind),
        "saved occluded control was not on the same ray",
      );
    return observed;
  };
  const positive = { point: [0, 1.8, 0], id };
  const close = page.getByRole("button", {
    name: mobile ? "Close" : "Close comment",
    exact: true,
  });
  const field = page.locator("textarea:visible");
  const cdp = await page.context().newCDPSession(page);
  const touch = (type, touchPoints) =>
    cdp.send("Input.dispatchTouchEvent", { type, touchPoints });
  const frame = () => page.evaluate(() => window.editor.waitForFrame());
  const interact = (locator) => (mobile ? locator.tap() : locator.click());
  const select = (kind) =>
    page
      .evaluate(() => window.readPlacementDraft())
      .then((draft) => {
        if (!kind) assert.equal(draft, null);
        else assert.equal(draft?.hit?.sceneObjectId ?? draft?.modelId, id);
      });
  async function press(point, opens, image) {
    if (mobile) {
      await touch("touchStart", [{ x: point.x, y: point.y }]);
      if (opens)
        await close.waitFor(); // Composer must open during the hold.
      else await page.waitForTimeout(800);
      await select(opens);
      if (image) await screenshot(image);
      await touch("touchEnd", []);
    } else {
      await page.mouse.click(point.x, point.y);
      await select(opens);
    }
    assert.deepEqual(writes, [], "a gesture dispatched a write without submit");
    if (opens) await field.waitFor();
    else assert.equal(await close.count(), 0);
  }
  async function paint() {
    await frame();
    await sample(targets[0], false);
  }
  async function screenshot(state) {
    if (capture)
      await page.screenshot({
        path: join(capture, `${layout}-${state}.png`),
        animations: "disabled",
      });
  }

  await sample(targets[0]);
  // Unrelated tools retain their original canonical-only policy.
  await page.evaluate(() => window.setFixtureTool("anchor-height"));
  await frame();
  assert.deepEqual(
    (
      await page.evaluate(
        (point) => window.placementSample(point),
        targets[0].point,
      )
    ).ids,
    [targets[0].behind],
  );
  await page.evaluate(() => window.setFixtureTool(null));
  await paint();
  await page.evaluate(() => window.startPlacementTrace());
  if (!mobile) {
    const cursor = await sample(positive);
    await page.mouse.move(cursor.x, cursor.y);
    await page.keyboard.down("Control");
    await paint();
    await screenshot("armed");
    await page.keyboard.press("Escape");
    await paint();
    await page.keyboard.up("Control");
    await page.keyboard.down("Control");
    await paint();
  }
  for (const [index, target] of targets.entries())
    await press(
      await sample(target),
      false,
      index === 0 ? "blocked-hold" : undefined,
    );
  if (mobile) {
    const { x, y } = await sample(positive);
    await touch("touchStart", [{ x, y }]);
    await touch("touchCancel", []);
    await page.waitForTimeout(600);
    await select(false);
    await paint();
  }
  await press(await sample(positive), true);
  if (!mobile) await page.keyboard.up("Control");
  await paint();
  await screenshot("composer");
  await field.fill("Unsent draft");
  await interact(close);
  await close.waitFor({ state: "hidden" });
  await select(false);
  await paint();
  const frames = await page.evaluate(() => window.stopPlacementTrace());
  assert.ok(frames.length > 4);
  assert.ok(
    frames.every(({ preview }) => preview),
    "canonical frame painted during placement or cancellation",
  );
  if (!mobile) {
    assert.ok(frames.some(({ tool }) => tool === "comment"));
    assert.equal(frames.at(-1).tool, null);
  }
  if (!capture) {
    if (!mobile) {
      const cursor = await sample(positive);
      await page.mouse.move(cursor.x, cursor.y);
      await page.keyboard.down("Control");
      await paint();
      // The intentional pixel copy still gets canonical geometry, even with
      // comment placement armed. This is separate from the no-flash trace.
      const copied = await page.evaluate(async (point) => {
        const prototype = CanvasRenderingContext2D.prototype;
        const draw = prototype.drawImage;
        let hits;
        prototype.drawImage = function (source, ...args) {
          if (source === document.querySelector("canvas"))
            hits = window.placementSample(point).ids;
          return draw.apply(this, [source, ...args]);
        };
        try {
          const { png } = await window.editor.capture();
          return { png: png.startsWith("data:image/png;base64,"), hits };
        } finally {
          prototype.drawImage = draw;
        }
      }, targets[0].point);
      assert.deepEqual(copied, { png: true, hits: [targets[0].behind] });
      await paint();
    }
    await press(await sample(positive), true);
    if (!mobile) await page.keyboard.up("Control");
    assert.equal(await field.inputValue(), "");
    await field.fill(text);
    explicitSubmit = true;
    const [response] = await Promise.all([
      page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === commentPath &&
          response.request().method() === "POST",
      ),
      interact(page.getByRole("button", { name: "Send comment", exact: true })),
    ]);
    assert.equal(response.status(), 201);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].payload.scene_object_id, id);
    assert.equal((await response.json()).pin.scene_object_id, id);
  } else {
    assert.deepEqual(writes, []);
  }
  // A successful submission can start background reads. Stop forwarding new
  // reads and drain in-flight handlers before disposing the request context.
  draining = true;
  while (pendingRoutes.size) await Promise.all(pendingRoutes);
  assert.equal(writes.length, capture ? 0 : 1);
  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify({
      layout,
      browser: browser.version(),
      renderer: "software WebGL",
      viewport,
      deviceScaleFactor,
      frames: frames.length,
      writes: writes.length,
    }),
  );
} finally {
  await browser?.close();
  await server.close();
}
