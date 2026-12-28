import assert from "node:assert/strict";

function midpoint({ bounds }, members) {
  return [0, 1, 2].map(
    (axis) =>
      (Math.min(...members.map((id) => bounds[id].min[axis])) +
        Math.max(...members.map((id) => bounds[id].max[axis]))) /
      2,
  );
}

async function inspection(
  { page, canvas, state, wait, focusPath, selectAt },
  oblique,
) {
  await wait(() => {
    const s = window.groupFixture.state();
    return s.bounds["part-a"] && s.bounds["part-c"] && s.orbitEnabled;
  });
  const origin = await canvas.boundingBox();
  const moveOnCanvas = ({ x, y }) =>
    page.mouse.move(origin.x + x, origin.y + y);
  if (oblique) {
    // Real orbit input prevents initial asset loading from reframing the camera.
    await moveOnCanvas({ x: 60, y: 60 });
    await page.mouse.down();
    await page.mouse.move(origin.x + 98, origin.y + 71, { steps: 3 });
    await page.mouse.up();
  }
  await page.evaluate((oblique) => window.groupFixture.frame(oblique), oblique);
  await selectAt("part-a", true);
  await focusPath(["outer"]);
  const handle = page.getByLabel("Drag to explode group", { exact: true });
  const collapse = page.getByLabel("Reset exploded view", { exact: true });
  const move = async (center, x = 0, y = 0) =>
    moveOnCanvas(
      await page.evaluate(
        ([center, x, y]) => window.groupFixture.planePoint(center, x, y),
        [center, x, y],
      ),
    );
  async function begin(center, x = 0, y = 0) {
    await move(center, x, y);
    await handle.waitFor({ state: "visible" });
    await page.mouse.down();
    await wait(() => document.querySelector('[data-dragging="true"]'));
  }
  async function releaseDrag() {
    await page.mouse.up();
    await wait(() => !document.querySelector('[data-dragging="true"]'));
    await page.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        ),
    );
  }
  async function reset(center) {
    await move(center);
    await collapse.click();
    await wait(
      () =>
        !document.querySelector('[aria-label="Reset exploded view"]') ||
        getComputedStyle(
          document.querySelector('[aria-label="Reset exploded view"]'),
        ).visibility === "hidden",
    );
  }
  return { assembled: await state(), move, begin, releaseDrag, reset, handle };
}

export async function verifyLateExplodedBounds(fixture, releasePart) {
  const { page, state, wait, focusPath, rootSelection, pickAt } = fixture;
  const { assembled, move, begin, releaseDrag, reset, handle } =
    await inspection(fixture, true);
  assert.equal(assembled.bounds["part-b"], undefined);
  const center = midpoint(assembled, ["part-a", "part-c"]);
  const matrix = (snapshot, id) => snapshot.ids[id].matrix;
  const parts = ["part-a", "part-c"];
  const pose = (snapshot) => parts.map((id) => matrix(snapshot, id));
  await begin(center);
  await move(center, 1.5);
  await wait(() => window.groupFixture.state().ids["part-a"].matrix[12] < -3);
  const held = await state();
  releasePart();
  await wait(() => window.groupFixture.state().bounds["part-b"]);
  const loaded = await state();
  const newCenter = midpoint(loaded, ["part-a", "part-b", "part-c"]);
  assert.notDeepEqual(
    newCenter,
    center,
    "late GLB must genuinely change the ready-geometry center",
  );
  assert.deepEqual(
    pose(loaded),
    pose(held),
    "late geometry must not shift already displayed members",
  );
  await releaseDrag();
  const released = await state();
  assert.deepEqual(
    pose(released),
    pose(held),
    "release without a move must retain the held presentation",
  );
  assert.deepEqual(released.camera, held.camera);
  assert.equal((await pickAt(released.ids["part-b"].point))?.id, "inner");
  await begin(center, 1.5);
  assert.deepEqual(
    pose(await state()),
    pose(held),
    "re-grab must retain the starting presentation",
  );
  await releaseDrag();
  await page.evaluate(() =>
    window.groupFixture.setActiveTool("object-transform"),
  );
  await handle.waitFor({ state: "detached" });
  const neutral = await state();
  assert.deepEqual(pose(neutral), pose(assembled));
  await focusPath(["outer"]);
  // The late GLB and already-loaded cube are one rigid subgroup. Validate the
  // late member's own resolved translation rather than just its owner's hit.
  for (const axis of [12, 13, 14]) {
    const lateShift =
      matrix(released, "part-b")[axis] - matrix(neutral, "part-b")[axis];
    const siblingShift =
      matrix(released, "part-c")[axis] - matrix(neutral, "part-c")[axis];
    assert.ok(Math.abs(lateShift - siblingShift) < 1e-10);
  }
  await page.evaluate(() => window.groupFixture.setActiveTool(null));
  await handle.waitFor({ state: "visible" });
  assert.deepEqual(
    pose(await state()),
    pose(held),
    "suspend/resume must retain the same frozen layout",
  );
  await reset(center);
  assert.deepEqual(pose(await state()), pose(assembled));
  await move(newCenter);
  await handle.waitFor({ state: "visible" });
  const knob = await handle.boundingBox();
  const viewport = await fixture.canvas.boundingBox();
  const projected = await page.evaluate(
    (center) => window.groupFixture.planePoint(center),
    newCenter,
  );
  assert.ok(
    Math.abs(knob.y + knob.height / 2 - viewport.y - projected.y) < 1,
    "neutral reset adopts the latest bounds",
  );
  await page.keyboard.press("Escape");
  await rootSelection(["outer"]);
  await page.keyboard.press("Escape");
  await rootSelection([]);
  return {
    beforeCenter: center,
    readyCenter: newCenter,
    held: pose(held),
    released: pose(released),
  };
}

