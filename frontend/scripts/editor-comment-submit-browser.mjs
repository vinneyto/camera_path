import assert from "node:assert/strict";

export async function verifyCommentSubmit({
  open,
  backend,
  headers,
  project,
  other,
  landmark,
  writes,
  dropNextCommentResponse,
}) {
  const base = `/api/v1/projects/${project}/comment-pins`;
  async function get(path = base) {
    const response = await fetch(`${backend}${path}`, { headers });
    assert.equal(response.status, 200);
    return { data: await response.json(), etag: response.headers.get("etag") };
  }
  const bound = [0, 0, 0.5];
  const unbound = [0.75, 0, 0.25];
  const before = await get();
  const otherPath = `/api/v1/projects/${other}/comment-pins`;
  const otherBefore = await get(otherPath);
  const desktop = await open(false);
  desktop.setDefaultTimeout(8000);
  const input = desktop.getByRole("textbox", { name: "Comment message" });
  const close = desktop.getByRole("button", { name: "Close comment" });
  async function draft(page, options) {
    await page.evaluate((options) => {
      window.draft = window.editor.openCommentDraft(options);
    }, options);
  }
  const send = (page) => page.evaluate(() => window.draft.submit());

  await assert.rejects(
    draft(desktop, { position: bound, text: "a".repeat(2001) }),
    /initial comment text/,
  );
  await draft(desktop, { position: bound, text: "  " });
  await input.waitFor();
  await assert.rejects(send(desktop), /blocked/);
  await desktop.evaluate(() => {
    window.closedDraft = window.draft;
  });
  await close.click();
  await draft(desktop, {
    position: bound,
    sceneObjectId: landmark,
    text: "Bound bridge prefill",
  });
  await input.waitFor();
  assert.equal(await input.inputValue(), "Bound bridge prefill");
  await input.fill("Bound bridge edit");
  await assert.rejects(
    desktop.evaluate(() => window.closedDraft.submit()),
    /no longer active/,
  );
  await assert.rejects(
    draft(desktop, { position: bound, text: "Do not overwrite" }),
    /close the current comment/i,
  );
  assert.equal(await input.inputValue(), "Bound bridge edit");
  assert.deepEqual(await get(), before);
  assert.deepEqual(writes, []);
  const outcomes = await desktop.evaluate(() =>
    Promise.allSettled([window.draft.submit(), window.draft.submit()]),
  );
  assert.deepEqual(
    outcomes.map(({ status }) => status),
    ["fulfilled", "rejected"],
  );
  const afterBound = await get();
  assert.equal(afterBound.data.length, 1);
  const [first] = afterBound.data;
  assert.deepEqual(
    [first.text, first.position, first.scene_object_id],
    ["Bound bridge edit", bound, landmark],
  );
  assert.deepEqual(writes, [["POST", `${base}/thread`, before.etag, 201]]);
  await assert.rejects(send(desktop), /no longer active/);
  await close.click();

  await draft(desktop, { position: unbound, text: "Ordinary Send" });
  await input.waitFor();
  await desktop.getByRole("button", { name: "Send comment" }).click();
  await desktop
    .getByRole("button", { name: "Open comment: Ordinary Send" })
    .waitFor();
  await assert.rejects(send(desktop), /no longer active/);
  const afterOrdinary = await get();
  assert.equal(afterOrdinary.data.length, 2);
  await close.click();

  await draft(desktop, {
    position: bound,
    text: "Must not send after graphics loss",
  });
  await input.waitFor();
  const loss = await desktop.evaluate(async () => {
    const canvas = document.querySelector("canvas");
    const gl = canvas.getContext("webgl2");
    const ext = gl.getExtension("WEBGL_lose_context");
    window.restoreProbeContext = () => ext.restoreContext();
    const delivered = new Promise((resolve) =>
      canvas.addEventListener("webglcontextlost", resolve, { once: true }),
    );
    queueMicrotask(() => {
      ext.loseContext();
      if (!gl.isContextLost())
        throw new Error("Actual graphics loss did not occur");
    });
    const message = await window.draft.submit().then(
      () => "resolved",
      (e) => e.message,
    );
    await delivered;
    return message;
  });
  assert.match(loss, /no longer active/);
  await desktop.evaluate(() => window.restoreProbeContext());
  await desktop.waitForFunction(
    () => window.editor?.getStatus().state === "ready",
  );
  await assert.rejects(send(desktop), /no longer active/);
  assert.equal(await input.inputValue(), "Must not send after graphics loss");
  await desktop.getByRole("button", { name: "Send comment" }).click();
  assert.deepEqual(await get(), afterOrdinary);
  assert.equal(writes.length, 2);
  await close.click();

  await draft(desktop, { position: bound, text: "Must not send after switch" });
  await input.waitFor();
  await desktop.getByRole("button", { name: "Switch project" }).click();
  await desktop.waitForFunction((id) => window.editor?.projectId === id, other);
  await assert.rejects(send(desktop), /no longer active/);
  assert.deepEqual(await get(otherPath), otherBefore);
  await desktop.close();

  const mobile = await open(false, true);
  mobile.setDefaultTimeout(8000);
  const mobileInput = mobile.getByRole("textbox", { name: "Comment text" });
  const ambiguous = "Committed before losing the response";
  await draft(mobile, { position: bound, text: ambiguous });
  await mobileInput.waitFor();
  const pending = dropNextCommentResponse();
  await mobile.getByRole("button", { name: "Send comment" }).tap();
  assert.equal(await pending.status, 201);
  const afterAmbiguous = await get();
  assert.equal(
    afterAmbiguous.data.filter(({ text }) => text === ambiguous).length,
    1,
  );
  // Retire the draft's renderer while the real committed response is held.
  await mobile.evaluate(async () => {
    const canvas = document.querySelector("canvas");
    const gl = canvas.getContext("webgl2");
    const loss = gl.getExtension("WEBGL_lose_context");
    const delivered = new Promise((resolve) =>
      canvas.addEventListener("webglcontextlost", resolve, { once: true }),
    );
    window.restoreProbeContext = () => loss.restoreContext();
    loss.loseContext();
    if (!gl.isContextLost())
      throw new Error("Actual graphics loss did not occur");
    await delivered;
  });
  await mobile.evaluate(() => window.restoreProbeContext());
  await mobile.waitForFunction(
    () => window.editor?.getStatus().state === "ready",
  );
  pending.drop();
  const recover = mobile.getByRole("button", {
    name: "Continue with a new comment",
  });
  await recover.waitFor();
  assert.equal(
    await mobile
      .getByRole("button", { name: "Retry original comment" })
      .count(),
    0,
  );
  assert.equal(await mobileInput.inputValue(), ambiguous);
  await assert.rejects(send(mobile), /no longer active/);
  await recover.tap();
  await mobile.getByText(ambiguous, { exact: true }).waitFor();
  assert.deepEqual(await get(), afterAmbiguous);
  assert.equal(writes.length, 3);

  await draft(mobile, { position: unbound, text: "Unbound mobile bridge" });
  await mobileInput.waitFor();
  assert.equal(await mobileInput.inputValue(), "Unbound mobile bridge");
  assert.deepEqual(await get(), afterAmbiguous);
  await send(mobile);
  await assert.rejects(send(mobile), /no longer active/);
  const after = await get();
  assert.equal(after.data.length, 4);
  const free = after.data.find(({ text }) => text === "Unbound mobile bridge");
  assert.deepEqual([free.position, free.scene_object_id], [unbound, null]);
  assert.deepEqual(
    writes,
    [before, afterBound, afterOrdinary, afterAmbiguous].map(({ etag }) => [
      "POST",
      `${base}/thread`,
      etag,
      201,
    ]),
  );
  await mobile.close();

  const reloaded = await open(false);
  await reloaded.reload();
  for (const { id, text } of after.data) {
    const marker = reloaded.getByRole("button", {
      name: `Open comment: ${text}`,
      exact: true,
    });
    await marker.waitFor({ timeout: 8000 });
    const thread = await get(`${base}/${id}/thread`);
    assert.equal(thread.data.pin.id, id);
    assert.deepEqual(
      thread.data.messages.map((message) => message.text),
      [text],
    );
  }
  assert.deepEqual(await get(), after);
  assert.equal(writes.length, 4);
  await reloaded.close();

  const guest = await open(true);
  await assert.rejects(
    draft(guest, { position: bound, text: "Denied" }),
    /permission/i,
  );
  assert.deepEqual(await get(), after);
  assert.equal(writes.length, 4);
  await guest.close();
  console.log(
    "Comment composer: desktop and touch-emulated sends, lost committed response after draft retirement, preserved recovery text, and four reloaded pins with one message each.",
  );
}
