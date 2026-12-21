import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import tailwind from "@tailwindcss/postcss";
import { chromium } from "playwright";
import postcss from "postcss";
import { verifyAnchorPlacement } from "./editor-anchor-placement-browser.mjs";
import { verifyCommentSubmit } from "./editor-comment-submit-browser.mjs";

const {
  CP_EDITOR_BACKEND: backend,
  CP_EDITOR_TOKEN: token,
  CP_EDITOR_PROJECT: project,
  CP_EDITOR_OTHER: other,
  CP_EDITOR_LANDMARK: landmark,
  CP_EDITOR_ASSET: asset,
  CP_EDITOR_BUNDLE: bundle,
} = process.env;
assert.equal(new URL(backend).hostname, "127.0.0.1");
assert.ok(
  token && project && other && project !== other && landmark && asset && bundle,
);
const origin = "http://127.0.0.1:49197"; // Intercepted locally, never bound.
const mode = process.env.CP_EDITOR_MODE;
const anchorTest = mode === "anchors" || mode === "comments";
const stylesheet = anchorTest
  ? (
      await postcss([tailwind()]).process(
        await readFile(
          new URL("../src/app/globals.css", import.meta.url),
          "utf8",
        ),
        {
          from: fileURLToPath(
            new URL("../src/app/globals.css", import.meta.url),
          ),
        },
      )
    ).css
  : "";
const projectPath = `/api/v1/projects/${project}`;
const enc = (position) =>
  position.map((n) => Math.round(n * 10000) / 10000 || 0);
const data = await readFile(bundle);
const target = await readFile(
  new URL("../public/anchor-target.png", import.meta.url),
);
// Match the normal same-origin proxy: local Library URLs in HTTP replies must
// point back at the browser origin, without rewriting the backend response.
const host = new URL(origin).host;
const headers = { Authorization: `Bearer ${token}`, Host: host };
async function read(id = project) {
  const response = await fetch(
    `${backend}/api/v1/projects/${id}/scene-objects`,
    { headers },
  );
  assert.equal(response.status, 200);
  return { etag: response.headers.get("etag"), objects: await response.json() };
}
const before = await read();
const otherBefore = await read(other);
const writes = [];
const unexpectedErrors = [];
let holdPatch;
let holdComment;
const browser = await chromium.launch({
  executablePath: process.env.CP_EDITOR_CHROMIUM_PATH || undefined,
  args: [
    "--use-angle=swiftshader",
    "--enable-unsafe-swiftshader",
    "--renderer-process-limit=2",
  ],
});
async function open(guest, mobile = false) {
  const page = await browser.newPage({
    viewport: { width: 900, height: 650 },
    deviceScaleFactor: 1.5,
    hasTouch: mobile,
  });
  page.on("pageerror", (error) => unexpectedErrors.push(error.message));
  // The disposable local storage backend can emit its absolute content URL.
  // Forward just that origin/path; other hosts are not part of this fixture.
  await page.route(`${backend}/api/v1/library/**`, async (route) => {
    const url = new URL(route.request().url());
    const response = await fetch(url, { signal: AbortSignal.timeout(8000) });
    await route.fulfill({
      status: response.status,
      headers: {
        "Access-Control-Allow-Origin": origin,
        "Content-Type":
          response.headers.get("content-type") ?? "application/octet-stream",
      },
      body: Buffer.from(await response.arrayBuffer()),
    });
  });
  await page.route(`${origin}/**`, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === "/")
      return route.fulfill({
        contentType: "text/html",
        body: `<!doctype html>${anchorTest ? '<link rel="stylesheet" href="/probe.css">' : ""}<body><script src="/probe.js"></script></body>`,
      });
    if (url.pathname === "/probe.css")
      return route.fulfill({ contentType: "text/css", body: stylesheet });
    if (url.pathname === "/probe.js")
      return route.fulfill({ contentType: "text/javascript", body: data });
    if (url.pathname === "/anchor-target.png")
      return route.fulfill({ contentType: "image/png", body: target });
    if (url.pathname === "/favicon.ico") return route.fulfill({ status: 404 });
    assert.ok(
      url.pathname.startsWith("/api/v1/"),
      `Unexpected test request: ${url.pathname}`,
    );
    const method = request.method();
    const incoming = request.headers();
    const outgoing = { Host: host };
    if (!guest && incoming["sec-fetch-mode"] !== "no-cors")
      Object.assign(outgoing, headers);
    for (const key of ["content-type", "if-match"])
      if (incoming[key]) outgoing[key] = incoming[key];
    const response = await fetch(`${backend}${url.pathname}${url.search}`, {
      method,
      headers: outgoing,
      body: request.postDataBuffer() ?? undefined,
      redirect: "error",
      signal: AbortSignal.timeout(8000),
    });
    if (method !== "GET")
      writes.push([
        method,
        url.pathname,
        incoming["if-match"],
        response.status,
      ]);
    if (holdPatch && method === "PATCH" && response.status === 200) {
      holdPatch.received.resolve();
      await holdPatch.release.promise;
    }
    if (
      holdComment &&
      method === "POST" &&
      url.pathname === `${projectPath}/comment-pins/thread`
    ) {
      const { received, release } = holdComment;
      holdComment = undefined;
      received.resolve(response.status);
      await release.promise;
      return route.abort();
    }
    const reply = Object.fromEntries(
      [...response.headers].filter(([key]) =>
        ["etag", "content-type"].includes(key),
      ),
    );
    return route.fulfill({
      status: response.status,
      headers: reply,
      body: Buffer.from(await response.arrayBuffer()),
    });
  });
  const library = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/v1/library" && response.ok(),
  );
  await page.goto(
    `${origin}/?project=${project}&other=${other}${anchorTest ? "&anchors=1" : ""}`,
  );
  await library;
  await page.waitForFunction(
    ({ guest, landmark }) => {
      const status = window.editor?.getStatus();
      return (
        status?.state === "ready" &&
        status.canEdit === !guest &&
        window.visibleObjects().some((obj) => obj.id === landmark && obj.mesh)
      );
    },
    { guest, landmark },
  );
  return page;
}