export async function verifyExplodedOutsideLight(fixture) {
  const { page, canvas, state, wait, pickAt, renderer, rootSelection } =
    fixture;
  await page.evaluate(() => window.groupFixture.setPointIntensity(75));
  await wait(() => window.groupFixture.state().pointLight?.intensity === 75);
  const { assembled, move, begin, releaseDrag, reset, handle } =
    await inspection(fixture, false);
  assert.equal(assembled.backend, renderer);
  assert.equal(assembled.pointLight?.intensity, 75);
  assert.equal(assembled.pointLight?.castShadow, true);
  assert.equal(assembled.ids.near.fogged, true);
  const center = midpoint(assembled, ["part-a", "part-b", "part-c"]);
  const spot = assembled.ids.near.point;
  async function sampleOutside() {
    const png = await canvas.screenshot();
    return page.evaluate(
      async ({ image, spot }) => {
        const img = new Image();
        img.src = `data:image/png;base64,${image}`;
        await img.decode();
        const cv = document.createElement("canvas");
        cv.width = img.width;
        cv.height = img.height;
        const ctx = cv.getContext("2d");
        ctx.drawImage(img, 0, 0);
        return [
          ...ctx.getImageData(Math.round(spot.x), Math.round(spot.y), 1, 1)
            .data,
        ];
      },
      { image: png.toString("base64"), spot },
    );
  }
  const before = await sampleOutside();
  // Positive control: the outside sample is sensitive to this light's intensity.
  await page.evaluate(() => window.groupFixture.setPointIntensity(0));
  await wait(() => window.groupFixture.state().pointLight?.intensity === 0);
  const unlit = await sampleOutside();
  assert.ok(before[1] > unlit[1] + 15, JSON.stringify({ before, unlit }));
  await page.evaluate(() => window.groupFixture.setPointIntensity(75));
  await wait(() => window.groupFixture.state().pointLight?.intensity === 75);
  assert.deepEqual(await sampleOutside(), before);
  await begin(center);
  await move(center, 1.5);
  await releaseDrag();
  await wait(() => window.groupFixture.state().ids["part-a"].matrix[12] < -3);
  const spread = await state();
  const after = await sampleOutside();
  assert.deepEqual(
    after,
    before,
    "inspection changed the fogged outside pixel",
  );
  assert.deepEqual(
    spread.pointLight,
    assembled.pointLight,
    "authored point light and shadow camera must remain fixed",
  );
  assert.deepEqual(spread.ids.near, assembled.ids.near);
  assert.equal(await pickAt(spot), null);
  await reset(center);
  assert.deepEqual(await sampleOutside(), before);
  assert.equal(await handle.count(), 1);
  await page.keyboard.press("Escape");
  await rootSelection(["outer"]);
  await page.keyboard.press("Escape");
  await rootSelection([]);
  await page.evaluate(() => window.groupFixture.setPointIntensity(null));
  return { before, unlit, after, pointLight: spread.pointLight };
}
