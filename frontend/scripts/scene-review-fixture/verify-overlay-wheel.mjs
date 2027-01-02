import assert from "node:assert/strict";
import { join } from "node:path";

export async function verifyOverlayWheel(
  page,
  ids,
  renderer,
  { inverted = false } = {},
) {
  const direction = inverted ? -1 : 1;
  const canvas = "[data-scene-input-surface] canvas";
  const plain = `[data-scene-text-label="${ids.plain}"]`;
  const fitted = `[data-scene-text-label="${ids.fitted}"]`;
  const long = `[data-scene-text-label="${ids.long}"]`;
  const marker = `#desktop-comment-pin-${ids.pin}`;
  const shortMarker = `#desktop-comment-pin-${ids.shortPin}`;
  const badge = "[data-measurement-label]";
  const history = page.getByLabel("Comment history");
  const close = page.getByRole("button", {
    name: "Close comment",
    exact: true,
  });
  const frame = () => page.evaluate(() => window.readReviewFrame());
  const present = () => page.evaluate(() => window.editor.waitForFrame());
  const evidence = process.env.CP_CAMERA_WHEEL_EVIDENCE;

  // Use the physical center of the actual projected badge, not a synthetic
  // dispatch. Authored plain labels and measurements are pointer transparent.
  async function aim(locator, hit = "self") {
    await locator.waitFor({ state: "visible" });
    const point = await locator.evaluate(
      (element, { canvas, hit }) => {
        const rect = element.getBoundingClientRect();
        const x = rect.x + rect.width * 0.5;
        const y = rect.y + rect.height * 0.5;
        const target = document.elementFromPoint(x, y);
        const onCanvas = target === document.querySelector(canvas);
        const matches = hit === "canvas" ? onCanvas : element.contains(target);
        return { x, y, matches, tag: target?.tagName };
      },
      { canvas, hit },
    );
    assert.ok(
      point.matches,
      `wrong physical wheel target: ${JSON.stringify(point)}`,
    );
    await page.mouse.move(point.x, point.y);
  }

  async function seek(selector, delta, hit, name, xy) {
    if (xy) await page.mouse.move(...xy);
    else await aim(page.locator(selector), hit);
    const before = await frame();
    const expected = before.playback.elapsed + (direction * delta) / 72;
    await page.mouse.wheel(0, delta);
    try {
      await page.waitForFunction(
        (previous) => window.readReviewFrame().playback.elapsed !== previous,
        before.playback.elapsed,
        { timeout: 5000 },
      );
    } catch (error) {
      throw new Error(`${name}: trusted wheel did not move the playhead`, {
        cause: error,
      });
    }
    const rendered = await present();
    assert.equal(rendered.renderer, renderer);
    const after = await frame();
    assert.equal(after.playback.elapsed, expected, `${name}: exactly one seek`);
    assert.equal(after.playback.playing, false);
    // The fixture authors [0,1,6] -> [0,1,4] over 4s with identity
    // rotation. Read the actual post-render view matrix, not the pose sampler.
    assert.ok(
      Math.abs(rendered.sceneView.view_matrix[14] - (-6 + expected / 2)) < 1e-5,
      `${name}: incorrect presented camera at ${expected}s`,
    );
  }

  function assertHeld(after, before, name) {
    assert.equal(after.playback.elapsed, before.playback.elapsed, name);
    assert.deepEqual(after.camera, before.camera, name);
  }

  const bare = [110, 125];
  assert.ok(
    await page.evaluate(
      ({ canvas, bare }) =>
        document.elementFromPoint(...bare) === document.querySelector(canvas),
      { canvas, bare },
    ),
  );
  await present();
  // Start away from either clamp so every direction proves an actual seek.
  await seek(canvas, direction * 72, "canvas", "canvas setup", bare);
  assert.ok(
    await page
      .locator(fitted)
      .evaluate(
        (element) =>
          element.scrollHeight === element.clientHeight &&
          !!element.querySelector("strong"),
      ),
  );
  for (const [selector, hit, name, xy] of [
    [canvas, "canvas", "bare canvas", bare],
    [plain, "canvas", "authored plain label"],
    [fitted, "self", "capped label with no overflow"],
    [badge, "canvas", "measurement badge"],
    [marker, "self", "saved comment marker"],
  ]) {
    await seek(selector, 72, hit, name, xy);
    await seek(selector, -72, hit, name, xy);
  }
  // Re-enter after the final seek, which reprojects the marker under the mouse.
  await page.mouse.move(...bare);
  await aim(page.locator(marker));
  await page.locator(`${marker} [data-hovered]`).waitFor({ state: "attached" });
  if (evidence)
    await page.screenshot({
      path: join(evidence, `wheel-${renderer}-scene.png`),
    });

  async function nativeScroll(locator, delta, name) {
    await aim(locator);
    const before = await frame();
    const scrollBefore = await locator.evaluate((element) => {
      if (element.scrollHeight <= element.clientHeight)
        throw new Error("fixture is not scrollable");
      return element.scrollTop;
    });
    await page.mouse.wheel(0, delta);
    const scrollHandle = await locator.elementHandle();
    try {
      await page.waitForFunction(
        ({ element, initial, delta }) =>
          delta * (element.scrollTop - initial) > 0,
        { element: scrollHandle, initial: scrollBefore, delta },
      );
    } finally {
      await scrollHandle?.dispose();
    }
    await present();
    assertHeld(await frame(), before, name);
  }

  async function noTravel(delta, name) {
    const before = await frame();
    await page.mouse.wheel(0, delta);
    await present();
    assertHeld(await frame(), before, name);
  }

  const scrollLabel = page.locator(long);
  await nativeScroll(scrollLabel, 72, "scroll down in label");
  await nativeScroll(scrollLabel, -72, "scroll up in label");
  await scrollLabel.evaluate((element) => {
    element.scrollTop = 0;
  });
  await noTravel(-72, "label at its top boundary");

  // Still hoverable and clickable after seeks. Open a real read-backed thread.
  await page.locator(marker).click();
  await history.waitFor({ state: "visible" });
  await history.getByText("Fixture conversation", { exact: false }).waitFor();
  await aim(history);
  await noTravel(72, "thread at its bottom boundary");
  // Column-reverse history starts at scrollTop=0 and scrolls up into old text.
  await nativeScroll(history, -180, "scroll up in thread");
  if (evidence)
    await page.screenshot({
      path: join(evidence, `wheel-${renderer}-thread.png`),
    });
  await nativeScroll(history, 72, "scroll down in thread");
  await close.click();
  await page.locator(shortMarker).press("Enter");
  await history.getByText("Short fixture comment", { exact: true }).waitFor();
  assert.ok(
    await history.evaluate(
      (element) => element.scrollHeight === element.clientHeight,
    ),
  );
  await aim(history);
  await noTravel(72, "non-overflowing thread still owns wheel");
  await close.click();

  await page.getByRole("button", { name: "Return to orbit camera" }).click();
  await page.waitForFunction(
    () => window.readReviewFrame().cameraMode === "orbit",
  );
  await present();
  await aim(page.locator(fitted));
  await noTravel(72, "height-capped label still isolates wheel in Orbit");
  // OrbitControls listens on Fiber's event host, so both a marker and the
  // bare canvas already dolly in Orbit. Neither should seek the playhead.
  await aim(page.locator(marker));
  for (const [atCanvas, delta] of [
    [false, 72],
    [true, -72],
  ]) {
    if (atCanvas) await page.mouse.move(...bare);
    const orbit = await present();
    const before = await frame();
    await page.mouse.wheel(0, delta);
    await page.waitForFunction(
      (camera) =>
        JSON.stringify(window.readReviewFrame().camera) !==
        JSON.stringify(camera),
      before.camera,
    );
    const zoomed = await present();
    assert.notDeepEqual(
      zoomed.sceneView.view_matrix,
      orbit.sceneView.view_matrix,
    );
    assert.equal((await frame()).playback.elapsed, before.playback.elapsed);
  }
  console.log(`Camera View projected wheel passed (${renderer})`);
}