async function verifyModelEdits() {
  const page = await open(false);
  page.setDefaultTimeout(8000);
  await page.waitForFunction(() => window.visibleObjects().length > 0);
  const choose = () =>
    page.evaluate(() => window.editor.selectAt(window.projectPoint([0, 0, 0])));
  const start = () =>
    page.evaluate((asset) => {
      window.placement = window.editor.beginPlacement(asset);
    }, asset);
  const transform = () =>
    page.evaluate((id) => {
      window.transform = window.editor.beginTransform(id);
    }, landmark);
  const frame = () => page.evaluate(() => window.editor.waitForFrame());
  await page.evaluate(() => window.editor.resetCamera());
  await frame();
  const position = (id) =>
    page.evaluate(
      (id) => window.visibleObjects().find((obj) => obj.id === id)?.position,
      id,
    );
  const move = (point) =>
    page.evaluate((point) => {
      const pixel = window.projectPoint(point);
      const rect = document.querySelector("canvas").getBoundingClientRect();
      if (
        document.elementFromPoint(rect.x + pixel.x, rect.y + pixel.y)
          ?.tagName !== "CANVAS"
      )
        throw new Error(
          `Fixture point outside canvas: ${JSON.stringify({ point, pixel, rect })}`,
        );
      return window.placement.move(pixel);
    }, point);
  await assert.rejects(
    page.evaluate(() => window.editor.beginPlacement("no-such-asset")),
    /ready.*Library asset/,
  );
  await assert.rejects(
    page.evaluate((id) => window.editor.beginTransform(id), landmark),
    /selection/,
  );

  await start();
  await frame();
  await assert.rejects(
    page.evaluate(() => window.placement.confirm()),
    /move the placement/i,
  );
  await assert.rejects(
    page.evaluate(() => window.placement.move({ x: -1, y: 5 })),
    /uncovered canvas/,
  );
  const cubeHit = await move([0, 0, 0]);
  assert.ok(cubeHit.position.some((n) => Math.abs(Math.abs(n) - 0.5) < 1e-5));
  const ground = await move([2, 0, 0]);
  assert.deepEqual(enc(ground.position), [2, 0, 0]);
  await page
    .waitForFunction(() =>
      window
        .visibleObjects()
        .some(
          (obj) =>
            obj.id.startsWith("cloud-placement-") &&
            obj.mesh &&
            Math.abs(obj.position[0] - 2) < 1e-5,
        ),
    )
    .catch(async (error) => {
      console.error(
        "Preview state:",
        await page.evaluate(() => window.visibleObjects()),
        unexpectedErrors,
      );
      throw error;
    });
  const box = await page.locator("canvas").boundingBox();
  const pointer = await page.evaluate(() => window.projectPoint([2, 0, 0]));
  await page.mouse.click(box.x + pointer.x, box.y + pointer.y);
  assert.deepEqual(await read(), before);
  assert.deepEqual(writes, []);
  await page.evaluate(() => window.placement.cancel());
  await frame();
  assert.equal(
    await page.evaluate(() =>
      window
        .visibleObjects()
        .some((obj) => obj.id.startsWith("cloud-placement-")),
    ),
    false,
  );

  await start();
  await frame();
  await move([2, 0, 0]);
  const placed = await page.evaluate(() => window.placement.confirm());
  assert.equal(placed.project_id, project);
  assert.equal(placed.library_asset_id, asset);
  assert.deepEqual(placed.position, [2, 0, 0]);
  const afterPlacement = await read();
  assert.deepEqual(
    afterPlacement.objects.find((obj) => obj.id === placed.id),
    placed,
  );
  assert.equal(afterPlacement.objects.length, 2);
  assert.deepEqual(writes, [
    ["POST", `${projectPath}/scene-objects`, before.etag, 201],
  ]);

  assert.deepEqual(await choose(), { kind: "selectable", id: landmark });
  await transform();
  await assert.rejects(
    page.evaluate(() => window.transform.preview({ scale: [1, 0, 1] })),
    /positive scale/,
  );
  await page.evaluate(() => window.transform.preview({ position: [-2, 0, 0] }));
  await frame();
  assert.deepEqual(await position(landmark), [-2, 0, 0]);
  assert.deepEqual(await read(), afterPlacement);
  await page.evaluate(() => window.transform.cancel());
  await frame();
  assert.deepEqual(await position(landmark), [0, 0, 0]);

  await transform();
  await page.getByRole("button", { name: "Competing tool" }).click();
  await assert.rejects(
    page.evaluate(() => window.transform.preview({ position: [-1, 0, 0] })),
    /no longer active/,
  );
  await page.getByRole("button", { name: "Idle tool" }).click();
  await transform();
  const expected = await page.evaluate(() =>
    window.transform.preview({
      position: [-1, 0.25, 0],
      quaternion: [0, 0, 1, 1],
      scale: [1.5, 2, 0.5],
    }),
  );
  await frame();
  assert.deepEqual(await read(), afterPlacement);
  const changed = await page.evaluate(() => window.transform.commit());
  assert.equal(changed.id, landmark);
  assert.equal(changed.project_id, project);
  assert.deepEqual(changed.position, expected.position);
  assert.deepEqual(changed.scale, expected.scale);
  assert.ok(
    changed.quaternion.every(
      (n, i) => Math.abs(n - expected.quaternion[i]) < 1e-12,
    ),
  );
  const afterTransform = await read();
  assert.deepEqual(
    afterTransform.objects.find((obj) => obj.id === landmark),
    changed,
  );
  const transformPath = `${projectPath}/scene-objects/${landmark}`;
  assert.deepEqual(writes[1], [
    "PATCH",
    transformPath,
    afterPlacement.etag,
    200,
  ]);

  // Advance the database without updating the browser; it must send the reviewed ETag and fail once.
  await transform();
  await page.evaluate(() => window.transform.preview({ position: [-3, 0, 0] }));
  const external = await fetch(`${backend}${transformPath}`, {
    method: "PATCH",
    headers: {
      ...headers,
      "If-Match": afterTransform.etag,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ name: "External edit" }),
  });
  assert.equal(external.status, 200);
  await assert.rejects(
    page.evaluate(() => window.transform.commit()),
    /revision/i,
  );
  assert.deepEqual(writes[2], [
    "PATCH",
    transformPath,
    afterTransform.etag,
    409,
  ]);
  const afterConflict = await read();
  assert.deepEqual(
    afterConflict.objects.find((obj) => obj.id === landmark),
    { ...changed, name: "External edit" },
  );
  await frame();
  assert.deepEqual(await position(landmark), expected.position);

  // Restore the real graphics context without touching a moved pre-loss draft.
  await start();
  await frame();
  await move([2, 0, 0]);
  await frame();
  const placementAtLoss = await restoreEditorContext(page, "placement");
  assert.equal(writes.length, 3, "pre-event placement must not dispatch");
  assert.match(placementAtLoss, /no longer active/);
  await assert.rejects(
    page.evaluate(() => window.placement.confirm()),
    /no longer active/,
  );
  assert.deepEqual(await read(), afterConflict);
  assert.equal(writes.length, 3);
  assert.equal(
    await page.evaluate(() => window.editor === window.beforeLossEditor),
    false,
  );
  const recovered = await page.evaluate(() => window.editor.capture());
  assert.equal(recovered.renderer, "webgl");
  assert.match(recovered.png, /^data:image\/png;base64,/);
  await start();
  await frame();
  await move([2, 0, 0]);
  await page.evaluate(() => window.placement.cancel());

  await transform();
  await page.evaluate(() =>
    window.transform.preview({ position: [-2.5, 0, 0] }),
  );
  await frame();
  const transformAtLoss = await restoreEditorContext(page, "transform");
  assert.equal(writes.length, 3, "pre-event transform must not dispatch");
  assert.match(transformAtLoss, /no longer active/);
  await assert.rejects(
    page.evaluate(() => window.transform.commit()),
    /no longer active/,
  );
  await frame();
  assert.deepEqual(await position(landmark), expected.position);
  assert.deepEqual(await read(), afterConflict);

  // The backend has accepted this PATCH, but the browser has not seen its
  // response. Switching tools must hide only the local preview immediately.
  await transform();
  await page.evaluate(() =>
    window.transform.preview({ position: [-2.5, 0, 0] }),
  );
  await frame();
  holdPatch = {
    received: Promise.withResolvers(),
    release: Promise.withResolvers(),
  };
  const pending = page.evaluate(() => window.transform.commit());
  const rejected = assert.rejects(pending, /no longer active/);
  void rejected.catch(() => {});
  let afterAccepted;
  try {
    await holdPatch.received.promise;
    afterAccepted = await read();
    assert.deepEqual(
      afterAccepted.objects.find(({ id }) => id === landmark).position,
      [-2.5, 0, 0],
    );
    await page.getByRole("button", { name: "Competing tool" }).click();
    await frame();
    assert.deepEqual(await position(landmark), expected.position);
    await assert.rejects(
      page.evaluate(() => window.transform.preview({ position: [-3, 0, 0] })),
      /no longer active/,
    );
  } finally {
    holdPatch.release.resolve();
    holdPatch = undefined;
  }
  await rejected;
  await page.waitForFunction(
    (id) =>
      window.visibleObjects().find((o) => o.id === id)?.position[0] === -2.5,
    landmark,
  );
  assert.deepEqual(await read(), afterAccepted);
  assert.equal(writes.length, 4);
  await page.getByRole("button", { name: "Idle tool" }).click();

  await transform();
  await page.evaluate(() => {
    window.transform.preview({ position: [-4, 0, 0] });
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
    page.evaluate(() => window.transform.commit()),
    /no longer active/,
  );
  await assert.rejects(
    page.evaluate((id) => window.oldEditor.beginTransform(id), landmark),
    /no longer active/,
  );
  assert.deepEqual(await read(), afterAccepted);
  assert.deepEqual(await read(other), otherBefore);
  await page.close();
  const guest = await open(true);
  await assert.rejects(
    guest.evaluate((id) => window.editor.beginPlacement(id), asset),
    /editor session/,
  );
  await assert.rejects(
    guest.evaluate((id) => window.editor.beginTransform(id), landmark),
    /editor session/,
  );
  assert.equal(writes.length, 4);
  assert.deepEqual(unexpectedErrors, []);
  console.log(
    "WebGL model owners: surface + grid, previews and fixed-revision writes; real context restore revokes old drafts and fresh capture works; busy transform hides on tool switch, one accepted PATCH survives.",
  );
}
async function restoreEditorContext(page, draftKind, loseBeforeEntry = false) {
  await page.evaluate(
    ({ draftKind, loseBeforeEntry }) => {
      window.beforeLossEditor = window.editor;
      const canvas = document.querySelector("canvas");
      const gl = canvas.getContext("webgl2");
      const loss = gl.getExtension("WEBGL_lose_context");
      if (!loss) throw new Error("WEBGL_lose_context unavailable");
      let delivered = false;
      window.lossDelivered = new Promise((resolve) => {
        canvas.addEventListener(
          "webglcontextlost",
          () => {
            delivered = true;
            resolve();
          },
          { once: true },
        );
      });
      function lose() {
        loss.loseContext();
        if (!gl.isContextLost() || delivered)
          throw new Error("Expected real WebGL loss before event delivery");
      }
      window.restoreProbeContext = () => loss.restoreContext();
      window.pendingAtLoss = Promise.allSettled([
        window.editor.waitForFrame(),
        window.editor.capture(),
      ]);
      // Test both the reviewer's same-stack race and the final dispatch guard:
      // the queued microtask runs after entry but before React Query dispatches.
      if (loseBeforeEntry) lose();
      else queueMicrotask(lose);
      const dispatch =
        draftKind === "placement"
          ? window.placement.confirm()
          : draftKind === "transform"
            ? window.transform.commit()
            : window.anchorDraft.confirm();
      window.dispatchedAtLoss = dispatch.then(
        () => "resolved",
        (e) => e.message,
      );
    },
    { draftKind, loseBeforeEntry },
  );
  const rejection = await page.evaluate(() => window.dispatchedAtLoss);
  assert.deepEqual(
    await page.evaluate(async () =>
      (await window.pendingAtLoss).map(({ status, reason }) => [
        status,
        reason?.message,
      ]),
    ),
    [
      ["rejected", "This editor handle is no longer active."],
      ["rejected", "This editor handle is no longer active."],
    ],
  );
  await page.waitForFunction(
    () => window.editor?.getStatus().state === "error",
  );
  await page.evaluate(() => window.lossDelivered);
  await page.evaluate(() => window.restoreProbeContext());
  await page.waitForFunction(
    () => window.editor?.getStatus().state === "ready",
  );
  return rejection;
}
try {
  if (mode === "comments")
    await verifyCommentSubmit({
      open,
      backend,
      headers,
      project,
      other,
      landmark,
      writes,
      dropNextCommentResponse() {
        assert.equal(holdComment, undefined);
        holdComment = {
          received: Promise.withResolvers(),
          release: Promise.withResolvers(),
        };
        return {
          status: holdComment.received.promise,
          drop: holdComment.release.resolve,
        };
      },
    });
  else if (mode === "anchors")
    await verifyAnchorPlacement({
      open,
      backend,
      headers,
      project,
      other,
      landmark,
      writes,
      restoreEditorContext,
    });
  else await verifyModelEdits();
  assert.deepEqual(unexpectedErrors, []);
} finally {
  await browser.close();
}
