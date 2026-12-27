import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import tailwind from "@tailwindcss/postcss";
import { chromium } from "playwright";
import { createServer } from "vite";

assert.equal(process.env.CP_TEST_COMPARISON_SCREENSHOT, "1");
const {
  backend,
  project,
  thread,
  name,
  model,
  added,
  glbPath,
  layout,
  lane,
  capture,
} = JSON.parse(process.env.CP_SCREENSHOT_CONFIG);
assert.equal(new URL(backend).hostname, "127.0.0.1");
assert.ok(process.env.CP_SCREENSHOT_TOKEN);
const root = new URL("../", import.meta.url);
const { paths } = JSON.parse(
  await readFile(new URL("tsconfig.json", root), "utf8"),
).compilerOptions;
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
      ...Object.entries(paths)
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
const pending = new Set();
const attachments = [];
const errors = [];
const traces = [];
const held = Promise.withResolvers();
const assetRead = Promise.withResolvers();
if (lane === "draw") held.resolve();
let browser;
let closing = false;
let allowPost = false;
let writes = 0;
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
    deviceScaleFactor: mobile ? 2 : 1,
  });
  page.setDefaultTimeout(10000);
  page.on("pageerror", (error) => errors.push(error.message));
  const cdp = mobile ? await page.context().newCDPSession(page) : null;
  const touch = (type, touchPoints) =>
    cdp.send("Input.dispatchTouchEvent", { type, touchPoints });
  async function forward(route) {
    const request = route.request();
    const { pathname, search } = new URL(request.url());
    const method = request.method();
    if (method !== "GET") {
      writes++;
      if (!allowPost || capture || method !== "POST" || pathname !== thread) {
        errors.push(`Unexpected write ${method} ${pathname}`);
        return route.abort();
      }
      allowPost = false;
    }
    const response = await route.fetch({
      url: `${backend}${pathname}${search}`,
      headers: {
        ...request.headers(),
        Authorization: `Bearer ${process.env.CP_SCREENSHOT_TOKEN}`,
      },
      maxRetries: 0,
    });
    if (method === "POST") assert.equal(response.status(), 201);
    if (lane !== "draw" && pathname === glbPath) {
      assert.equal(response.status(), 200);
      assetRead.resolve();
      await held.promise;
    }
    if (response.headers()["content-type"]?.startsWith("application/json"))
      return route.fulfill({
        response,
        body: (await response.text()).replaceAll(`${backend}/`, "/"),
      });
    return route.fulfill({ response });
  }
  await page.route(`${origin}/api/v1/**`, (route) => {
    if (closing) return route.abort();
    const job = forward(route).catch(async (error) => {
      if (!closing) errors.push(error.message);
      await route.abort().catch(() => {});
    });
    pending.add(job);
    return job.finally(() => pending.delete(job));
  });
  const button = (label) =>
    page.getByRole("button", { name: label, exact: true });
  const interact = async (locator) => {
    if (!mobile) return locator.click();
    await locator.tap({ trial: true });
    const { x, y, width, height } = await locator.boundingBox();
    await touch("touchStart", [{ x: x + width / 2, y: y + height / 2 }]);
    await touch("touchEnd", []);
  };
  const canvas = page.locator("canvas[aria-label='Annotation canvas']");
  const raster = page.locator(
    "[data-scene-annotation] div[aria-hidden=true] > canvas",
  );
  const field = page.locator("textarea:visible");
  const pressed = async (side) => {
    await page.waitForFunction(
      (label) =>
        Array.from(document.querySelectorAll("button")).some(
          (b) =>
            b.textContent.trim() === label &&
            b.getAttribute("aria-pressed") === "true",
        ),
      side,
    );
    assert.equal(await button(side).getAttribute("aria-pressed"), "true");
  };
  const expectX = (x) =>
    page.waitForFunction((value) => window.readReviewFrame?.()?.x === value, x);
  const frame = () => page.evaluate(() => window.editor.waitForFrame());
  const pixelsMatch = ([left, right], expected, label) => {
    const red = ([r, g, b, a]) => a > 240 && r > 110 && r > 2 * g && r > 2 * b;
    assert.deepEqual(
      [red(left), red(right)],
      expected === "Before" ? [true, false] : [false, true],
      `${label}: wanted ${expected}; sampled ${JSON.stringify([left, right])}`,
    );
  };
  const png = (label) =>
    capture &&
    page.screenshot({
      path: join(capture, `${layout}-${label}.png`),
      animations: "disabled",
    });
  const params = new URLSearchParams({
    project,
    model,
    mesh: added,
    screenshot: "1",
  });
  await page.goto(
    `${origin}/scripts/scene-review-fixture/http.html?${params}`,
    { waitUntil: "commit" },
  );
  await page.waitForFunction(
    () => window.readReviewFrame?.()?.backend === "webgl",
    null,
    { timeout: 45000 },
  );
  await page.evaluate(async () => {
    await window.editor.ready();
    window.editor.setCamera({
      ...window.editor.getCamera(),
      position: [0, 0, 9.5],
      target: [0, 0, 0],
    });
    await window.editor.waitForFrame();
  });
  await interact(button(`Open comment: ${name}`));
  await field.waitFor();
  await pressed("After");
  await expectX(1.25);
  if (lane === "draw")
    await page.waitForFunction(() => window.readReviewFrame().meshReady);
  else await assetRead.promise;

  const readFrozen = (witnesses) =>
    raster.evaluate((element, points) => {
      const ctx = element.getContext("2d");
      return points.map(([x, y]) =>
        Array.from(
          ctx.getImageData(
            Math.floor(x * element.width),
            Math.floor(y * element.height),
            1,
            1,
          ).data,
        ),
      );
    }, witnesses);
  const begin = async () => {
    await frame();
    const shot = await page.evaluate(() => ({
      points: window.screenshotWitnesses(),
      view: window.screenshotView(),
    }));
    assert.ok(
      shot.points.flat().every((v) => v > 0 && v < 1),
      `Witness outside viewport: ${JSON.stringify(shot.points)}`,
    );
    await page.evaluate(() => window.startScreenshotTrace());
    await interact(button("Screenshot"));
    return shot;
  };
  const finish = async (side, shot) => {
    await canvas.waitFor({ timeout: 5000 });
    const frames = await page.evaluate(() => window.finishScreenshotTrace());
    assert.ok(frames.length, "no native frames sampled on entry");
    for (const rendered of frames) {
      pixelsMatch(
        rendered.samples,
        side,
        `native frame on ${side} entry (${rendered.frameKind ?? "preview"})`,
      );
      assert.deepEqual(rendered.view.view_matrix, shot.view.view_matrix);
    }
    pixelsMatch(
      await readFrozen(shot.points),
      side,
      "frozen annotation raster",
    );
    traces.push({ side, frames: frames.length, pixels: frames.at(-1).samples });
  };
  const closeShot = async (side) => {
    const close = button("Close annotation");
    // Chromium can suppress the compatibility click immediately following a
    // CDP touch stroke. The draw lane uses the real button's keyboard action;
    // the held/retired lanes still exercise native touch cancellation.
    if (mobile && lane === "draw") await close.press("Enter");
    else await interact(close);
    try {
      await canvas.waitFor({ state: "detached" });
    } catch (error) {
      const state = await page.evaluate(() =>
        Array.from(
          document.querySelectorAll(
            "[role=alert],[role=status],[data-scene-annotation] button",
          ),
        )
          .filter((node) => node.getClientRects().length)
          .map((node) => [
            node.textContent,
            node.getAttribute("aria-label"),
            node.disabled,
          ]),
      );
      throw new Error(
        `Could not close the ${side} annotation: ${JSON.stringify(state)}`,
        { cause: error },
      );
    }
    await pressed(side);
    await expectX(side === "Before" ? -1.25 : 1.25);
  };
  async function drawStroke() {
    const rect = await canvas.boundingBox();
    const x = Math.round(rect.x + rect.width * 0.53);
    const y = Math.round(rect.y + rect.height * 0.26);
    const end = { x: x + 24, y: y + 15 };
    if (mobile) {
      for (const [type, touchPoints] of [
        ["touchStart", [{ x, y }]],
        ["touchMove", [end]],
        ["touchEnd", []],
      ])
        await touch(type, touchPoints);
    } else {
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(end.x, end.y, { steps: 4 });
      await page.mouse.up();
    }
    await page.waitForFunction(
      () => !document.querySelector('[aria-label="Undo"]').disabled,
    );
  }

  if (lane === "draw") {
    for (const side of ["After", "Before"]) {
      if (side === "Before") await interact(button(side));
      await pressed(side);
      await expectX(side === "Before" ? -1.25 : 1.25);
      await png(`${side.toLowerCase()}-live`);
      const text = `Synthetic ${side} screenshot`;
      await field.fill(text);
      await finish(side, await begin());
      await drawStroke();
      await closeShot(side);
      assert.equal(await field.inputValue(), text);
      assert.equal(writes, attachments.length);
      const shot = await begin();
      await finish(side, shot);
      assert.ok(
        await button("Undo").isDisabled(),
        "cancel leaked strokes into new capture",
      );
      await drawStroke();
      await png(`${side.toLowerCase()}-drawing`);
      if (capture) {
        await closeShot(side);
      } else {
        assert.equal(await field.inputValue(), text);
        const revisionBeforeSend = await page.evaluate(
          () => window.screenshotComparisonRevision().scene,
        );
        allowPost = true;
        const send = button("Send comment");
        let payload;
        try {
          const [submitted] = await Promise.all([
            page.waitForRequest(
              (req) =>
                req.method() === "POST" &&
                new URL(req.url()).pathname === thread,
            ),
            mobile ? send.press("Enter") : send.click(),
          ]);
          payload = submitted.postDataJSON();
        } catch (error) {
          const alerts = await page.getByRole("alert").allTextContents();
          throw new Error(
            `${layout} ${side} send did not reach the thread: ${JSON.stringify(alerts)}`,
            { cause: error },
          );
        }
        const { png_base64: png, ...metadata } = payload.annotation;
        assert.equal(payload.text, text);
        assert.equal(metadata.strokes.length, 1);
        for (const key of [
          "view_matrix",
          "projection_matrix",
          "ndc_depth",
          "css_width",
          "css_height",
        ])
          assert.deepEqual(
            metadata[key],
            shot.view[key],
            `attached ${key} differs from the painted camera`,
          );
        const samples = await page.evaluate(
          async ({ png, points }) => {
            const image = new Image();
            image.src = `data:image/png;base64,${png}`;
            await image.decode();
            const canvas = document.createElement("canvas");
            canvas.width = image.width;
            canvas.height = image.height;
            const ctx = canvas.getContext("2d");
            ctx.drawImage(image, 0, 0);
            return points.map(([x, y]) =>
              Array.from(
                ctx.getImageData(
                  Math.floor(x * image.width),
                  Math.floor(y * image.height),
                  1,
                  1,
                ).data,
              ),
            );
          },
          { png, points: shot.points },
        );
        pixelsMatch(samples, side, "serialized attachment pixels");
        attachments.push({
          text,
          metadata,
          sha256: createHash("sha256")
            .update(Buffer.from(png, "base64"))
            .digest("hex"),
        });
        await page.getByText(text, { exact: true }).waitFor();
        await canvas.waitFor({ state: "detached" });
        await page.waitForFunction((previous) => {
          const { scene, preview } = window.screenshotComparisonRevision();
          return scene > previous && preview === `"${scene}"`;
        }, revisionBeforeSend);
        await pressed(side);
        await expectX(side === "Before" ? -1.25 : 1.25);
      }
    }
    // The existing explicitly canonical caller remains on its protected path.
    await interact(button("After"));
    await pressed("After");
    await expectX(1.25);
    const canonical = await page.evaluate(() =>
      window.captureReviewPixels([-1.25, 0, 0.51]),
    );
    pixelsMatch(
      [canonical.sample, [0, 0, 0, 0]],
      "Before",
      "explicit canonical capture",
    );
    assert.equal(canonical.cameraZ, 9.5);
    await expectX(1.25);
    await pressed("After");
  } else {
    const shot = await begin();
    await page
      .getByText("Capturing scene…", { exact: true })
      .waitFor({ timeout: 4000 });
    assert.equal(
      await canvas.count(),
      0,
      "copied before a required GLB was attached",
    );
    assert.equal(
      await page.evaluate(() => window.readReviewFrame().meshReady),
      false,
    );
    if (lane === "held") {
      held.resolve();
      await finish("After", shot);
      assert.equal(
        await page.evaluate(() => window.readReviewFrame().meshReady),
        true,
      );
      await closeShot("After");
    } else {
      await interact(button("Before"));
      await pressed("Before");
      await button("Screenshot").waitFor();
      await expectX(-1.25);
      assert.equal(await canvas.count(), 0);
      const replacement = await begin();
      held.resolve();
      await finish("Before", replacement);
      await closeShot("Before");
      await frame();
      assert.equal(
        await canvas.count(),
        0,
        "late retired request reopened the annotation",
      );
    }
  }
  assert.equal(writes, attachments.length);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ layout, lane, traces, writes, attachments }));
} finally {
  closing = true;
  held.resolve();
  await Promise.allSettled([...pending]);
  await browser?.close();
  await server.close();
}
