import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import tailwind from "@tailwindcss/postcss";
import { chromium } from "playwright";
import { createServer } from "vite";

assert.equal(process.env.CP_TEST_GROUP_COMMENTS, "1");
const config = JSON.parse(process.env.CP_GROUP_COMMENT_CONFIG);
const { backend, project, renderer, capture, a, b, outer, other, controls } =
  config;
const token = process.env.CP_GROUP_COMMENT_TOKEN;
assert.equal(new URL(backend).hostname, "127.0.0.1");
assert.ok(token);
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
const commentPath = `/api/v1/projects/${project}/comment-pins/thread`;
const receiptPath = (key) => `${commentPath}-receipts/${key}`;
const writes = [];
const creates = [];
const roleChecks = [];
const negativeChecks = [];
const testPts = [
  [-0.18, 0.1, 0],
  [0.19, 0.08, 0],
];
const texts = [
  "Panel A — comment placed assembled",
  "Panel B — comment placed exploded",
];
let browser;
let nextSave;

function near(actual, expected, tolerance = 1e-6) {
  assert.ok(
    actual &&
      expected &&
      actual.length === expected.length &&
      actual.every((v, i) => Math.abs(v - expected[i]) < tolerance),
    `${JSON.stringify(actual)} != ${JSON.stringify(expected)}`,
  );
}

async function verifyRendererLoss(editor) {
  assert.equal(renderer, "webgl");
  const { page } = editor;
  await editor.enter();
  await editor.place(a, testPts[0], { canonical: true });
  assert.equal(Boolean((await editor.state()).preview), false);
  await editor.field.fill("Unconfirmed contact from the old renderer");
  nextSave = { fault: "unsent" };
  await editor.send.click();
  const retry = page.getByRole("button", { name: "Retry original comment" });
  await retry.waitFor();
  const old = writes[0].body.client_message_id;

  await page.evaluate(() => {
    const canvas = document.querySelector("canvas");
    const gl = canvas.getContext("webgl2");
    const loss = gl.getExtension("WEBGL_lose_context");
    window.restoreProbeContext = () => loss.restoreContext();
    loss.loseContext();
    if (!gl.isContextLost())
      throw new Error("Actual graphics loss did not occur");
  });
  await editor.wait(() => window.editor.getStatus().state !== "ready");
  console.log("WebGL context loss observed by the mounted viewport");
  await page.evaluate(() => window.restoreProbeContext());
  await editor.wait(() => window.editor.getStatus().state === "ready");
  console.log("WebGL context restored and renderer presented a fresh frame");
  const state = await editor.state();
  assert.equal(state.revision, config.revision);
  assert.equal(Boolean(state.preview), false);
  assert.equal(state.path.at(-1), outer);
  assert.equal(
    state.draft?.current,
    false,
    "lost renderer must retire the original displayed contact",
  );
  await retry.click();
  await retry.waitFor({ state: "detached" });
  assert.equal(writes.length, 1);
  const read = page.waitForResponse((response) =>
    response.url().endsWith(receiptPath(old)),
  );
  await page.getByRole("button", { name: "Check original save" }).click();
  const missing = await read;
  assert.equal(missing.status(), 404);
  assert.equal(
    (await missing.json()).detail,
    config.legacyApi ? "Not Found" : "Comment receipt not found",
  );
  await page
    .getByText(
      config.legacyApi
        ? "Could not check the original save."
        : /no saved comment was found/i,
    )
    .waitFor();
  assert.equal(writes.length, 1, "checking the receipt is not a retry");
  await page
    .getByRole("button", { name: "Continue with a new comment" })
    .click();

  const hit = await editor.place(b, testPts[1], { canonical: true });
  const saved = await editor.save(
    1,
    hit,
    "Fresh group contact after WebGL restore",
  );
  assert.equal(writes.length, 2);
  assert.notEqual(writes[1].body.client_message_id, old);
  await editor.open(saved);
  assert.deepEqual(editor.errors, []);
  return { renderer, creates, writes };
}

