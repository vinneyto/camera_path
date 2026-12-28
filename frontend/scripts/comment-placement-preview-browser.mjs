import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import tailwind from "@tailwindcss/postcss";
import { chromium } from "playwright";
import { createServer } from "vite";

assert.equal(process.env.CP_TEST_PLACEMENT_PREVIEW, "1");
const {
  backend,
  project,
  layout,
  capture,
  receipt,
  id,
  sort,
  text,
  source,
  targets,
  independent,
} = JSON.parse(process.env.CP_PLACEMENT_CONFIG);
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
const captures = [];
const screenshotMeasurements = [];
const checks = [];
let browser;
let explicitSubmit;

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
        ifMatch: request.headers()["if-match"],
        payload: request.postDataJSON(),
      });
      if (
        !explicitSubmit ||
        pathname !== commentPath ||
        request.method() !== "POST" ||
        writes.at(-1).payload.text !== explicitSubmit
      )
        return route.abort("failed");
      explicitSubmit = undefined;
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
  const query = new URLSearchParams({
    project,
    model: id,
    placement: "1",
    ...(capture && { screenshotPerf: "1" }),
  });
  async function ready() {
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
    await waitForPreview();
  }
  async function waitForPreview() {
    const witnesses = [...targets, independent];
    try {
      await page.waitForFunction(
        ({ witnesses, sort }) =>
          witnesses.every(({ point, id }) => {
            const observed = window.placementSample?.(point);
            return observed?.ids[0] === id && observed.sort === sort - 1;
          }),
        { witnesses, sort },
      );
    } catch (error) {
      const observed = await page.evaluate(
        (witnesses) =>
          witnesses.map(({ point, id }) => ({
            expected: id,
            ...window.placementSample?.(point),
          })),
        witnesses,
      );
      throw new Error(
        `Pending scene expected saved sort ${sort - 1}: ${JSON.stringify(observed)}`,
        { cause: error },
      );
    }
  }
  await page.goto(`${origin}/scripts/scene-review-fixture/http.html?${query}`, {
    waitUntil: "commit",
  });
  await page.bringToFront();
  await ready();
  const sample = async (target, requireCanvas = true) => {
    // Comment framing and discovery both settle asynchronously, especially
    // after recovering from context loss. Use one live ray sample for the
    // point and ownership, and never retry a gesture or a write.
    try {
      const handle = await page.waitForFunction(
        ({ target, requireCanvas }) => {
          const observed = window.placementSample?.(target.point);
          if (
            observed?.ids[0] === target.id &&
            (!requireCanvas || observed.onCanvas) &&
            (!target.behind || observed.ids.includes(target.behind))
          )
            return observed;
        },
        { target, requireCanvas },
      );
      const observed = await handle.jsonValue();
      await handle.dispose();
      return observed;
    } catch (error) {
      const observed = await page.evaluate(
        (point) => window.placementSample?.(point),
        target.point,
      );
      throw new Error(
        `Cannot sample ${target.text ?? target.id} on the expected viewport surface: ${JSON.stringify(observed)}`,
        { cause: error },
      );
    }
  };
  const positive = { point: [0, 1.8, 0.5], id, original: id, text };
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
  const marker = (text) =>
    page.getByRole("button", { name: `Open comment: ${text}`, exact: true });
  const transcript = (text) =>
    mobile
      ? page.getByRole("button", { name: `Edit comment: ${text}`, exact: true })
      : page.getByText(text, { exact: true });
  const select = (target) =>
    page
      .evaluate(() => window.readPlacementDraft())
      .then((draft) => {
        if (!target) assert.equal(draft, null);
        else {
          assert.equal(draft?.kind, "surface");
          assert.equal(
            draft.hit.sceneObjectId ?? draft.modelId ?? null,
            target.proposal ? null : id,
          );
          assert.equal(draft.hit.preview?.surface.proposalId, target.proposal);
          if (target.proposal) {
            assert.equal(draft.hit.preview.placementId, target.id);
            assert.equal(draft.hit.preview.surface.revision, 1);
          }
          for (const [axis, value] of target.point.entries())
            assert.ok(
              Math.abs(value - draft.hit.position[axis]) < 0.06,
              `wrong world point for ${target.text}: ${JSON.stringify(draft.hit.position)}`,
            );
          return draft.hit.position;
        }
      });
  async function press(point, target) {
    const sent = writes.length;
    let hit;
    if (mobile) {
      await touch("touchStart", [{ x: point.x, y: point.y }]);
      await close.waitFor(); // Composer must open during the hold.
      hit = await select(target);
      await touch("touchEnd", []);
    } else {
      await page.mouse.click(point.x, point.y);
      hit = await select(target);
    }
    assert.equal(
      writes.length,
      sent,
      "a gesture dispatched a write without submit",
    );
    await field.waitFor();
    return hit;
  }
  async function paint() {
    await frame();
    await sample(targets[0], false);
  }
  async function screenshot(state) {
    if (capture) {
      const filename = `${layout}-${state}.png`;
      // Do not move the camera during the initial placement gesture. Time
      // the warmed scene itself on the Before/After review frames below.
      const render = state.includes("thread")
        ? await page.evaluate(() => {
            try {
              return window.measureScreenshotFrames();
            } catch (error) {
              return { error: String(error) };
            }
          })
        : undefined;
      if (render) await frame();
      const start = performance.now();
      await page.screenshot({
        path: join(capture, filename),
        animations: "disabled",
      });
      captures.push(filename);
      screenshotMeasurements.push({
        filename,
        render,
        screenshotMs: performance.now() - start,
      });
    }
  }

  await sample(targets[0], !capture);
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
  if (mobile) {
    const { x, y } = await sample(positive);
    await touch("touchStart", [{ x, y }]);
    await touch("touchCancel", []);
    await page.waitForTimeout(600);
    await select(false);
    await paint();
  }
  await press(await sample(positive), positive);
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
  async function send(target, hit, attachment = false) {
    assert.equal(await field.inputValue(), target.text);
    const previousCount = writes.length;
    explicitSubmit = target.text;
    const [response] = await Promise.all([
      page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === commentPath &&
          response.request().method() === "POST",
      ),
      interact(page.getByRole("button", { name: "Send comment", exact: true })),
    ]).catch(async (error) => {
      throw new Error(
        `No response for ${target.text}; ${writes.length - previousCount} write attempts; ${await page.getByRole("alert").allTextContents()}`,
        { cause: error },
      );
    });
    assert.equal(response.status(), 201);
    assert.equal(writes.length, previousCount + 1);
    const sent = writes.at(-1);
    const { payload } = sent;
    assert.match(sent.ifMatch, /^"\d+"$/);
    assert.deepEqual(payload.position, hit);
    if (attachment) {
      assert.match(payload.annotation.png_base64, /^iVBOR/);
      assert.deepEqual(payload.annotation.strokes, []);
      assert.ok(payload.annotation.css_width > 0);
      assert.ok(payload.annotation.css_height > 0);
    } else assert.equal("annotation" in payload, false);
    if (target.proposal) {
      assert.equal("scene_object_id" in payload, false);
      assert.deepEqual(payload.preview_hit, {
        proposal_id: target.proposal,
        revision: 1,
      });
    } else {
      assert.equal("preview_hit" in payload, false);
      assert.equal(payload.scene_object_id, target.original);
    }
    const { pin } = await response.json();
    sent.status = response.status();
    sent.pinId = pin.id;
    assert.deepEqual(pin.position, hit);
    assert.equal(pin.scene_object_id, target.original);
    assert.equal(pin.preview_proposal_id, target.proposal);
    if (mobile) {
      await close.waitFor({ state: "hidden" });
      await marker(target.text).waitFor();
    } else await transcript(target.text).waitFor();
  }
  async function closeThread() {
    if (await close.isVisible()) await interact(close);
    await close.waitFor({ state: "hidden" });
    await frame();
  }
  async function arm(target) {
    if (mobile) return;
    const hover = await sample(target);
    await page.mouse.move(hover.x, hover.y);
    await page.keyboard.down("Control");
    await frame();
    assert.equal(
      await page.evaluate(() => window.readPlacementTool()),
      "comment",
    );
  }
  const comparison = page.getByRole("group", { name: "Scene comparison" });
  const before = comparison.getByRole("button", {
    name: "Before",
    exact: true,
  });
  const after = comparison.getByRole("button", { name: "After", exact: true });
  const apply = page.getByRole("button", {
    name: "Apply changes",
    exact: true,
  });
  const sendButton = page.getByRole("button", {
    name: "Send comment",
    exact: true,
  });
  const screenshotButton = page.getByRole("button", {
    name: "Screenshot",
    exact: true,
  });
  const closeAnnotation = page.getByRole("button", {
    name: "Close annotation",
    exact: true,
  });
  const staleNotice = page.getByText(
    "This After preview has changed. Place a new comment on the current geometry.",
    { exact: true },
  );
  async function checkForeignBefore() {
    const edge = targets[2];
    await page.waitForFunction(
      ({ center, edge }) => {
        const sample = window.placementSample;
        return (
          sample?.(center).ids[0] === edge.id &&
          !sample(edge.point).ids.includes(edge.id)
        );
      },
      { center: [2.4, -0.1, 2], edge },
    );
    await sample(targets[0], false);
    await sample(independent, false);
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
    const hit = await press(await sample(positive), positive);
    if (!mobile) await page.keyboard.up("Control");
    assert.equal(await field.inputValue(), "");
    await field.fill(positive.text);
    await send(positive, hit);
    await closeThread();

    for (const duringCapture of mobile ? [] : [false, true]) {
      // Real context loss must retire an open draft even after a fresh frame
      // of the same proposal, without discarding the retained draft text.
      await arm(targets[0]);
      await press(await sample(targets[0]), targets[0]);
      await page.keyboard.up("Control");
      const staleText = "Unsent draft from the lost viewport";
      await field.fill(staleText);
      await sendButton.evaluate(async (button, duringCapture) => {
        const canvas = document.querySelector("canvas");
        const context = canvas.getContext("webgl2");
        const lose = context.getExtension("WEBGL_lose_context");
        if (!lose)
          throw new Error("Context-loss fixture requires WEBGL_lose_context");
        let lossDelivered = false;
        const lost = new Promise((resolve) =>
          canvas.addEventListener(
            "webglcontextlost",
            () => {
              lossDelivered = true;
              resolve();
            },
            { once: true },
          ),
        );
        window.restorePlacementContext = () => {
          const restored = new Promise((resolve) =>
            canvas.addEventListener("webglcontextrestored", resolve, {
              once: true,
            }),
          );
          lose.restoreContext();
          return restored;
        };
        if (duringCapture) {
          const screenshot = button.form.querySelector(
            '[aria-label="Screenshot"]',
          );
          if (!screenshot || screenshot.disabled)
            throw new Error("Expected available screenshot capture");
          // Both native calls are in the same event turn: the request is
          // pending, its canonical framebuffer cannot have been copied yet.
          screenshot.click();
        }
        lose.loseContext();
        if (!context.isContextLost() || lossDelivered)
          throw new Error(
            "Expected native loss before its event was delivered",
          );
        button.form.requestSubmit(button);
        await lost;
      }, duringCapture);
      if (duringCapture) {
        const cancel = page.getByRole("button", {
          name: "Cancel annotation capture",
          exact: true,
        });
        await cancel.waitFor();
        await interact(cancel);
      } else await staleNotice.waitFor();
      assert.equal(await field.inputValue(), staleText);
      assert.equal(writes.length, 1);
      await page.evaluate(() => window.restorePlacementContext());
      await ready();
      const restoredText = `${staleText} (restored)`;
      await field.fill(restoredText);
      await interact(sendButton);
      await staleNotice.waitFor();
      assert.equal(await field.inputValue(), restoredText);
      assert.equal(writes.length, 1);
      await closeThread();
      checks.push(
        duringCapture
          ? "context-lost-during-screenshot"
          : "context-restored-without-rebinding",
      );
    }

    // The usual touch sheet owns its current selection until closed. Desktop
    // can start the next point with the original (different) thread open.
    if (!mobile) {
      await interact(marker(source.text));
      await transcript(source.text).waitFor();
      await interact(before);
      assert.equal(await before.getAttribute("aria-pressed"), "true");
      await apply.waitFor();
      await checkForeignBefore();
      assert.equal(await apply.isEnabled(), true);
    }
    for (const target of targets) {
      const foreignBefore = !mobile && target === targets[0];
      const attachment = !mobile && target === targets[1];
      if (!foreignBefore) await waitForPreview();
      await arm(target);
      const position = await press(await sample(target), target);
      if (!mobile) await page.keyboard.up("Control");
      await field.fill(target.text);
      if (foreignBefore) {
        await frame();
        assert.equal(await comparison.count(), 0);
        await checkForeignBefore();
      }
      if (foreignBefore || attachment) {
        const previousCount = writes.length;
        await interact(screenshotButton);
        await closeAnnotation.waitFor({ state: "visible" });
        if (foreignBefore) {
          await interact(closeAnnotation);
          await closeAnnotation.waitFor({ state: "hidden" });
          await checkForeignBefore();
        } else await waitForPreview();
        assert.equal(writes.length, previousCount);
      }
      await send(target, position, attachment);
      if (foreignBefore) checks.push("foreign-before-screenshot-cancel");
      if (attachment) checks.push("screenshot-attached");
      await closeThread();
    }
  }
  const primaryPeers = targets.filter(
    (target) => target.proposal === targets[2].proposal,
  );
  const otherPeers = targets.filter(
    (target) => target.proposal !== targets[2].proposal,
  );
  for (const peer of [source, ...primaryPeers]) {
    await interact(marker(peer.text));
    await transcript(peer.text).waitFor();
    await apply.waitFor();
    await interact(before);
    assert.equal(await before.getAttribute("aria-pressed"), "true");
    for (const preview of primaryPeers)
      await marker(preview.text).waitFor({ state: "detached" });
    for (const preview of otherPeers) await marker(preview.text).waitFor();
    await marker(source.text).waitFor();
    await transcript(peer.text).waitFor();
    await page.waitForFunction(
      ({ center, edge }) => {
        const sample = window.placementSample;
        return (
          sample?.(center).ids[0] === edge.id &&
          !sample(edge.point).ids.includes(edge.id)
        );
      },
      { center: [2.4, -0.1, 2], edge: primaryPeers[0] },
    );
    if (peer === source) await screenshot("before-original-thread");
    await interact(after);
    assert.equal(await after.getAttribute("aria-pressed"), "true");
    await waitForPreview();
    for (const preview of primaryPeers) await marker(preview.text).waitFor();
    await transcript(peer.text).waitFor();
    if (peer === source) await screenshot("after-original-thread");
    await closeThread();
  }
  await page.reload({ waitUntil: "commit" });
  await ready();
  for (const target of targets) await marker(target.text).waitFor();
  await interact(marker(targets[2].text));
  await transcript(targets[2].text).waitFor();
  await apply.waitFor();
  await screenshot("after-reload-preview-thread");
  // A successful submission can start background reads. Stop forwarding new
  // reads and drain in-flight handlers before disposing the request context.
  draining = true;
  while (pendingRoutes.size) await Promise.all(pendingRoutes);
  assert.equal(writes.length, capture ? 0 : targets.length + 1);
  assert.deepEqual(errors, []);
  const result = {
    layout,
    browser: browser.version(),
    renderer: "software WebGL",
    viewport,
    deviceScaleFactor,
    frames: frames.length,
    captures,
    ...(capture && { screenshotMeasurements }),
    checks,
    writes: writes.map(
      ({
        method,
        pathname,
        ifMatch,
        status,
        pinId,
        payload: { text, position, preview_hit, scene_object_id, annotation },
      }) => ({
        method,
        pathname,
        ifMatch,
        status,
        pinId,
        text,
        position,
        preview_hit,
        scene_object_id,
        ...(annotation && {
          annotation: {
            css_width: annotation.css_width,
            css_height: annotation.css_height,
            strokes: annotation.strokes.length,
          },
        }),
      }),
    ),
  };
  await writeFile(receipt, JSON.stringify(result, null, 2));
  if (capture)
    await writeFile(
      join(capture, `${layout}-receipt.json`),
      JSON.stringify(result, null, 2),
    );
  console.log(JSON.stringify(result));
} finally {
  await browser?.close();
  await server.close();
}
