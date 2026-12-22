import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { verifyComparison } from "./scene-review-fixture/verify-comparison.mjs";
import { fileURLToPath } from "node:url";
import tailwind from "@tailwindcss/postcss";
import { chromium } from "playwright";
import { createServer } from "vite";

assert.equal(process.env.CP_TEST_REVIEW_HTTP, "1");
const {
  project,
  pin,
  otherPin,
  otherModel,
  conflictPin,
  conflictModel,
  conflictDraft,
  prefix,
  model,
  asset,
  meshAsset,
  meshPath,
  originalMeshPath,
  meshId,
  removed,
  untouched,
  backend,
  etag,
  revision,
  layout,
  side,
} = JSON.parse(process.env.CP_REVIEW_HTTP_CONFIG);
assert.equal(new URL(backend).hostname, "127.0.0.1");
const token = process.env.CP_REVIEW_HTTP_TOKEN;
assert.ok(token);
const headers = { Authorization: `Bearer ${token}` };
let editorHeaders = headers;
const projectPath = `/api/v1/projects/${project}`;
const scenePath = `${projectPath}/scene-objects`;
const discovery = `${projectPath}/comment-scene-diffs`;
const pinPath = (id) => `${projectPath}/comment-pins/${id}`;
const diffPath = (id) => `${pinPath(id)}/thread/scene-diff`;
const applyPath = `${diffPath(pin)}/apply`;
const renderer = process.env.CP_REVIEW_RENDERER ?? "webgl";
const root = new URL("../", import.meta.url);
const tsconfig = JSON.parse(
  await readFile(new URL("tsconfig.json", root), "utf8"),
);
const server = await createServer({
  configFile: false,
  root: fileURLToPath(root),
  css: { postcss: { plugins: [tailwind()] } },
  resolve: {
    alias: Object.entries(tsconfig.compilerOptions.paths)
      .sort(([a], [b]) => b.length - a.length)
      .map(([key, [path]]) => ({
        find: new RegExp(`^${key.replace(/\*/g, "(.*)")}$`),
        replacement: fileURLToPath(new URL(path.replace(/\*/g, "$1"), root)),
      })),
  },
  server: { host: "127.0.0.1", port: 0, watch: null },
});
const mobile = layout === "mobile";
const holdAsset = Promise.withResolvers();
const assetRequested = Promise.withResolvers();
const holdMesh = Promise.withResolvers();
const holdStaleRefresh = Promise.withResolvers();
const captureDir = process.env.CP_REVIEW_CAPTURE_DIR;
const capturePending = process.env.CP_REVIEW_CAPTURE_PENDING === "1";
assert.ok(!captureDir || side, "Capture requires a focused comparison case");
assert.ok(
  !capturePending || captureDir,
  "Pending capture requires a capture directory",
);
const captureTheme = process.env.CP_REVIEW_CAPTURE_THEME ?? "dark";
const heldApply = Promise.withResolvers();
const releaseApply = Promise.withResolvers();
const attempts = [];
const deletes = [];
const unexpectedWrites = [];
const proposalReads = [];
const errors = [];
const meshReads = [];
const assetPath = `/api/v1/library/${asset}`;
const meshAssetPath = `/api/v1/library/${meshAsset}`;
let issuedLease = 1;
let minimumLease = 1;
let stale = side ? !captureDir : !mobile;
let dropRequest = !side && !mobile;
let dropResponse = !side && mobile;
let failReadback = false;
let interveningEtag = etag;
let captureHold;
let captureRequested;
let preflight;
let applyResponse;
let browser;

function send(method, path, body, tag) {
  return fetch(`${backend}${path}`, {
    method,
    headers: {
      ...headers,
      ...(tag && { "If-Match": tag }),
      ...(body && { "Content-Type": "application/json" }),
    },
    body: body && JSON.stringify(body),
  });
}

