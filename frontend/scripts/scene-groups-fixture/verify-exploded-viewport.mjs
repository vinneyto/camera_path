import assert from "node:assert/strict";

export async function verifyExplodedViewport({
  page,
  canvas,
  renderer,
  state,
  wait,
  focusPath,
  tree,
  button,
}) {
  const frames = () =>
    page.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        ),
    );
  const distance = (a, b) => Math.hypot(...a.map((v, i) => v - b[i]));
  const part = (s) => s.ids["part-a"].matrix.slice(12, 15);
  const inputs = () => page.evaluate(() => ({ ...window.groupFixtureInputs }));
  const storage = () => page.evaluate(() => ({ ...localStorage }));
  const active = page.locator('[data-dragging="true"]');
  const handle = page.getByLabel("Drag to explode group", { exact: true });

  await wait(() => {
    const s = window.groupFixture.state();
    return s.bounds["part-b"] && s.bounds["part-c"] && s.orbitEnabled;
  });
  await tree.locator("summary").click();
  await button("Outer group").click();
  await button("Enter group").click();
  await focusPath(["outer"]);
  await page.evaluate(() => window.groupFixture.frame(true));
  await frames();
  const assembled = await state();
  assert.equal(assembled.backend, renderer);
  const bounds = ["part-a", "part-b", "part-c"].map(
    (id) => assembled.bounds[id],
  );
  const center = [0, 1, 2].map(
    (i) =>
      (Math.min(...bounds.map((b) => b.min[i])) +
        Math.max(...bounds.map((b) => b.max[i]))) /
      2,
  );
  const project = async (x) => {
    const box = await canvas.boundingBox();
    const point = await page.evaluate(
      ([center, x]) => window.groupFixture.planePoint(center, x, 0),
      [center, x],
    );
    return { x: Math.round(box.x + point.x), y: Math.round(box.y + point.y) };
  };
  async function press(showAtCenter = false) {
    if (showAtCenter) {
      const p = await project(0);
      await page.mouse.move(p.x, p.y);
      await handle.waitFor({ state: "visible" });
    }
    await handle.hover();
    // Record the actual ID of the native captured mouse press. The immediate
    // layout race below delivers a DOM event against that real capture.
    await handle.evaluate((knob) => {
      window.addEventListener(
        "pointerdown",
        (event) => {
          knob.dataset.fixturePointerId = event.pointerId;
        },
        { capture: true, once: true },
      );
    });
    await page.mouse.down();
    await active.waitFor();
  }
  async function move(worldX) {
    const p = await project(worldX);
    await page.mouse.move(p.x, p.y);
    await frames();
    return p;
  }
  async function changeLayoutOnInput(property, value, type, p) {
    const result = await handle.evaluate(
      (knob, { property, value, type, p }) => {
        const view = document.getElementById("groups");
        const canvas = view.querySelector("canvas");
        const before = canvas.getBoundingClientRect();
        const viewportBefore = canvas.parentElement.getBoundingClientRect();
        const pointerId = Number(knob.dataset.fixturePointerId);
        const captured = knob.hasPointerCapture(pointerId);
        view.style[property] = value;
        const after = canvas.getBoundingClientRect();
        const viewportAfter = canvas.parentElement.getBoundingClientRect();
        // Same task: no ResizeObserver delivery or intervening useFrame.
        const accepted = knob.dispatchEvent(
          new PointerEvent(type, {
            pointerId,
            pointerType: "mouse",
            isPrimary: true,
            bubbles: true,
            cancelable: true,
            clientX: p.x + (type === "pointerup" ? 0 : 1),
            clientY: p.y,
            button: type === "pointerup" ? 0 : -1,
            buttons: type === "pointerup" ? 0 : 1,
          }),
        );
        return {
          captured,
          accepted,
          dragging: knob.parentElement.hasAttribute("data-dragging"),
          width: [before.width, after.width],
          left: [before.left, after.left],
          viewportWidth: [viewportBefore.width, viewportAfter.width],
        };
      },
      { property, value, type, p },
    );
    await page.mouse.up();
    await frames();
    return result;
  }

  const noInputs = await inputs();
  const initialStorage = await storage();
  await press(true);
  const p = await move(1);
  const ordinaryStart = await state();
  await page.mouse.move(++p.x, p.y);
  await frames();
  const ordinaryEnd = await state();
  const ordinarySlope = distance(part(ordinaryStart), part(ordinaryEnd));
  assert.ok(ordinarySlope > 0.001 && ordinarySlope < 0.1);
  const sizeBefore = await page.evaluate(() => ({ innerWidth, innerHeight }));
  const oldWidth = (await canvas.boundingBox()).width;
  await page.locator("#groups").evaluate((root) => {
    root.style.width = "600px";
  });
  await wait(
    (projection) =>
      window.groupFixture
        .state()
        .cameraProjection.some((v, i) => v !== projection[i]),
    ordinaryEnd.cameraProjection,
  );
  await frames();
  const captureAfterResize = await active.count();
  const beforeNextPixel = await state();
  await page.mouse.move(++p.x, p.y);
  await frames();
  const afterNextPixel = await state();
  await page.mouse.up();
  await frames();
  const afterResize = await state();
  const resized = {
    width: [oldWidth, (await canvas.boundingBox()).width],
    captureAfterResize,
    ordinarySlope,
    slopeAfterResize: distance(part(beforeNextPixel), part(afterNextPixel)),
    settledMetresFromAssembled: distance(part(assembled), part(afterResize)),
  };
  console.log(JSON.stringify({ resized }));
  assert.deepEqual(resized.width, [900, 600]);
  assert.deepEqual(
    await page.evaluate(() => ({ innerWidth, innerHeight })),
    sizeBefore,
  );
  assert.equal(
    captureAfterResize,
    0,
    "resize must retire capture before another drag sample",
  );
  assert.equal(resized.slopeAfterResize, 0);
  assert.deepEqual(part(afterResize), part(assembled));
  assert.equal(afterResize.manualCamera, true);

  await press(true);
  await move(0.7);
  await page.mouse.up();
  await frames();
  const released = await state();
  assert.ok(distance(part(assembled), part(released)) > 0.1);

  await press();
  const offCenter = await move(1.3);
  assert.ok(distance(part(released), part(await state())) > 0.1);
  const originShift = await changeLayoutOnInput(
    "transform",
    "translateX(32px)",
    "pointermove",
    offCenter,
  );
  assert.deepEqual(originShift.width, [600, 600]);
  assert.equal(originShift.left[1] - originShift.left[0], 32);
  assert.equal(originShift.captured, true);
  assert.equal(originShift.accepted, false);
  assert.equal(
    originShift.dragging,
    false,
    "same-task origin shift must cancel on pointermove",
  );
  assert.deepEqual(part(await state()), part(released));

  await press();
  const releasePoint = await move(1.2);
  assert.ok(distance(part(released), part(await state())) > 0.1);
  const immediateUp = await changeLayoutOnInput(
    "width",
    "900px",
    "pointerup",
    releasePoint,
  );
  assert.deepEqual(immediateUp.viewportWidth, [600, 900]);
  assert.equal(immediateUp.captured, true);
  assert.equal(immediateUp.accepted, false);
  assert.equal(immediateUp.dragging, false);
  assert.deepEqual(
    part(await state()),
    part(released),
    "same-task resize + pointerup must roll back, not commit",
  );
  assert.deepEqual(
    await inputs(),
    noInputs,
    "retired drags must not send orbit, pointer, or scene click events",
  );
  await focusPath(["outer"]);
  assert.deepEqual(await storage(), initialStorage);

  await page.locator("#groups").evaluate((root) => {
    root.style.transform = "";
  });
  await frames();
  await press();
  await move(1.1);
  await page.mouse.up();
  await frames();
  const next = await state();
  assert.ok(
    distance(part(released), part(next)) > 0.1,
    "next ordinary exploded drag must commit",
  );
  assert.deepEqual(await inputs(), noInputs);
  assert.equal(next.manualCamera, true);
  return { resized, originShift, immediateUp, nextGesture: true };
}