try {
  await server.listen();
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  const params = new URLSearchParams({
    project,
    renderer,
    model: a,
    groupComments: "1",
  });
  const url = `${origin}/scripts/scene-review-fixture/http.html?${params}`;
  browser = await chromium.launch({
    executablePath: process.env.CP_EDITOR_CHROMIUM_PATH,
    args: [
      "--enable-unsafe-swiftshader",
      "--use-angle=swiftshader",
      "--enable-unsafe-webgpu",
      "--use-vulkan=swiftshader",
      "--enable-features=Vulkan",
    ],
  });
  async function mount(role) {
    const page = await browser.newPage({
      viewport: { width: 1440, height: 820 },
      deviceScaleFactor: 1,
    });
    const errors = [];
    const leaseEpochs = new Map();
    const scenePath = `/api/v1/projects/${project}/scene-objects`;
    page.setDefaultTimeout(renderer === "webgpu" ? 40000 : 18000);
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => {
      if (
        /GPUValidationError|Invalid CommandBuffer|Error while parsing WGSL|Error while validating/.test(
          message.text(),
        )
      )
        errors.push(message.text());
    });
    await page.route(`${origin}/api/v1/**`, async (route) => {
      const request = route.request();
      const { pathname, search } = new URL(request.url());
      let fault;
      if (request.method() !== "GET") {
        writes.push({
          method: request.method(),
          pathname,
          body: request.postDataJSON(),
          role,
        });
        if (
          role !== "editor" ||
          request.method() !== "POST" ||
          pathname !== commentPath ||
          !nextSave
        )
          return route.abort("failed");
        ({ fault } = nextSave);
        nextSave = undefined;
        if (fault === "unsent") return route.abort("failed");
      }
      let response;
      try {
        response = await route.fetch({
          url: `${backend}${pathname}${search}`,
          headers: {
            ...request.headers(),
            ...(role === "editor" && { Authorization: `Bearer ${token}` }),
          },
          maxRetries: 0,
        });
      } catch (error) {
        // Refresh/reload legitimately cancels old read requests, not writes.
        if (request.method() === "GET" && request.failure()) return;
        throw error;
      }
      if (fault === "lost") {
        assert.equal(response.status(), 201);
        return route.abort("failed");
      }
      if (!response.headers()["content-type"]?.startsWith("application/json"))
        return route.fulfill({ response });
      let body = (await response.text()).replaceAll(`${backend}/`, "/");
      if (pathname === scenePath && response.ok() && leaseEpochs.size) {
        const rows = JSON.parse(body);
        for (const row of rows) {
          const epoch = leaseEpochs.get(row.id);
          if (epoch && row.download_url) {
            const lease = new URL(row.download_url, origin);
            lease.searchParams.set("fixture_lease", epoch);
            row.download_url = lease.pathname + lease.search;
          }
        }
        body = JSON.stringify(rows);
      }
      return route.fulfill({
        response,
        body,
      });
    });
    const state = () => page.evaluate(() => window.groupComments.state());
    const wait = (fn, arg) => page.waitForFunction(fn, arg);
    const marker = (text) =>
      page.getByRole("button", { name: `Open comment: ${text}`, exact: true });
    const close = page.getByRole("button", {
      name: "Close comment",
      exact: true,
    });
    const send = page.getByRole("button", {
      name: "Send comment",
      exact: true,
    });
    const draftMarker = page.locator(
      'span[data-scene-marker][aria-hidden="true"]',
    );
    const field = page.locator("textarea:visible");
    const handle = page.getByRole("button", {
      name: "Drag to explode group",
      exact: true,
    });
    const reset = page.getByRole("button", {
      name: "Reset exploded view",
      exact: true,
    });
    const contact = (id, point) =>
      page.evaluate(
        ([id, point]) => window.groupComments.contact(id, point),
        [id, point],
      );
    const projectPoint = (point) =>
      page.evaluate((point) => window.groupComments.project(point), point);
    async function renewSavedLease(id) {
      const { revision } = await state();
      const before = await page.evaluate(
        (id) => window.groupComments.resource(id),
        id,
      );
      assert.ok(before.owner && before.downloadUrl);
      const epoch = String(Number(leaseEpochs.get(id) ?? 0) + 1);
      leaseEpochs.set(id, epoch);
      await page.evaluate(() => window.refreshReviewCanonical());
      await wait(
        ({ id, epoch }) =>
          new URL(
            window.groupComments.resource(id).downloadUrl,
            location.origin,
          ).searchParams.get("fixture_lease") === epoch,
        { id, epoch },
      );
      await page.evaluate(() => window.editor.waitForFrame());
      const after = await page.evaluate(
        (id) => window.groupComments.resource(id),
        id,
      );
      assert.equal(after.owner, before.owner);
      assert.equal((await state()).revision, revision);
    }
    async function frameCamera() {
      await page.waitForFunction(
        (renderer) => window.readReviewFrame?.()?.backend === renderer,
        renderer,
        { timeout: 50000 },
      );
      await page.evaluate(async () => {
        await window.editor.ready();
        const camera = window.editor.getCamera();
        window.editor.setCamera({
          ...camera,
          position: [-1.25, 0.4, 14.5],
          target: [-1.25, 0, 0],
        });
        await window.editor.waitForFrame();
      });
      await wait(
        ({ ids, editable, preview }) => {
          const state = window.groupComments?.state();
          return (
            state?.canEdit === editable &&
            Boolean(state.preview) === preview &&
            ids.every((id) => state.bounds[id])
          );
        },
        {
          ids: [a, b, ...(config.rendererLoss ? other.slice(0, -1) : other)],
          editable: role === "editor",
          preview: !config.rendererLoss,
        },
      );
    }
    async function hoverPart(id, local, { canonical, behind } = {}) {
      const hit = await contact(id, local);
      assert.equal(hit.ids[0], id, JSON.stringify(hit));
      if (canonical !== undefined)
        assert.equal(hit.canonicalRaycastTarget, canonical);
      if (behind) assert.ok(hit.ids.includes(behind), JSON.stringify(hit));
      assert.ok(hit.onCanvas, `covered contact: ${JSON.stringify(hit)}`);
      await page.mouse.move(hit.x, hit.y);
      return hit;
    }
    async function place(id, local, { opens = true, canonical, behind } = {}) {
      await hoverPart(id, local, { behind });
      await page.keyboard.down("Control");
      if (role === "editor")
        await page
          .locator("[data-comment-placement-cursor]")
          .waitFor({ state: "attached" });
      const hit = await hoverPart(id, local, { canonical, behind });
      await page.mouse.click(hit.x, hit.y);
      await page.keyboard.up("Control");
      if (opens) await field.waitFor();
      else assert.equal(await close.count(), 0);
      assert.equal(Boolean((await state()).draft), opens);
      return hit;
    }
    async function enter() {
      const hit = await hoverPart(a, [0.2, -0.22, 0]);
      await page.mouse.dblclick(hit.x, hit.y);
      await wait(
        (id) => window.groupComments.state().path.at(-1) === id,
        outer,
      );
    }
    async function center() {
      const { bounds } = await state();
      return [0, 1, 2].map(
        (i) =>
          (Math.min(...[a, b, ...other].map((id) => bounds[id].min[i])) +
            Math.max(...[a, b, ...other].map((id) => bounds[id].max[i]))) /
          2,
      );
    }
    async function spread() {
      const c = await center();
      const before = (await state()).matrices;
      const start = await projectPoint(c);
      await page.mouse.move(start.x, start.y);
      await handle.waitFor({ state: "visible" });
      await handle.hover();
      await page.mouse.down();
      // A real, captured pointer moving along the camera-facing drag plane.
      await page.mouse.move(start.x + 82, start.y - 4, { steps: 5 });
      await page.mouse.up();
      await wait(
        ({ a, before }) =>
          Math.abs(window.groupComments.state().matrices[a][12] - before) > 0.5,
        { a, before: before[a][12] },
      );
      for (const id of [a, b])
        near(
          (await state()).matrices[id].slice(0, 12),
          before[id].slice(0, 12),
        );
      return { c, before, expanded: (await state()).matrices };
    }
    async function assertMarker(locator, world) {
      await locator.waitFor({ state: "visible" });
      // Camera reframing and the marker portal settle independently, so compare
      // the actual button/marker center to projection in the same frame.
      await locator.evaluate(async (element, world) => {
        for (let frame = 0; frame < 60; frame++) {
          const box = element.getBoundingClientRect();
          const { x, y } = window.groupComments.project(world);
          if (
            Math.hypot(box.x + box.width / 2 - x, box.y + box.height / 2 - y) <
            1.5
          )
            return;
          await new Promise(requestAnimationFrame);
        }
        throw new Error(
          `marker did not follow ${JSON.stringify(world)}: ${JSON.stringify(element.getBoundingClientRect())}`,
        );
      }, world);
    }
    async function open(saved) {
      await marker(saved.text).click();
      await page.getByText(saved.text, { exact: true }).waitFor();
      assert.deepEqual((await state()).selected, {
        kind: "comment",
        id: saved.pin.id,
      });
      if (role === "guest") assert.equal(await field.count(), 0);
      await close.click();
    }
    async function photograph(name, label) {
      if (!capture) return;
      await page.evaluate(
        (label) => {
          const badge = document.createElement("div");
          badge.id = "fixture-capture-label";
          badge.style.cssText =
            "position:fixed;top:16px;right:16px;z-index:10000;background:#172333;color:#fff;padding:9px 14px;border:1px solid #596b81;border-radius:6px;font:600 14px system-ui;pointer-events:none";
          badge.textContent = label;
          document.body.append(badge);
        },
        `Synthetic fixture · ${renderer === "webgl" ? "Spark/WebGL" : "WebGPU"} · ${label}`,
      );
      await page.screenshot({
        path: join(capture, `${renderer}-${name}.png`),
        animations: "disabled",
        timeout: 60000,
      });
      await page
        .locator("#fixture-capture-label")
        .evaluate((el) => el.remove());
    }
    async function save(i, hit, text = texts[i]) {
      const id = [a, b][i];
      const draft = (await state()).draft;
      assert.equal(draft.hit.sceneObjectId, id);
      assert.equal(draft.current, true);
      await field.fill(text);
      const fault = config.recovery && i === 0 ? "lost" : undefined;
      const confirmed =
        !fault &&
        page.waitForResponse(
          (response) =>
            response.url().endsWith(commentPath) &&
            response.request().method() === "POST",
        );
      nextSave = { fault };
      await send.click();
      let response, pin, messageId;
      if (fault) {
        const check = page.getByRole("button", { name: "Check original save" });
        await check.waitFor();
        const key = writes.at(-1).body.client_message_id;
        const read = page.waitForResponse((response) =>
          response.url().endsWith(receiptPath(key)),
        );
        await check.click();
        response = await read;
        assert.equal(response.status(), 200);
        pin = await response.json();
        messageId = pin.id;
        assert.equal(
          writes.length,
          1,
          "checking the same receipt must not POST",
        );
      } else {
        response = await confirmed;
        assert.equal(response.status(), 201);
        const saved = await response.json();
        pin = saved.pin;
        messageId = saved.message.id;
      }
      await wait(
        (id) => window.groupComments.state().selected?.id === id,
        pin.id,
      );
      assert.equal(pin.scene_object_id, id);
      assert.equal(writes.at(-1).body.scene_object_id, id);
      near(writes.at(-1).body.position, draft.hit.position);
      near(pin.position, draft.hit.position);
      const saved = {
        pin,
        messageId,
        text,
        localHit: hit.localHit,
        displayPoint: hit.displayPoint,
      };
      creates.push(saved);
      await close.click();
      await page.evaluate(() => window.refreshReviewCanonical());
      await wait(
        ({ revision, preview }) =>
          window.groupComments.state().revision === revision &&
          Boolean(window.groupComments.state().preview) === preview,
        { revision: response.headers().etag, preview: !config.rendererLoss },
      );
      return saved;
    }
    await page.goto(url, { waitUntil: "commit" });
    await page.bringToFront();
    await frameCamera();
    return {
      page,
      state,
      place,
      enter,
      spread,
      center,
      open,
      send,
      close,
      reset,
      field,
      draftMarker,
      marker,
      errors,
      assertMarker,
      projectPoint,
      frameCamera,
      renewSavedLease,
      wait,
      photograph,
      save,
    };
  }
  const editor = await mount("editor");
  const outcome = config.rendererLoss
    ? await verifyRendererLoss(editor)
    : await verifyGroupPlacement(editor, mount);
  await writeFile(config.receiptPath, JSON.stringify(outcome, null, 2));
} finally {
  await browser?.close();
  await server.close();
}