async function run() {
  await server.listen();
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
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
  const page = await browser.newPage({
    viewport: mobile
      ? { width: 393, height: 852 }
      : { width: 1100, height: 680 },
    hasTouch: mobile,
    isMobile: mobile,
    deviceScaleFactor: 1,
  });
  if (side) {
    await page.addInitScript((theme) => {
      localStorage.setItem("camera-path-theme", theme);
    }, captureTheme);
  }
  page.setDefaultTimeout(25000);
  page.on("pageerror", (error) => {
    errors.push(error.message);
    console.error(error.message);
  });
  const proxy = async (route, authenticated) => {
    const request = route.request();
    const url = new URL(request.url());
    const { pathname: path } = url;
    if (path === assetPath) {
      assetRequested.resolve();
      await holdAsset.promise;
    }
    if (path === meshPath) {
      await holdMesh.promise;
      if (!mobile) {
        const lease = Number(url.searchParams.get("review_fixture_lease"));
        meshReads.push(lease);
        if (lease < minimumLease) return route.fulfill({ status: 403 });
        url.searchParams.delete("review_fixture_lease");
      }
    }
    if (path === originalMeshPath && captureHold) {
      captureRequested.resolve();
      await captureHold.promise;
    }
    if (
      attempts[0]?.status === 409 &&
      request.method() === "GET" &&
      path.startsWith(`${projectPath}/`)
    )
      await holdStaleRefresh.promise;
    if (request.method() === "GET" && path.endsWith("/scene-diff"))
      proposalReads.push(path);
    const expire =
      failReadback && request.method() === "GET" && path === diffPath(pin);
    if (expire) {
      failReadback = false;
      editorHeaders = {};
    }
    if (request.method() !== "GET") {
      if (captureDir && !capturePending) {
        unexpectedWrites.push([request.method(), path]);
        return route.abort("failed");
      } else if (
        request.method() === "DELETE" &&
        path === pinPath(conflictPin)
      ) {
        deletes.push(path);
      } else if (request.method() === "POST" && path === applyPath) {
        attempts.push({
          etag: request.headers()["if-match"],
          body: request.postDataJSON(),
        });
        if (side && stale) {
          heldApply.resolve();
          await releaseApply.promise;
        }
        if (stale) {
          stale = false;
          const changed = await send(
            "PATCH",
            `${scenePath}/${model}`,
            { name: "Renamed independently" },
            etag,
          );
          assert.equal(changed.status, 200);
          interveningEtag = changed.headers.get("ETag");
        } else if (dropRequest) {
          dropRequest = false;
          return route.abort("failed");
        }
      } else {
        unexpectedWrites.push([request.method(), path]);
        return route.abort("failed");
      }
    }
    const response = await route.fetch({
      url: `${backend}${path}${url.search}`,
      headers: {
        ...request.headers(),
        // A held request may outlive the disposable server's idle socket.
        // Use a fresh upstream connection instead of retrying a mutation.
        connection: "close",
        ...(authenticated ? editorHeaders : {}),
      },
      maxRetries: 0,
    });
    if (expire) assert.equal(response.status(), 401);
    if (preflight && request.method() === "GET" && path === diffPath(pin)) {
      assert.equal(response.status(), 200);
      const { arrived, release } = preflight;
      preflight = undefined;
      arrived.resolve();
      await release.promise;
    }
    if (path === applyPath) {
      attempts.at(-1).status = response.status();
      if (applyResponse) {
        const { arrived, release } = applyResponse;
        applyResponse = undefined;
        arrived.resolve();
        await release.promise;
      }
      if (dropResponse) {
        dropResponse = false;
        failReadback = true;
        assert.equal(response.status(), 200);
        return route.abort("failed");
      }
    }
    if (response.headers()["content-type"]?.startsWith("application/json")) {
      let body = await response.text();
      if (!mobile && path === meshAssetPath && response.ok()) {
        const metadata = JSON.parse(body);
        const file = metadata.files.find(
          ({ id }) => id === metadata.primary_file_id,
        );
        const leaseUrl = new URL(file.download_url, backend);
        assert.equal(leaseUrl.pathname, meshPath);
        leaseUrl.searchParams.set("review_fixture_lease", issuedLease);
        file.download_url = leaseUrl.href;
        body = JSON.stringify(metadata);
      }
      return route.fulfill({
        response,
        body: body.replaceAll(`${backend}/`, "/"),
      });
    }
    return route.fulfill({ response });
  };
  await page.route(`${origin}/api/v1/**`, (route) => proxy(route, true));
  const query = new URLSearchParams({ project, model, mesh: meshId, renderer });
  const url = `${origin}/scripts/scene-review-fixture/http.html?${query}`;
  const frame = () => page.evaluate(() => window.readReviewFrame());
  const expectFrame = (x, other, conflict, options) =>
    page.waitForFunction(
      ({ x, other, conflict, otherModel, conflictModel }) => {
        const observed = window.readReviewFrame?.();
        return (
          observed?.x === x &&
          observed.ids.includes(otherModel) === other &&
          observed.ids.includes(conflictModel) === conflict
        );
      },
      { x, other, conflict, otherModel, conflictModel },
      options,
    );
  const interact = (locator) => (mobile ? locator.tap() : locator.click());
  const button = (name) => page.getByRole("button", { name, exact: true });
  const primary = button("Open comment: Review this cube");
  const primaryDot = primary.locator("[data-comment-conflict]");
  const other = button("Open comment: Unrelated pin");
  const conflicted = button("Open comment: Conflicted pin");
  const dot = conflicted.locator("[data-comment-conflict]");
  const before = button("Before");
  const after = button("After");
  const apply = button("Apply changes");
  const retry = button("Retry refresh");
  const close = button(mobile ? "Close" : "Close comment");
  const ready = () => page.locator("button:enabled").and(apply).waitFor();
  const assertNoModal = async () => {
    // The existing mobile comment sheet is a nonmodal dialog, not a prompt.
    const dialog = page
      .getByRole("dialog")
      .and(page.locator(":not(.mobile-point-sheet)"));
    assert.equal(
      await page.getByRole("alertdialog").or(dialog).count(),
      0,
      "Apply changes must dispatch directly without opening a dialog",
    );
  };
  const save = async ({ key, rapid } = {}) => {
    await ready();
    if (rapid) {
      await apply.evaluate((button) => {
        // After the React root sees the trusted click but in the same event
        // turn, repeat the native activation before waiting for a render.
        function repeat(event) {
          if (!event.isTrusted || !button.contains(event.target)) return;
          document.removeEventListener("click", repeat);
          button.click();
          button.click();
        }
        document.addEventListener("click", repeat);
      });
    }
    if (key) {
      await apply.focus();
      await page.keyboard.press(key);
    } else await interact(apply);
    await assertNoModal();
  };
  const read = (path) => send("GET", path);

  await page.goto(url, { waitUntil: "commit", timeout: 90000 });
  await page.bringToFront();
  await expectFrame(0, false, false, { timeout: 45000 });
  await page.waitForFunction(() => window.readReviewFrame().meshReady);
  const canvas = await page.locator("canvas").elementHandle();
  assert.equal((await frame()).backend, renderer);
  // Discovery starts without any thread being opened. Unresolved Library metadata prevents publishing a pair.
  await assetRequested.promise;
  assert.equal(await before.count(), 0);
  assert.deepEqual(proposalReads, []);
  if (side) {
    await interact(primary);
    await close.waitFor();
    assert.equal(await before.isDisabled(), true);
    assert.equal(await apply.count(), 0);
    await interact(close);
    assert.deepEqual(attempts, []);
  }
  holdAsset.resolve();
  await expectFrame(1.4, true, false);
  if (side) {
    await verifyComparison({
      page,
      browser,
      layout,
      mobile,
      side,
      renderer,
      captureDir,
      capturePending,
      captureTheme,
      primary,
      primaryDot,
      other,
      before,
      after,
      apply,
      assertNoModal,
      canvas,
      interact,
      ready,
      save,
      frame,
      expectFrame,
      read,
      scenePath,
      diffPath,
      pin,
      model,
      etag,
      revision,
      proposalReads,
      attempts,
      deletes,
      unexpectedWrites,
      errors,
      holdMesh,
      heldApply,
      releaseApply,
      holdStaleRefresh,
      readInterveningEtag: () => interveningEtag,
      holdApplyResponse: () =>
        (applyResponse = {
          arrived: Promise.withResolvers(),
          release: Promise.withResolvers(),
        }),
      holdPreflight: () =>
        (preflight = {
          arrived: Promise.withResolvers(),
          release: Promise.withResolvers(),
        }),
    });
    return;
  }
  await dot.waitFor();
  assert.equal(await before.count(), 0);

  // Keep the regressions independent so a stale pose cannot mask an early
  // pixel copy or a missing surface handler.
  const problems = [];
  async function check(name, run) {
    try {
      await run();
      console.log(`${layout}: ${name} passed`);
    } catch (error) {
      problems.push(`${name}: ${error.message}`);
    }
  }
  if (!mobile) {
    const requestPixels = () =>
      page.evaluate(() => {
        window.captureOutcome = null;
        window.copiedScene = null;
        const prototype = CanvasRenderingContext2D.prototype;
        const draw = prototype.drawImage;
        prototype.drawImage = function (source, ...args) {
          if (source === document.querySelector("canvas"))
            window.copiedScene = window.readReviewFrame();
          return draw.apply(this, [source, ...args]);
        };
        void window.editor
          .capture()
          .then(
            ({ png }) => {
              window.captureOutcome = png.startsWith("data:image/png;base64,")
                ? "png"
                : "invalid";
            },
            ({ message }) => {
              window.captureOutcome = message;
            },
          )
          .finally(() => {
            prototype.drawImage = draw;
          });
      });
    await check("default After advances viewport metadata", async () => {
      const observed = await page.evaluate(async () => {
        const editor = window.editor;
        const start = await editor.ready();
        const saved = editor.getCamera();
        try {
          editor.setCamera({
            ...saved,
            position: [1, 2, 5],
            target: [0, 0, 0],
          });
          const next = await editor.waitForFrame();
          return { start, next, visible: window.readReviewFrame() };
        } finally {
          editor.setCamera(saved);
        }
      });
      assert.equal(observed.visible.x, 1.4);
      assert.ok(observed.next.sequence > observed.start.sequence);
      assert.notDeepEqual(
        observed.next.sceneView.view_matrix,
        observed.start.sceneView.view_matrix,
      );
      assert.deepEqual(
        observed.next.sceneView.view_matrix,
        observed.visible.viewMatrix,
      );
    });
    await check("canonical capture waits for its own GLB", async () => {
      holdMesh.resolve();
      await page.waitForFunction(() => window.readReviewFrame().meshReady);
      captureHold = Promise.withResolvers();
      captureRequested = Promise.withResolvers();
      try {
        await requestPixels();
        await Promise.race([
          captureRequested.promise,
          page.waitForFunction(() => window.captureOutcome !== null),
        ]);
        await page.evaluate(async () => {
          for (let frame = 0; frame < 5; frame++)
            await new Promise(requestAnimationFrame);
        });
        assert.deepEqual(
          await page.evaluate(() => ({
            outcome: window.captureOutcome,
            x: window.readReviewFrame().x,
            meshReady: window.readReviewFrame().meshReady,
          })),
          { outcome: null, x: 0, meshReady: false },
          "must not copy the unloaded canonical frame",
        );
      } finally {
        captureHold.resolve();
        captureHold = undefined;
      }
      await page.waitForFunction(() => window.captureOutcome !== null);
      assert.equal(await page.evaluate(() => window.captureOutcome), "png");
      const copied = await page.evaluate(() => window.copiedScene);
      assert.equal(copied.x, 0);
      assert.equal(copied.meshReady, true);
      assert.equal(copied.ids.includes(otherModel), false);
      await expectFrame(1.4, true, false);
    });
    await check(
      "a missing canonical frame times out and restores After",
      async () => {
        captureHold = Promise.withResolvers();
        captureRequested = Promise.withResolvers();
        try {
          await requestPixels();
          await Promise.race([
            captureRequested.promise,
            page.waitForFunction(() => window.captureOutcome !== null),
          ]);
          await page.waitForFunction(
            () => window.captureOutcome !== null,
            undefined,
            { timeout: 8000 },
          );
          assert.deepEqual(
            await page.evaluate(() => ({
              outcome: window.captureOutcome,
              copied: window.copiedScene,
            })),
            { outcome: "Could not capture the scene frame.", copied: null },
          );
          await expectFrame(1.4, true, false);
        } finally {
          captureHold.resolve();
          captureHold = undefined;
        }
      },
    );
    await check(
      "untouched placement remains transformable; replaced placement is fenced",
      async () => {
        await page.evaluate(
          ({ untouched, meshId }) => {
            const editor = window.editor;
            let unsafe;
            window.selectReviewObject(meshId);
            try {
              unsafe = editor.beginTransform(meshId);
            } catch (error) {
              if (!String(error).includes("visible, loaded geometry"))
                throw error;
            }
            if (unsafe) {
              unsafe.cancel();
              throw new Error("Replacement geometry entered a canonical edit");
            }
            window.selectReviewObject(untouched);
            try {
              const draft = editor.beginTransform(untouched);
              draft.preview({ position: [3.2, 0, 0] });
              draft.cancel();
            } finally {
              window.selectReviewObject(null);
            }
          },
          { untouched, meshId },
        );
        await expectFrame(1.4, true, false);
      },
    );
  } else {
    await check(
      "touch long-press still picks the reindexed untouched cube",
      async () => {
        const saved = await page.evaluate(async () => {
          const editor = window.editor;
          const saved = editor.getCamera();
          editor.setCamera({
            ...saved,
            position: [3, 0, 6],
            target: [3, 0, 0],
          });
          await editor.waitForFrame();
          return saved;
        });
        const viewport = await canvas.boundingBox();
        const session = await page.context().newCDPSession(page);
        try {
          await session.send("Input.dispatchTouchEvent", {
            type: "touchStart",
            touchPoints: [
              {
                x: viewport.x + viewport.width / 2,
                y: viewport.y + viewport.height / 2,
              },
            ],
          });
          await page
            .getByRole("dialog")
            .getByRole("textbox")
            .waitFor({ timeout: 2500 });
          assert.deepEqual(
            await page.evaluate(() => {
              const point = window.readReviewMobilePoint();
              return [point?.kind, point?.modelId];
            }),
            ["surface", untouched],
          );
        } finally {
          await session.send("Input.dispatchTouchEvent", {
            type: "touchEnd",
            touchPoints: [],
          });
          await session.detach();
          if (await close.count()) await interact(close);
          await page.evaluate((pose) => window.editor.setCamera(pose), saved);
        }
      },
    );
  }
  assert.deepEqual(problems, []);

  if (mobile) await interact(primary);
  else {
    await primary.focus();
    await primary.press("Enter");
  }
  await before.waitFor();
  await apply.waitFor();
  const comparison = page.getByRole("group", { name: "Scene comparison" });
  const sheet = page.getByRole("dialog", { name: "Comment pin" });
  const timeline = page.locator("[data-project-timeline]");
  await page
    .getByRole("slider", { name: "Playback position" })
    .waitFor({ state: "attached" });
  if (mobile) await sheet.waitFor();
  const checkGeometry = async () => {
    if (mobile) {
      // Measure the settled dock, not the sheet sliding in from below the
      // viewport or the old comparison position before ResizeObserver fires.
      await page.waitForFunction(() => {
        const sheet = document.querySelector(".mobile-point-sheet");
        const controls = document.querySelector(
          '[aria-label="Scene comparison"]',
        );
        const timeline = document.querySelector("[data-project-timeline]");
        if (!sheet || !controls || !timeline) return false;
        const dock = sheet.getBoundingClientRect();
        const gap =
          Math.min(dock.top, timeline.getBoundingClientRect().top) -
          controls.getBoundingClientRect().bottom;
        return (
          Math.abs(dock.bottom - document.documentElement.clientHeight) < 1 &&
          Math.abs(gap - 12) < 1
        );
      });
    }
    assert.equal(await comparison.count(), 1);
    assert.equal(
      await comparison.evaluate((el) => !!el.closest("[role=dialog]")),
      false,
    );
    const bounds = await comparison.boundingBox();
    const track = await timeline.boundingBox();
    const view = await canvas.boundingBox();
    const sheetBounds = mobile ? await sheet.boundingBox() : null;
    assert.ok(track.height > 0);
    assert.ok(
      Math.abs(bounds.x + bounds.width / 2 - (view.x + view.width / 2)) <= 1,
    );
    assert.ok(
      bounds.y + bounds.height + 8 <= track.y,
      JSON.stringify({ bounds, track }),
    );
    if (mobile) {
      assert.ok(sheetBounds);
      assert.ok(
        bounds.y + bounds.height + 8 <= sheetBounds.y,
        JSON.stringify({ bounds, sheetBounds }),
      );
    }
    for (const control of [before, after]) {
      assert.equal(
        await control.evaluate((el) => {
          const { x, y, width, height } = el.getBoundingClientRect();
          return el.contains(
            document.elementFromPoint(x + width / 2, y + height / 2),
          );
        }),
        true,
      );
    }
    console.log(
      `${layout}: comparison=${JSON.stringify(bounds)}; timeline=${JSON.stringify(track)}; sheet=${JSON.stringify(sheetBounds)}`,
    );
  };
  await checkGeometry();
  if (mobile) {
    await page.setViewportSize({ width: 393, height: 620 });
    await checkGeometry();
    await page.setViewportSize({ width: 393, height: 852 });
    await checkGeometry();
  }
  assert.equal(await after.getAttribute("aria-pressed"), "true");
  if (mobile) assert.equal((await frame()).meshReady, false);
  holdMesh.resolve();
  await ready();
  if (!mobile) {
    async function renew(lease) {
      issuedLease = lease;
      let readLease = false;
      const observed = page.waitForResponse((response) => {
        const path = new URL(response.url()).pathname;
        if (path === meshAssetPath) readLease = true;
        return readLease && path === discovery;
      });
      await page.evaluate(() => window.refreshReviewPins());
      assert.equal(await (await observed).finished(), null);
      await page.evaluate(() => new Promise(requestAnimationFrame));
    }
    const remount = () =>
      page.evaluate(async () => {
        await window.editor.capture();
      });
    const beforeRenewal = [...meshReads];
    assert.ok(beforeRenewal.length > 0);
    assert.ok(beforeRenewal.every((lease) => lease === 1));
    await renew(2);
    await ready();
    await assertNoModal();
    assert.deepEqual(meshReads, beforeRenewal);
    minimumLease = 2;
    const restored = page.waitForRequest(
      (request) => new URL(request.url()).pathname === meshPath,
    );
    await remount();
    assert.equal(
      new URL((await restored).url()).searchParams.get("review_fixture_lease"),
      "2",
    );
    await ready();
    assert.deepEqual(meshReads.slice(beforeRenewal.length), [2]);

    minimumLease = 3;
    await remount();
    await primaryDot.waitFor();
    assert.equal(await apply.isDisabled(), true);
    const failed = [...meshReads];
    assert.equal(failed.at(-1), 2);
    await renew(2);
    assert.deepEqual(meshReads, failed);
    await renew(3);
    await ready();
    await page.waitForFunction(() => window.readReviewFrame().meshReady);
    await primaryDot.waitFor({ state: "detached" });
    assert.deepEqual(meshReads.slice(failed.length), [3]);
    assert.deepEqual(attempts, []);
    assert.deepEqual(unexpectedWrites, []);
    minimumLease = 0;
    console.log(
      "desktop: same-file lease renewal kept Apply eligible, used the fresh URL on remount, and recovered from a 403 via pin invalidation with zero writes",
    );
  }
  const afterImage = await canvas.screenshot();
  const camera = (await frame()).camera;
  if (mobile) await interact(before);
  else {
    await before.focus();
    await before.press("Enter");
    assert.equal(
      await before.evaluate((el) => el === document.activeElement),
      true,
    );
  }
  await expectFrame(0, true, false);
  assert.equal(await apply.isEnabled(), true);
  assert.deepEqual((await frame()).camera, camera);
  assert.notDeepEqual(await canvas.screenshot(), afterImage);
  await interact(after);
  await expectFrame(1.4, true, false);
  assert.equal(
    await canvas.evaluate((el) => el === document.querySelector("canvas")),
    true,
  );
  await interact(before);
  await expectFrame(0, true, false);
  await interact(close);
  await expectFrame(1.4, true, false);
  await interact(other);
  await interact(before);
  await expectFrame(1.4, false, false);
  await interact(close);
  await expectFrame(1.4, true, false);
  await interact(conflicted);
  await page.getByText(/^Conflict: Operation 2/i).waitFor();
  assert.equal(await before.isDisabled(), true);
  assert.equal(await apply.isDisabled(), true);
  await interact(close);
  assert.deepEqual(attempts, []);
  assert.deepEqual(deletes, []);
  assert.deepEqual(unexpectedWrites, []);
  const canonical = await read(scenePath);
  assert.equal(canonical.headers.get("etag"), etag);
  assert.deepEqual(
    (await canonical.json()).map(({ id, position }) => [id, position]),
    [
      [removed, [0, 0, 0]],
      [model, [0, 0, 0]],
      [meshId, [-2, 0, 0]],
      [untouched, [3, 0, 0]],
    ],
  );
  assert.equal((await (await read(diffPath(pin))).json()).state, "draft");

  // Proposal-only replacement at the same scene revision: real read refresh,
  // no arbitrary canonical rewrite and no permanently sticky conflict marker.
  const replaced = await send("PUT", diffPath(conflictPin), {
    revision: conflictDraft,
    operations: [prefix],
  });
  assert.equal(replaced.status, 200);
  assert.equal((await read(scenePath)).headers.get("etag"), etag);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expectFrame(1.4, true, true);
  await dot.waitFor({ state: "detached" });
  await interact(primary);
  await save();
  if (mobile) {
    await page.waitForFunction(() => window.readReviewSession() === null);
    await retry.waitFor({ state: "hidden" });
    assert.deepEqual(attempts, [{ etag, body: { revision }, status: 200 }]);
    assert.equal((await (await read(diffPath(pin))).json()).state, "applied");
    const restored = process.env.CP_REVIEW_HTTP_RESTORED_TOKEN;
    assert.ok(restored && restored !== token);
    const readsBeforeRetry = proposalReads.length;
    editorHeaders = { Authorization: `Bearer ${restored}` };
    await page.evaluate(() => window.refreshReviewSession());
    await retry.waitFor();
    assert.equal(proposalReads.length, readsBeforeRetry);
    await interact(retry);
    await page.getByText("Scene proposal applied.", { exact: true }).waitFor();
    assert.equal(proposalReads.length, readsBeforeRetry + 1);
  } else {
    const rejected = page
      .getByRole("alert")
      .filter({ hasText: /Conflict:.*not applied/i });
    await rejected.waitFor();
    await primaryDot.waitFor({ state: "attached" });
    assert.equal(await apply.isDisabled(), true);
    assert.deepEqual(attempts, [{ etag, body: { revision }, status: 409 }]);
    assert.equal(
      (await (await read(scenePath)).json()).find(({ id }) => id === model)
        .position[0],
      0,
    );
    holdStaleRefresh.resolve();
    await page.waitForFunction(
      (tag) => window.readReviewFrame().revision === Number(tag.slice(1, -1)),
      interveningEtag,
    );
    await ready();
    await primaryDot.waitFor({ state: "detached" });
    assert.equal(await rejected.count(), 0);
    assert.deepEqual(attempts, [{ etag, body: { revision }, status: 409 }]);
    console.log(
      "desktop: real 409 prompt and red dot present for the rejected pair, clear on eligible refresh with no additional POST",
    );
    await save();
    await retry.waitFor();
    assert.deepEqual(attempts.at(-1), {
      etag: interveningEtag,
      body: { revision },
    });
    await interact(retry);
    await retry.waitFor();
    assert.equal(attempts.length, 2);
    assert.equal(await apply.isDisabled(), true);
    const changed = await send(
      "PATCH",
      `${scenePath}/${model}`,
      { name: "Renamed after the dropped request" },
      interveningEtag,
    );
    assert.equal(changed.status, 200);
    interveningEtag = changed.headers.get("ETag");
    await interact(retry);
    await page
      .getByText("The proposal was not applied. Start a fresh review.", {
        exact: true,
      })
      .waitFor();
    assert.equal(attempts.length, 2);
    await save();
    await page.getByText("Scene proposal applied.", { exact: true }).waitFor();
  }
  assert.equal(attempts.length, mobile ? 1 : 3);
  assert.deepEqual(attempts.at(-1), {
    etag: interveningEtag,
    body: { revision },
    status: 200,
  });
  await primary.waitFor({ state: "detached" });
  // Close the original sheet if the applied pin was intentionally retained as selected.
  if (await close.isVisible()) await interact(close);
  await interact(conflicted);
  const remove = button(mobile ? "Delete comment pin" : "Delete comment");
  await interact(remove);
  if (mobile)
    await interact(
      page
        .getByRole("alertdialog")
        .getByRole("button", { name: "Delete comment pin" }),
    );
  await conflicted.waitFor({ state: "detached" });
  await expectFrame(1.4, true, false);
  assert.deepEqual(deletes, [pinPath(conflictPin)]);
  assert.equal((await read(diffPath(conflictPin))).status, 404);
  assert.equal((await (await read(diffPath(otherPin))).json()).state, "draft");
  await page.reload({ waitUntil: "commit" });
  await expectFrame(1.4, true, false);
  assert.equal(await primary.count(), 0);
  assert.equal(await conflicted.count(), 0);
  assert.deepEqual(unexpectedWrites, []);
  assert.deepEqual(errors, []);
  if (!mobile) {
    const guest = await browser.newPage({
      viewport: { width: 1100, height: 680 },
    });
    const privateReads = [];
    await guest.route(`${origin}/api/v1/**`, (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === discovery || path.endsWith("/scene-diff"))
        privateReads.push(path);
      return proxy(route, false);
    });
    await guest.goto(url, { waitUntil: "commit" });
    await guest
      .getByRole("button", { name: "Open comment: Unrelated pin" })
      .click();
    await guest
      .locator("aside")
      .getByText("Unrelated pin", { exact: true })
      .waitFor();
    assert.equal(
      await guest.getByRole("group", { name: "Scene comparison" }).count(),
      0,
    );
    assert.equal(
      await guest.getByRole("button", { name: "Delete comment" }).count(),
      0,
    );
    assert.equal(
      await guest.getByRole("button", { name: "Apply changes" }).count(),
      0,
    );
    assert.equal(
      (await guest.evaluate(() => window.readReviewFrame())).ids.includes(
        otherModel,
      ),
      false,
    );
    assert.deepEqual(privateReads, []);
  }
  console.log(
    `${layout}/${renderer}: composed default, exact pin toggles, skipped conflict and recovery, one committed Apply, pending deletion and reload`,
  );
}

try {
  await run();
} finally {
  holdAsset.resolve();
  holdMesh.resolve();
  holdStaleRefresh.resolve();
  releaseApply.resolve();
  for (const context of browser?.contexts() ?? []) {
    for (const page of context.pages())
      await page.unrouteAll({ behavior: "ignoreErrors" });
  }
  await browser?.close();
  await server.close();
}
