import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { setTimeout as deadline } from "node:timers/promises";
import tailwind from "@tailwindcss/postcss";
import { chromium } from "playwright";
import { createServer } from "vite";

assert.equal(process.env.CP_TEST_REVIEW_HTTP, "1");
const config = JSON.parse(process.env.CP_REVIEW_HTTP_CONFIG);
const {
  project,
  pin,
  otherPin,
  model,
  asset,
  meshPath,
  backend,
  etag,
  revision,
  layout,
} = config;
const backendOrigin = new URL(backend);
assert.equal(backendOrigin.hostname, "127.0.0.1");
const token = process.env.CP_REVIEW_HTTP_TOKEN;
assert.ok(token);
const headers = { Authorization: `Bearer ${token}` };
let editorHeaders = headers;
const projectPath = `/api/v1/projects/${project}`;
const scenePath = `${projectPath}/scene-objects`;
const diffPath = `${projectPath}/comment-pins/${pin}/thread/scene-diff`;
const otherDiff = `${projectPath}/comment-pins/${otherPin}/thread/scene-diff`;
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
let browser;
const hold = Promise.withResolvers();
const assetRead = Promise.withResolvers();
const meshRead = Promise.withResolvers();
const releaseMesh = Promise.withResolvers();
let holdAsset = true;
const attempts = [];
const unexpectedWrites = [];
let dropReceipt = layout === "mobile";
let injectStale = layout === "desktop";
let interveningEtag;
let failReadback = false;
let proposalReads = 0;
const mobile = layout === "mobile";

async function waitForRead(read, label) {
  const timer = new AbortController();
  try {
    await Promise.race([
      read.promise,
      deadline(25_000, undefined, { signal: timer.signal }).then(() => {
        throw new Error(`Browser never requested ${label}`);
      }),
    ]);
  } finally {
    timer.abort();
  }
}