async function verifyGroupPlacement(editor, mount) {
  const { page } = editor;
  assert.equal((await editor.state()).revision, config.revision);
  await editor.enter();
  // The same mesh is a legitimate #482 proposal contact in unshifted After.
  // Opening annotation must preserve that exact hit, not mint a saved-part hit.
  const [previewPart] = controls;
  const afterHit = await editor.place(previewPart.id, previewPart.local, {
    canonical: false,
  });
  const previewDraft = (await editor.state()).draft;
  assert.equal(previewDraft.hit.sceneObjectId, null);
  assert.equal(previewDraft.current, undefined);
  assert.equal(previewDraft.hit.preview.placementId, previewPart.id);
  assert.deepEqual(previewDraft.hit.preview.surface, config.previewSurface);
  near(previewDraft.hit.position, afterHit.displayPoint);
  await editor.renewSavedLease(a);
  assert.equal((await editor.state()).draft.previewCurrent, true);
  await page.getByRole("button", { name: "Screenshot", exact: true }).click();
  const closeAnnotation = page.getByRole("button", {
    name: "Close annotation",
  });
  await closeAnnotation.waitFor();
  const capturedDraft = (await editor.state()).draft;
  assert.deepEqual(capturedDraft.hit.preview.surface, config.previewSurface);
  near(capturedDraft.hit.position, previewDraft.hit.position);
  await closeAnnotation.click();
  await editor.wait(() => window.groupComments.state().draft?.previewCurrent);
  await editor.close.click();
  assert.equal(writes.length, 0);
  await editor
    .place(a, testPts[0], { canonical: true })
    .then((hit) => editor.save(0, hit));
  await editor.assertMarker(editor.marker(texts[0]), creates[0].pin.position);
  await editor.photograph("01-assembled", "Assembled · saved pin on panel A");
  const { before, expanded } = await editor.spread();
  const shifted = (id, position) =>
    position.map(
      (value, i) => value + expanded[id][12 + i] - before[id][12 + i],
    );
  await editor.assertMarker(
    editor.marker(texts[0]),
    shifted(a, creates[0].pin.position),
  );
  for (const control of controls) {
    await editor.place(control.id, control.local, {
      opens: false,
      canonical: false,
      behind: control.behind,
    });
    negativeChecks.push(control.id);
  }
  assert.equal(writes.length, 1);
  if (config.recovery) {
    await editor.place(b, [-0.24, -0.3, 0], { canonical: false });
    await editor.field.fill("Unsent original draft — for manual recovery");
    await page.getByLabel("Choose comment files").setInputFiles({
      name: "recovery.pdf",
      mimeType: "application/pdf",
      buffer: Buffer.from("Local recovery bytes"),
    });
    await page.getByRole("button", { name: "Remove recovery.pdf" }).waitFor();
    nextSave = { fault: "unsent" };
    await editor.send.click();
    const check = page.getByRole("button", { name: "Check original save" });
    await check.waitFor();
    const key = writes.at(-1).body.client_message_id;
    await editor.close.click();
    assert.equal(
      await page
        .getByRole("button", { name: "Retry original comment" })
        .count(),
      0,
    );
    const read = page.waitForResponse((response) =>
      response.url().endsWith(receiptPath(key)),
    );
    await check.click();
    assert.equal((await read).status(), 404);
    await page.getByText(/no saved comment was found/i).waitFor();
    assert.equal(writes.length, 2);
    await page
      .getByRole("button", { name: "Continue with a new comment" })
      .click();
    await page
      .getByText("Unsent original draft — for manual recovery", { exact: true })
      .waitFor();
    const downloading = page.waitForEvent("download");
    await page
      .getByRole("link", { name: "Download original recovery.pdf" })
      .click();
    const download = await downloading;
    assert.equal(download.suggestedFilename(), "recovery.pdf");
    assert.equal(
      await readFile(await download.path(), "utf8"),
      "Local recovery bytes",
    );
  }
  const secondHit = await editor.place(b, testPts[1], { canonical: false });
  await editor.renewSavedLease(b);
  assert.equal((await editor.state()).draft.current, true);
  await editor.assertMarker(editor.draftMarker, secondHit.displayPoint);
  await editor.assertMarker(
    editor.marker(texts[0]),
    shifted(a, creates[0].pin.position),
  );
  await editor.field.fill(texts[1]);
  await editor.photograph(
    "02-exploded-draft",
    "Exploded · saved A and unsent draft on nested panel B",
  );
  await editor.save(1, secondHit);
  if (config.recovery)
    assert.notEqual(
      writes[1].body.client_message_id,
      writes[2].body.client_message_id,
    );
  for (const [i, id] of [a, b].entries()) {
    await editor.assertMarker(
      editor.marker(texts[i]),
      shifted(id, creates[i].pin.position),
    );
    await editor.open(creates[i]);
  }
  await editor.marker(texts[1]).click();
  await page.getByText(texts[1], { exact: true }).waitFor();
  await editor.photograph(
    "03-exploded-thread",
    "Exploded · the saved thread on panel B reopened",
  );
  await editor.close.click();

  // A true proposal revision change (no project revision bump) must revoke a
  // clicked draft even when the new proposal leaves its exact part unchanged.
  await editor.place(b, [-0.24, -0.3, 0], { canonical: false });
  await editor.field.fill("Retired draft must not POST");
  const refreshed = await fetch(backend + config.proposalPath, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(config.proposalRefresh),
  });
  assert.equal(refreshed.status, 200);
  const refreshedProposal = await refreshed.json();
  await page.evaluate(() => window.refreshReviewPins());
  await editor.wait(
    () => window.groupComments.state().draft?.current === false,
  );
  await editor.send.click();
  await page
    .getByText(
      "The scene changed. Place a new comment on the current surface.",
      { exact: true },
    )
    .waitFor();
  assert.equal(writes.length, config.recovery ? 3 : 2);
  await editor.close.click();
  const c = await editor.projectPoint(await editor.center());
  await page.mouse.move(c.x, c.y);
  await editor.reset.click();
  await editor.wait(
    ({ a, assembled }) =>
      window.groupComments
        .state()
        .matrices[a].every((v, i) => Math.abs(v - assembled[i]) < 1e-8),
    { a, assembled: before[a] },
  );
  for (let i = 0; i < 2; i++)
    await editor.assertMarker(editor.marker(texts[i]), creates[i].pin.position);
  await editor.spread();
  await page.keyboard.press("Escape");
  await editor.wait(() => window.groupComments.state().path.length === 0);
  for (let i = 0; i < 2; i++) {
    await editor.assertMarker(editor.marker(texts[i]), creates[i].pin.position);
    await editor.open(creates[i]);
  }
  // Reload directly from an exploded view: transient offsets must not survive.
  await editor.enter();
  await editor.spread();
  await page.reload({ waitUntil: "commit" });
  await editor.frameCamera();
  assert.deepEqual((await editor.state()).path, []);
  for (let i = 0; i < 2; i++) {
    await editor.assertMarker(editor.marker(texts[i]), creates[i].pin.position);
    await editor.open(creates[i]);
  }
  roleChecks.push("editor");
  assert.deepEqual(editor.errors, []);
  await page.close();

  const guest = await mount("guest");
  await guest.enter();
  const guestPose = await guest.spread();
  await guest.place(b, [-0.24, -0.3, 0], { opens: false, canonical: false });
  await guest.assertMarker(
    guest.marker(texts[1]),
    creates[1].pin.position.map(
      (v, i) => v + guestPose.expanded[b][12 + i] - guestPose.before[b][12 + i],
    ),
  );
  await guest.open(creates[1]);
  assert.deepEqual(guest.errors, []);
  roleChecks.push("guest");
  assert.equal(writes.length, config.recovery ? 3 : 2);
  return {
    renderer,
    roleChecks,
    negativeChecks,
    creates,
    writes,
    refreshedProposal,
  };
}
