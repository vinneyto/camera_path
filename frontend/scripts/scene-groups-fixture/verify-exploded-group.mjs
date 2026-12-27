import assert from "node:assert/strict";

const partIds = ["part-a", "part-b", "part-c"];

export async function verifyExplodedGroup({
  page,
  canvas,
  renderer,
  contents,
  state,
  wait,
  focusPath,
  selectAt,
  pickAt,
  rootSelection,
}) {
  const handle = page.getByLabel("Drag to explode group", { exact: true });
  const collapse = page.getByLabel("Reset exploded view", { exact: true });
  const origin = await canvas.boundingBox();
  const project = (center, x = 0, y = 0) =>
    page.evaluate(
      ({ center, x, y }) => window.groupFixture.planePoint(center, x, y),
      { center, x, y },
    );
  const move = ({ x, y }, dx = 0, dy = 0) =>
    page.mouse.move(x + origin.x + dx, y + origin.y + dy);
  function centerOf({ bounds }, members) {
    // Independently derive the assembled world midpoint from the fixture's
    // published geometry bounds, not from the inspection/handle implementation.
    return [0, 1, 2].map(
      (axis) =>
        (Math.min(...members.map((id) => bounds[id].min[axis])) +
          Math.max(...members.map((id) => bounds[id].max[axis]))) /
        2,
    );
  }
  const assertRestored = async (assembled) => {
    await wait(
      (expected) => {
        const { ids } = window.groupFixture.state();
        return Object.entries(expected).every(([id, matrix]) =>
          ids[id].matrix.every(
            (value, i) => Math.abs(value - matrix[i]) < 1e-10,
          ),
        );
      },
      Object.fromEntries(partIds.map((id) => [id, assembled.ids[id].matrix])),
    );
  };
  async function checkSpread(assembled, members, anchors, center, metres) {
    const expected = Object.fromEntries(
      members.map((id) => {
        const from = assembled.ids[id].matrix.slice(12, 15);
        return [
          id,
          from.map(
            (value, axis) =>
              value + (anchors[id][axis] - center[axis]) * metres,
          ),
        ];
      }),
    );
    await wait((expected) => {
      const { ids } = window.groupFixture.state();
      return Object.entries(expected).every(([id, point]) =>
        point.every(
          (value, i) => Math.abs(ids[id].matrix[12 + i] - value) < 0.012,
        ),
      );
    }, expected);
    const shown = await state();
    for (const id of partIds) {
      assert.deepEqual(
        shown.ids[id].matrix.slice(0, 12),
        assembled.ids[id].matrix.slice(0, 12),
        id,
      );
      assert.equal(shown.ids[id].matrix[15], assembled.ids[id].matrix[15], id);
      assert.equal(shown.ids[id].uuid, assembled.ids[id].uuid, id);
      if (!members.includes(id))
        assert.deepEqual(shown.ids[id].matrix, assembled.ids[id].matrix, id);
    }
    return shown;
  }
  async function capture(label, point) {
    const png = await page.locator("#groups").screenshot({
      ...(contents
        ? { path: `${contents}/${renderer}-inspection-${label}.png` }
        : {}),
    });
    if (!point) return;
    return page.evaluate(
      async ({ image, point }) => {
        const img = new Image();
        img.src = `data:image/png;base64,${image}`;
        await img.decode();
        const cv = document.createElement("canvas");
        cv.width = img.width;
        cv.height = img.height;
        const ctx = cv.getContext("2d");
        ctx.drawImage(img, 0, 0);
        return [
          ...ctx.getImageData(Math.round(point.x), Math.round(point.y), 1, 1)
            .data,
        ];
      },
      { image: png.toString("base64"), point },
    );
  }

  await wait(() => window.groupFixture.state().bounds["part-c"]);
  await wait(() => window.groupFixture.state().orbitEnabled);
  await page.evaluate(() => window.groupFixture.frame(true));
  await selectAt("part-a", true);
  await focusPath(["outer"]);
  const focused = await state();
  const center = centerOf(focused, partIds);
  const pivot = await project(center);
  await move({ x: 65, y: 65 });
  assert.equal(await handle.isVisible(), false);
  await move(pivot);
  await handle.waitFor({ state: "visible", timeout: 5000 });
  const box = await handle.boundingBox();
  assert.ok(Math.abs(box.x + box.width / 2 - origin.x - pivot.x) < 1);
  assert.ok(Math.abs(box.y + box.height / 2 - origin.y - pivot.y) < 1);
  const redBefore = await capture("assembled", focused.ids["part-a"].point);
  await selectAt("part-a");
  await wait(() => window.groupFixture.state().widgets.includes("part-a"));
  const assembled = await state();

  const baseline = await page.evaluate(() => {
    const edits = [];
    for (const method of ["clear", "removeItem", "setItem"]) {
      const original = Storage.prototype[method];
      Storage.prototype[method] = function (...args) {
        if (this === localStorage) edits.push(method);
        return original.apply(this, args);
      };
    }
    window.explodedStorageEdits = edits;
    return {
      inputs: { ...window.groupFixtureInputs },
      canonical: JSON.stringify(window.groupFixture.rows),
      storage: { ...localStorage },
    };
  });
  const anchors = {
    "part-a": centerOf(assembled, ["part-a"]),
    "part-b": centerOf(assembled, ["part-b", "part-c"]),
    "part-c": centerOf(assembled, ["part-b", "part-c"]),
  };
  const dx = 8,
    dy = -6;
  await move(pivot, dx, dy);
  await page.mouse.down();
  await wait(() => document.querySelector('[data-dragging="true"]'));
  await assertRestored(assembled);
  await wait(() => window.groupFixture.state().widgets.length === 0);
  let expanded;
  for (const [x, y] of [
    [-0.9, 1.2],
    [0, -1.5],
    [1.5, 0],
  ]) {
    await move(await project(center, x, y), dx, dy);
    expanded = await checkSpread(assembled, partIds, anchors, center, 1.5);
    assert.deepEqual(expanded.ids.near.matrix, assembled.ids.near.matrix);
    assert.equal(expanded.ids.near.fogged, true);
    assert.equal(expanded.ids["part-a"].fogged, false);
  }
  const expandedB = expanded.ids["part-b"].matrix.slice(12, 15);
  const expandedC = expanded.ids["part-c"].matrix.slice(12, 15);
  for (let i = 0; i < 3; i++)
    assert.ok(
      Math.abs(
        expandedB[i] -
          expandedC[i] -
          assembled.ids["part-b"].matrix[12 + i] +
          assembled.ids["part-c"].matrix[12 + i],
      ) < 1e-10,
    );

  // Capture owns a move outside the canvas. Retrace the unchanged grab hotspot
  // all the way to zero before spreading once more and releasing.
  await page.mouse.move(950, 590);
  await move(pivot, dx, dy);
  await assertRestored(assembled);
  await move(await project(center, 1.5, 0), dx, dy);
  await page.mouse.wheel(0, 120);
  await page.mouse.up();
  expanded = await checkSpread(assembled, partIds, anchors, center, 1.5);
  await wait(() => !document.querySelector('[data-dragging="true"]'));
  assert.ok(
    expanded.camera.every(
      (value, i) => Math.abs(value - assembled.camera[i]) < 1e-10,
    ),
  );
  assert.equal(expanded.orbitEnabled, true);
  assert.deepEqual(
    expanded.interaction.selectedTarget,
    assembled.interaction.selectedTarget,
  );
  assert.deepEqual(
    await page.evaluate(() => window.groupFixtureInputs),
    baseline.inputs,
  );
  assert.deepEqual(expanded.bounds, assembled.bounds);
  assert.equal((await pickAt(expanded.ids["part-a"].point)).id, "part-a");
  assert.equal((await pickAt(expanded.ids["part-b"].point)).id, "inner");
  assert.notEqual((await pickAt(assembled.ids["part-a"].point))?.id, "part-a");
  assert.equal(await pickAt(expanded.ids.near.point), null);
  const redAfter = await capture("exploded", expanded.ids["part-a"].point);
  assert.ok(
    redAfter[0] > redAfter[1] * 1.5,
    JSON.stringify({ redBefore, redAfter }),
  );
  assert.deepEqual(redAfter, redBefore);

  // An off-center re-grab retains the previous radius; Escape and pointer
  // cancellation roll back to that exact released presentation, not zero.
  for (const via of ["escape", "pointercancel"]) {
    await move(await project(center, 1.5, 0), -6, 5);
    await page.mouse.down();
    await wait(() => document.querySelector('[data-dragging="true"]'));
    assert.deepEqual(
      (await state()).ids["part-a"].matrix,
      expanded.ids["part-a"].matrix,
    );
    await move(await project(center, 0, 0.7), -6, 5);
    await checkSpread(assembled, partIds, anchors, center, 0.7);
    if (via === "escape") await page.keyboard.press("Escape");
    else
      await handle.dispatchEvent("pointercancel", {
        pointerId: 1,
        pointerType: "mouse",
        isPrimary: true,
        bubbles: true,
      });
    await wait(() => !document.querySelector('[data-dragging="true"]'));
    await page.mouse.up();
    await focusPath(["outer"]);
    assert.deepEqual(
      (await state()).ids["part-a"].matrix,
      expanded.ids["part-a"].matrix,
    );
  }
  assert.deepEqual(
    await page.evaluate(() => window.groupFixtureInputs),
    baseline.inputs,
  );
  assert.deepEqual(
    (await state()).interaction.selectedTarget,
    assembled.interaction.selectedTarget,
  );

  // Explicit authoring stays canonical without retiring focus or committing
  // the temporarily displayed pose. Back in inspection, the spread is intact.
  await page.evaluate(() => window.groupFixture.setActiveTool("anchor-height"));
  await handle.waitFor({ state: "detached" });
  await assertRestored(assembled);
  await focusPath(["outer"]);
  await page.evaluate(() => window.groupFixture.setActiveTool(null));
  await checkSpread(assembled, partIds, anchors, center, 1.5);

  // A displayed nested hit enters its existing logical scope. The parent's
  // spread is discarded rather than carried into the child's local inspection.
  await selectAt("part-b", true);
  await focusPath(["outer", "inner"]);
  await assertRestored(assembled);
  const nested = await state();
  const nestedMembers = ["part-b", "part-c"];
  const innerCenter = centerOf(nested, nestedMembers);
  const innerPivot = await project(innerCenter);
  await move(innerPivot);
  await handle.waitFor({ state: "visible" });
  await page.mouse.down();
  await move(await project(innerCenter, 0.6, -0.8));
  await page.mouse.up();
  const inner = await checkSpread(
    nested,
    nestedMembers,
    Object.fromEntries(nestedMembers.map((id) => [id, centerOf(nested, [id])])),
    innerCenter,
    1,
  );
  assert.equal((await pickAt(inner.ids["part-b"].point)).id, "part-b");
  assert.equal((await pickAt(inner.ids["part-c"].point)).id, "part-c");
  await page.keyboard.press("Escape");
  await focusPath(["outer"]);
  await assertRestored(assembled);

  // Normal camera interaction still works, independent of the inspection's
  // own pointer stream. Restore the fixture pose for the last focus checks.
  const beforeOrbit = await state();
  await move({ x: 60, y: 60 });
  await page.mouse.down();
  await page.mouse.move(origin.x + 97, origin.y + 75, { steps: 4 });
  await page.mouse.up();
  await wait(
    (expected) =>
      window.groupFixture
        .state()
        .camera.some((value, i) => Math.abs(value - expected[i]) > 1e-4),
    beforeOrbit.camera,
  );
  await page.evaluate(() => window.groupFixture.frame(true));
  async function spreadOnce() {
    const p = await project(center);
    await move(p);
    await handle.waitFor({ state: "visible" });
    await page.mouse.down();
    await move(await project(center, 1.5, 0));
    await page.mouse.up();
    await checkSpread(assembled, partIds, anchors, center, 1.5);
  }
  await spreadOnce();
  await move(await project(center));
  await collapse.click();
  await assertRestored(assembled);
  await spreadOnce();
  await page.keyboard.press("Escape");
  await rootSelection(["outer"]);
  await assertRestored(assembled);
  await selectAt("part-a", true);
  await focusPath(["outer"]);
  await assertRestored(assembled);
  await spreadOnce();
  assert.deepEqual(
    await page.evaluate(() => ({
      edits: window.explodedStorageEdits,
      canonical: JSON.stringify(window.groupFixture.rows),
      storage: { ...localStorage },
    })),
    { edits: [], canonical: baseline.canonical, storage: baseline.storage },
  );

  await page.reload({ waitUntil: "domcontentloaded", timeout: 120000 });
  await wait(() => window.groupFixture?.state().bounds["part-c"]);
  await rootSelection([]);
  await assertRestored(assembled);
  assert.equal(await handle.count(), 0);
  await page.evaluate(() => window.groupFixture.frame());
  return {
    center,
    directionsMetres: [1.5, 1.5, 1.5],
    redBefore,
    redAfter,
    storageWrites: 0,
  };
}