try {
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
  page.setDefaultTimeout(25000);
  const errors = [];
  page.on("pageerror", (error) => {
    errors.push(error.message);
    console.error(error.message);
  });
  const proxy = async (route, authenticated) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    if (path === diffPath && request.method() === "GET") proposalReads++;
    if (path === `/api/v1/library/${asset}` && holdAsset) {
      assetRead.resolve();
      await hold.promise;
    }
    if (path === meshPath) {
      meshRead.resolve();
      await releaseMesh.promise;
    }
    const expire = path === diffPath && failReadback;
    if (expire) {
      failReadback = false;
      editorHeaders = {};
    }
    if (request.method() !== "GET") {
      if (path !== `${diffPath}/apply`) {
        unexpectedWrites.push([request.method(), path]);
        return route.abort("failed");
      }
      attempts.push({
        etag: request.headers()["if-match"],
        body: request.postDataJSON(),
      });
      if (injectStale) {
        injectStale = false;
        const changed = await fetch(`${backend}${scenePath}/${model}`, {
          method: "PATCH",
          headers: {
            ...headers,
            "If-Match": etag,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ name: "Renamed independently" }),
        });
        assert.equal(changed.status, 200);
        interveningEtag = changed.headers.get("ETag");
      } else if (!mobile && attempts.length === 2) {
        // The browser loses the request itself, not a committed response.
        return route.abort("failed");
      }
    }
    const response = await route.fetch({
      url: `${backend}${path}${url.search}`,
      headers: {
        ...request.headers(),
        ...(authenticated ? editorHeaders : {}),
      },
      maxRetries: 0,
    });
    if (expire) assert.equal(response.status(), 401);
    if (path === `${diffPath}/apply`) {
      attempts.at(-1).status = response.status();
      if (dropReceipt) {
        dropReceipt = false;
        failReadback = true;
        assert.equal(response.status(), 200);
        return route.abort("failed");
      }
    }
    if (response.headers()["content-type"]?.startsWith("application/json")) {
      const body = await response.text();
      return route.fulfill({
        response,
        body: body.replaceAll(`${backend}/`, "/"),
      });
    }
    return route.fulfill({ response });
  };
  await page.route(`${origin}/api/v1/**`, (route) => proxy(route, true));
  const query = new URLSearchParams({ project, model, renderer });
  const url = `${origin}/scripts/scene-review-fixture/http.html?${query}`;
  await page.goto(url, { waitUntil: "commit", timeout: 90000 });
  await page.bringToFront();
  const frame = () => page.evaluate(() => window.readReviewFrame());
  const canvas = await page.locator("canvas").elementHandle();
  const open = page.getByRole("button", {
    name: "Open comment: Review this cube",
  });
  const other = page.getByRole("button", {
    name: "Open comment: Unrelated pin",
  });
  const interact = (locator) => (mobile ? locator.tap() : locator.click());
  const launch = page.getByRole("button", { name: "Review scene proposal" });
  const apply = page.getByRole("button", { name: "Apply", exact: true });
  const before = page.getByRole("button", { name: "Before", exact: true });
  const after = page.getByRole("button", { name: "After", exact: true });
  const confirm = page.getByRole("button", { name: "Apply reviewed changes" });
  const waitUntilApplicable = () =>
    page.waitForFunction(() =>
      [...document.querySelectorAll("button")].some(
        (button) => button.textContent.trim() === "Apply" && !button.disabled,
      ),
    );
  if (!mobile) {
    await interact(other);
    await interact(launch);
    await page.getByText(/opaque RGB 2:1 panorama PNG/).waitFor();
    assert.equal(await apply.count(), 0);
    assert.deepEqual(attempts, []);
    await page.getByRole("button", { name: "Close comment" }).click();
  }
  await interact(open);
  await launch.waitFor();
  await page.waitForFunction(() => window.readReviewFrame?.().x === 0);
  assert.equal((await frame()).backend, renderer);
  if (!mobile) {
    await page.waitForFunction(
      () => window.editor?.getStatus().state === "ready",
    );
    const composer = page.getByRole("textbox", { name: "Comment message" });
    await composer.fill("Keep this ordinary reply");
    const reviewButton = await launch.elementHandle();
    const queued = await composer.evaluate(async (input, button) => {
      const editor = window.editor;
      const waiter = editor.waitForFrame().then(
        () => false,
        () => true,
      );
      input.form.requestSubmit();
      button.click();
      const goneAtIntent = window.editor === undefined;
      window.finishReviewInSameTurn();
      return {
        goneAtIntent,
        freshHandle: window.editor !== editor,
        retiredWaiter: await waiter,
      };
    }, reviewButton);
    assert.deepEqual(queued, {
      goneAtIntent: true,
      freshHandle: true,
      retiredWaiter: true,
    });
    assert.equal(await composer.inputValue(), "Keep this ordinary reply");
    await page.evaluate(() => {
      window.retainedEditor = window.editor;
    });
  }
  const baseline = await frame();
  const beforeImage = await canvas.screenshot();
  await interact(launch);
  await waitForRead(assetRead, "review asset metadata");
  await page.getByText("Preparing review…").waitFor();
  assert.equal(await apply.count(), 0);
  assert.equal((await frame()).x, 0);
  assert.deepEqual(attempts, []);
  if (!mobile) {
    const composer = page.getByRole("textbox", { name: "Comment message" });
    const results = await composer.evaluate(async (input) => {
      const editor = window.retainedEditor;
      input.form.requestSubmit();
      const outcomes = await Promise.allSettled(
        [
          () => editor.resetCamera(),
          () => editor.pick({ x: 0, y: 0 }),
          () => editor.selectAt({ x: 0, y: 0 }),
          () => editor.clearSelection(),
          () => editor.openCommentDraft({ position: [0, 0, 0] }),
          () => editor.beginPlacement("unused"),
          () => editor.beginTransform("unused"),
          () => editor.beginAnchorPlacement("unused"),
          () => editor.capture(),
        ].map((call) => Promise.resolve().then(call)),
      );
      return [
        window.editor === undefined,
        outcomes.every(
          (result) =>
            result.status === "rejected" &&
            /no longer active/.test(result.reason.message),
        ),
      ];
    });
    assert.deepEqual(results, [true, true]);
    assert.equal(await composer.inputValue(), "Keep this ordinary reply");
  }
  holdAsset = false;
  hold.resolve();
  await waitForRead(meshRead, "review mesh bytes");
  await apply.waitFor();
  assert.equal(await apply.isDisabled(), true);
  assert.deepEqual(attempts, []);
  releaseMesh.resolve();
  await waitUntilApplicable();
  assert.equal((await frame()).x, 1.4);
  assert.equal((await frame()).revision, +etag.slice(1, -1));
  assert.deepEqual((await frame()).target, baseline.target);
  assert.deepEqual((await frame()).camera, baseline.camera);
  assert.equal(
    await canvas.evaluate((el) => el === document.querySelector("canvas")),
    true,
  );
  assert.notDeepEqual(await canvas.screenshot(), beforeImage);
  await interact(before);
  await page.waitForFunction(() => window.readReviewFrame().x === 0);
  assert.equal(await apply.isDisabled(), true);
  await interact(after);
  await waitUntilApplicable();
  assert.equal((await frame()).x, 1.4);
  const read = async (path) => fetch(`${backend}${path}`, { headers });
  assert.equal((await read(scenePath)).headers.get("etag"), etag);
  assert.equal((await (await read(scenePath)).json())[0].position[0], 0);
  assert.equal((await (await read(diffPath)).json()).state, "draft");
  assert.equal((await (await read(otherDiff)).json()).state, "draft");
  assert.deepEqual(attempts, []);
  await interact(apply);
  await confirm.waitFor();
  const initiatingEditor = await page.evaluate(() =>
    window.readReviewSession(),
  );
  assert.deepEqual(attempts, []);
  await interact(confirm);
  if (!mobile) {
    await page.getByText(/not applied.*fresh review/i).waitFor();
    assert.deepEqual(attempts, [{ etag, body: { revision }, status: 409 }]);
    assert.equal((await (await read(diffPath)).json()).state, "draft");
    assert.equal((await (await read(scenePath)).json())[0].position[0], 0);
    await interact(launch);
    await waitUntilApplicable();
    await interact(apply);
    await interact(confirm);
    await page.getByText(/Apply could not be verified/).waitFor();
    assert.deepEqual(attempts.at(-1), {
      etag: interveningEtag,
      body: { revision },
    });
    assert.equal(await launch.isDisabled(), true);

    const changed = await fetch(`${backend}${scenePath}/${model}`, {
      method: "PATCH",
      headers: {
        ...headers,
        "If-Match": interveningEtag,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: "Renamed after the dropped request" }),
    });
    assert.equal(changed.status, 200);
    const newerEtag = changed.headers.get("ETag");
    assert.ok(+newerEtag.slice(1, -1) > +interveningEtag.slice(1, -1));
    interveningEtag = newerEtag;
    assert.equal((await read(scenePath)).headers.get("ETag"), interveningEtag);
    assert.equal((await (await read(scenePath)).json())[0].position[0], 0);
    const draft = await (await read(diffPath)).json();
    assert.equal(draft.state, "draft");
    assert.equal(draft.revision, revision);
    assert.equal(draft.receipt, null);

    const retry = page.getByRole("button", { name: "Retry refresh" });
    const reads = Promise.all(
      [scenePath, diffPath].map((path) =>
        page.waitForResponse(
          (response) =>
            new URL(response.url()).pathname === path &&
            response.request().method() === "GET" &&
            response.status() === 200,
        ),
      ),
    );
    await retry.click();
    await reads;
    await page.getByText(/not applied.*fresh review/i).waitFor();
    assert.equal(await retry.count(), 0);
    assert.equal(attempts.length, 2);
    assert.equal(await launch.isEnabled(), true);
    await page.getByRole("button", { name: "Close comment" }).click();
    await interact(other);
    await interact(launch);
    await page.getByText(/opaque RGB 2:1 panorama PNG/).waitFor();
    await page.getByRole("button", { name: "Close comment" }).click();

    await interact(open);
    await interact(launch);
    await waitUntilApplicable();
    assert.equal((await frame()).revision, +interveningEtag.slice(1, -1));
    await interact(apply);
    assert.equal(attempts.length, 2);
    await interact(confirm);
  } else {
    await page.waitForFunction(() => window.readReviewSession() === null);
    const retry = page.getByRole("button", { name: "Retry refresh" });
    await retry.waitFor({ state: "hidden" });
    assert.deepEqual(attempts, [{ etag, body: { revision }, status: 200 }]);
    const exact = await (await read(diffPath)).json();
    assert.equal(exact.state, "applied");
    const readsBeforeRetry = proposalReads;
    const restored = process.env.CP_REVIEW_HTTP_RESTORED_TOKEN;
    assert.ok(
      restored && restored !== token,
      "Expected a separate editor session",
    );
    editorHeaders = { Authorization: `Bearer ${restored}` };
    await page.evaluate(() => window.refreshReviewSession());
    assert.deepEqual(
      await page.evaluate(() => window.readReviewSession()),
      initiatingEditor,
    );
    await retry.waitFor();
    assert.equal(
      proposalReads,
      readsBeforeRetry,
      "No automatic receipt recovery",
    );
    const freshScene = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === scenePath &&
        response.request().method() === "GET" &&
        response.status() === 200,
    );
    await interact(retry);
    await freshScene;
    await page.getByText("Scene proposal applied.", { exact: true }).waitFor();
    assert.equal(proposalReads, readsBeforeRetry + 1);
    assert.equal(
      await canvas.evaluate((el) => el === document.querySelector("canvas")),
      true,
      "Recovery did not remount the viewport",
    );
  }
  await page.getByText("Scene proposal applied.", { exact: true }).waitFor();
  assert.equal(attempts.length, mobile ? 1 : 3);
  assert.deepEqual(attempts.at(-1), {
    etag: mobile ? etag : interveningEtag,
    body: { revision },
    status: 200,
  });
  await open.waitFor({ state: "detached" });
  await other.waitFor();
  await page.waitForFunction(() => window.readReviewFrame().x === 1.4);
  if (mobile) {
    await interact(other);
    await launch.waitFor();
    assert.equal(await launch.isEnabled(), true);
  }
  assert.deepEqual(unexpectedWrites, []);
  assert.deepEqual(errors, []);
  if (!mobile) {
    await page.unrouteAll({ behavior: "wait" });
    await page.close();
    const guest = await browser.newPage({
      viewport: { width: 1100, height: 680 },
    });
    const privateReads = [];
    await guest.route(`${origin}/api/v1/**`, (route) => {
      if (new URL(route.request().url()).pathname.endsWith("/scene-diff"))
        privateReads.push(route.request().url());
      return proxy(route, false);
    });
    await guest.goto(url, { waitUntil: "commit" });
    await guest.bringToFront();
    await guest
      .getByRole("button", { name: "Open comment: Unrelated pin" })
      .click();
    await guest
      .locator("aside")
      .getByText("Unrelated pin", { exact: true })
      .waitFor();
    assert.equal(
      await guest
        .getByRole("button", { name: "Review scene proposal" })
        .count(),
      0,
    );
    assert.deepEqual(privateReads, []);
  }
  console.log(
    `${layout}/${renderer}: same rendered canvas Before/After, exact confirmation pair, ${mobile ? "lost response followed by 401 and same-editor restoration, then GET-only recovery" : "stale 409 and dropped request resolved by GET-only refresh before explicit fresh Apply"}, and one committed Apply`,
  );
} finally {
  hold.resolve();
  releaseMesh.resolve();
  // Don't mask a test failure with route callbacks racing browser teardown.
  for (const context of browser?.contexts() ?? []) {
    for (const page of context.pages())
      await page.unrouteAll({ behavior: "ignoreErrors" });
  }
  await browser?.close();
  await server.close();
}
