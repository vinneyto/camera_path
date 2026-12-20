import assert from "node:assert/strict";

export async function verifyAnchorPlacement({
  open,
  backend,
  headers,
  project,
  other,
  landmark,
  writes,
  restoreEditorContext,
}) {
  const base = `/api/v1/projects/${project}`;
  async function get(path) {
    const response = await fetch(`${backend}${base}${path}`, { headers });
    assert.equal(response.status, 200);
    return { data: await response.json(), etag: response.headers.get("etag") };
  }
  const page = await open(false);
  page.setDefaultTimeout(10_000);
  const frame = () => page.evaluate(() => window.editor.waitForFrame());
  await page.evaluate(() =>
    window.editor.setCamera({
      position: [1, 1, 5],
      target: [0, 0, 0.5],
      fov: 42,
      zoom: 1,
      near: 0.01,
      far: 100,
    }),
  );
  await frame();
  const box = await page.locator("canvas").boundingBox();
  const before = await get("/comment-pins");
  // The actual desktop modifier workflow raycasts and opens the normal composer.
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.keyboard.down("Control");
  await frame();
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await page.keyboard.up("Control");
  const composer = page.getByRole("textbox", { name: "Comment message" });
  await composer.fill("Fixture surface pin");
  assert.deepEqual(writes, []);
  assert.deepEqual(await get("/comment-pins"), before);
  await page.getByRole("button", { name: "Send comment" }).click();
  const pin = page.getByRole("button", {
    name: "Open comment: Fixture surface pin",
  });
  await pin.waitFor();
  const saved = await get("/comment-pins");
  assert.equal(saved.data.length, 1);
  const [{ id, position, scene_object_id }] = saved.data;
  assert.equal(scene_object_id, landmark);
  assert.ok(Math.abs(position[2] - 0.5) < 0.001);
  assert.deepEqual(writes, [
    ["POST", `${base}/comment-pins/thread`, before.etag, 201],
  ]);

  const begin = () =>
    page.evaluate((id) => {
      window.anchorDraft = window.editor.beginAnchorPlacement(id);
    }, id);
  const height = (lift) =>
    page.evaluate((lift) => window.anchorDraft.previewHeight(lift), lift);
  const confirm = () => page.evaluate(() => window.anchorDraft.confirm());
  await assert.rejects(begin(), /close the current comment/i);
  await page.getByRole("button", { name: "Close comment" }).click();
  await assert.rejects(
    page.evaluate(() => window.editor.beginAnchorPlacement("foreign")),
    /saved comment/i,
  );
  await begin();
  await assert.rejects(confirm(), /preview.*height/i);
  await assert.rejects(height(0), /positive/i);
  const reviewed = await height(1.25);
  assert.deepEqual(reviewed.surfacePosition, position);
  assert.deepEqual(reviewed.position, [
    position[0],
    position[1] + 1.25,
    position[2],
  ]);
  const glyph = pin.locator("[data-marker-glyph]");
  await page.waitForFunction((point) => {
    const rect = document
      .querySelector("[data-marker-glyph=anchor]")
      ?.closest("button")
      ?.getBoundingClientRect();
    const canvas = document.querySelector("canvas").getBoundingClientRect();
    return (
      rect &&
      Math.abs(
        rect.y + rect.height / 2 - (canvas.y + window.projectPoint(point).y),
      ) < 3
    );
  }, reviewed.position);
  await page.mouse.click(box.x + 40, box.y + 40);
  assert.deepEqual(await get("/comment-pins"), saved);
  assert.deepEqual((await get("/anchors")).data, []);
  assert.equal(writes.length, 1);
  await page.evaluate(() => window.anchorDraft.cancel());
  await page.waitForFunction(() =>
    document.querySelector("[data-marker-glyph=comment]"),
  );
  assert.equal(await glyph.getAttribute("data-marker-glyph"), "comment");
  await assert.rejects(confirm(), /no longer active/i);

  await begin();
  await height(1.25);
  await page.getByRole("button", { name: "Competing tool" }).click();
  await assert.rejects(confirm(), /no longer active/i);
  await assert.rejects(begin(), /tool/i);
  await page.getByRole("button", { name: "Idle tool" }).click();
  await begin();
  await height(1.25);
  const external = await fetch(`${backend}${base}/scene-objects/${landmark}`, {
    method: "PATCH",
    headers: {
      ...headers,
      "If-Match": saved.etag,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ name: "Anchor revision race" }),
  });
  assert.equal(external.status, 200);
  await assert.rejects(confirm(), /revision/i);
  assert.deepEqual(writes[1], [
    "POST",
    `${base}/comment-pins/convert`,
    saved.etag,
    409,
  ]);
  assert.deepEqual((await get("/anchors")).data, []);
  const current = await get("/comment-pins");

  await begin();
  await height(1.25);
  const anchorAtLoss = await restoreEditorContext(page, "anchor", true);
  const anchorsAtLoss = await get("/anchors");
  console.log("Pre-event anchor confirmation:", {
    anchorAtLoss,
    writes: writes.slice(2),
    anchors: anchorsAtLoss.data.length,
  });
  assert.equal(
    writes.length,
    2,
    "pre-event anchor confirmation must not dispatch",
  );
  assert.deepEqual(anchorsAtLoss, { data: [], etag: current.etag });
  assert.match(anchorAtLoss, /no longer active/);
  await assert.rejects(confirm(), /no longer active/i);
  await assert.rejects(
    page.evaluate((id) => window.beforeLossEditor.beginAnchorPlacement(id), id),
    /no longer active/i,
  );
  await page.waitForFunction(() =>
    document.querySelector("[data-marker-glyph=comment]"),
  );
  assert.deepEqual(await get("/comment-pins"), current);
  assert.equal(writes.length, 2);

  await begin();
  await height(1.25);
  const anchor = await confirm();
  assert.equal(anchor.id, id);
  assert.deepEqual(anchor.surface_position, position);
  assert.equal(anchor.lift, 1.25);
  assert.equal(anchor.lift_axis, "world_up");
  assert.deepEqual((await get("/anchors")).data, [anchor]);
  assert.deepEqual((await get("/comment-pins")).data, []);
  assert.deepEqual(writes[2], [
    "POST",
    `${base}/comment-pins/convert`,
    current.etag,
    200,
  ]);

  const marker = page.getByRole("button", { name: `Anchor: ${anchor.label}` });
  const draftText = page.getByLabel("Chat draft");
  await marker.focus();
  await page.keyboard.press("Enter");
  assert.equal(await draftText.textContent(), `@${anchor.label} `);
  await marker.click();
  assert.equal(
    await draftText.textContent(),
    `@${anchor.label} @${anchor.label} `,
  );
  assert.equal(writes.length, 3);

  await page.evaluate(() => {
    window.oldEditor = window.editor;
  });
  await page.getByRole("button", { name: "Switch project" }).click();
  await page.waitForFunction(
    (id) =>
      window.editor?.projectId === id &&
      window.editor.getStatus().state === "ready",
    other,
  );
  await assert.rejects(
    page.evaluate((id) => window.oldEditor.beginAnchorPlacement(id), id),
    /no longer active/i,
  );
  await assert.rejects(confirm(), /no longer active/i);
  await page.close();
  const guest = await open(true);
  await assert.rejects(
    guest.evaluate((id) => window.editor.beginAnchorPlacement(id), id),
    /editor session/i,
  );
  assert.equal(writes.length, 3);
  console.log(
    "WebGL anchor owner: native mesh ray/composer, transient height, cancel/tool/context-loss revocation, stale If-Match, exact API readback, DOM click/Enter, old handle and guest denial.",
  );
}
