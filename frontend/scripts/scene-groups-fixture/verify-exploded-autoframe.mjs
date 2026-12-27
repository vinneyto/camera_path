import assert from "node:assert/strict";

// Initial framing uses the real host camera. Do not call the fixture's manual
// frame helper or orbit before settling the before/after load measurements.
export async function verifyExplodedAutoframe({
  page,
  canvas,
  state,
  wait,
  focusPath,
  button,
  tree,
  renderer,
  load,
}) {
  const frames = () =>
    page.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        ),
    );
  const distance = (before, after) =>
    Math.hypot(...after.map((value, i) => value - before[i]));
  const position = (s) => s.camera.slice(12, 15);
  const part = (s) => s.ids["part-a"].matrix.slice(12, 15);
  async function ready() {
    await wait(() => {
      const s = window.groupFixture?.state();
      return s?.bounds["part-a"] && s.bounds["part-c"] && s.orbitEnabled;
    });
    await frames();
    const s = await state();
    assert.equal(s.backend, renderer);
    assert.equal(s.bounds["part-b"], undefined);
    assert.equal(s.manualCamera, false);
    return s;
  }
  async function waitForWidePart(before) {
    await wait(() => window.groupFixture.state().bounds["part-b"]);
    await frames();
    const s = await state();
    assert.ok(
      s.bounds["part-b"].max[0] > before.bounds.far.max[0] + 3,
      "held GLB must genuinely extend framing bounds",
    );
    return s;
  }
  function sameCamera(before, after) {
    assert.ok(
      distance(before.camera, after.camera) < 1e-8,
      "the viewport camera moved during inspection",
    );
    assert.ok(
      distance(before.cameraProjection, after.cameraProjection) < 1e-8,
      "the projection changed during inspection",
    );
    assert.deepEqual(after.cameraTarget, before.cameraTarget);
  }

  const releasePassive = await load("passive");
  const passiveStart = await ready();
  releasePassive();
  const passiveEnd = await waitForWidePart(passiveStart);
  const passiveCameraDelta = distance(
    position(passiveStart),
    position(passiveEnd),
  );
  assert.ok(
    passiveCameraDelta > 0.5,
    "without interaction the last GLB must reframe the camera",
  );
  assert.equal(passiveEnd.manualCamera, false);

  const releaseInteractive = await load("interactive");
  await ready();
  await tree.locator("summary").click();
  await button("Outer group").click();
  await button("Enter group").click();
  await focusPath(["outer"]);
  const assembled = await state();
  sameCamera(passiveStart, assembled);
  const center = [0, 1, 2].map(
    (axis) =>
      (Math.min(
        assembled.bounds["part-a"].min[axis],
        assembled.bounds["part-c"].min[axis],
      ) +
        Math.max(
          assembled.bounds["part-a"].max[axis],
          assembled.bounds["part-c"].max[axis],
        )) /
      2,
  );
  const viewport = await canvas.boundingBox();
  const project = (x) =>
    page.evaluate(
      ([center, x]) => window.groupFixture.planePoint(center, x, 0),
      [center, x],
    );
  const pivot = await project(0);
  await page.mouse.move(viewport.x + pivot.x, viewport.y + pivot.y);
  const handle = page.getByLabel("Drag to explode group", { exact: true });
  await handle.waitFor({ state: "visible" });
  // A refused capture must not seize camera ownership or start a drag.
  await handle.evaluate((knob) => {
    knob.setPointerCapture = () => {
      throw new DOMException("fixture refused capture", "NotFoundError");
    };
  });
  await page.mouse.down();
  await page.mouse.up();
  await handle.evaluate((knob) => {
    delete knob.setPointerCapture;
  });
  assert.equal((await state()).manualCamera, false);
  assert.equal(await page.locator('[data-dragging="true"]').count(), 0);

  const initialStorage = await page.evaluate(() => ({ ...localStorage }));
  await page.mouse.down();
  await wait(() => document.querySelector('[data-dragging="true"]'));
  const start = await state();
  sameCamera(assembled, start);
  const dest = await project(1.5);
  let x = viewport.x + dest.x;
  const y = viewport.y + dest.y;
  await page.mouse.move(x, y);
  await frames();
  const held = await state();
  await page.mouse.move(++x, y);
  await frames();
  const before = await state();
  const inputs = await page.evaluate(() => ({ ...window.groupFixtureInputs }));
  assert.deepEqual(inputs, { orbit: 0, down: 0, up: 0, clicks: 0 });
  const beforeSlope = distance(part(held), part(before));
  assert.ok(
    beforeSlope > 0.001 && beforeSlope < 0.1,
    "positive control: a one-CSS-pixel move already adjusts the spread",
  );
  releaseInteractive();
  const loaded = await waitForWidePart(before);
  assert.deepEqual(part(loaded), part(before));
  await page.mouse.move(++x, y);
  await frames();
  const moved = await state();
  const afterSlope = distance(part(loaded), part(moved));
  const heldCameraDelta = distance(position(before), position(loaded));
  console.log(
    JSON.stringify({
      passiveCameraDelta,
      heldCameraDelta,
      beforeSlope,
      afterSlope,
    }),
  );
  sameCamera(before, loaded);
  sameCamera(loaded, moved);
  assert.ok(
    Math.abs(afterSlope - beforeSlope) < beforeSlope * 0.01,
    "the one-pixel drag slope must survive late auto-frame input",
  );
  assert.equal(
    moved.manualCamera,
    true,
    "the captured gesture must claim the existing viewport camera owner",
  );
  await page.mouse.up();
  await frames();
  const released = await state();
  assert.equal(released.manualCamera, true);
  sameCamera(moved, released);
  assert.deepEqual(part(released), part(moved));

  await handle.hover();
  await page.mouse.down();
  await wait(() => document.querySelector('[data-dragging="true"]'));
  await page.mouse.move(x + 24, y);
  await frames();
  assert.ok(
    distance(part(await state()), part(released)) > 0.05,
    "re-grab must still move the group",
  );
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await frames();
  const canceled = await state();
  assert.deepEqual(part(canceled), part(released));
  assert.equal(canceled.manualCamera, true);
  sameCamera(released, canceled);
  await focusPath(["outer"]);
  assert.deepEqual(
    await page.evaluate(() => window.groupFixtureInputs),
    inputs,
  );

  // Manual controls remain available; the fence applies only to initial loads.
  const explicit = await page.evaluate(() => {
    window.editor.resetCamera();
    return window.editor.getCamera();
  });
  assert.ok(distance(position(canceled), explicit.position) > 0.5);
  await frames();
  assert.ok(distance(position(await state()), explicit.position) < 1e-8);
  await page.mouse.move(viewport.x + 60, viewport.y + 60);
  await page.mouse.down();
  await page.mouse.move(viewport.x + 98, viewport.y + 71, { steps: 3 });
  await page.mouse.up();
  await wait(
    (previous) =>
      window.groupFixture
        .state()
        .camera.slice(12, 15)
        .some((v, i) => Math.abs(v - previous[i]) > 0.01),
    explicit.position,
  );
  assert.deepEqual(
    await page.evaluate(() => ({ ...localStorage })),
    initialStorage,
  );

  await page.reload({ waitUntil: "domcontentloaded", timeout: 120000 });
  await wait(() => {
    const s = window.groupFixture?.state();
    return (
      s?.bounds["part-a"] &&
      s.bounds["part-b"] &&
      s.bounds["part-c"] &&
      s.rings === 0 &&
      s.orbitEnabled
    );
  });
  await frames();
  const fresh = await state();
  assert.equal(
    fresh.manualCamera,
    false,
    "a fresh viewport must not inherit camera ownership",
  );
  assert.ok(distance(position(passiveEnd), position(fresh)) < 1e-8);
  return {
    passiveCameraDelta,
    heldCameraDelta,
    beforeSlope,
    afterSlope,
    cameraReset: true,
    orbitAfterDrag: true,
    freshViewportAutoframe: true,
  };
}
