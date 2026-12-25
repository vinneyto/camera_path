import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import tailwind from "@tailwindcss/postcss";
import { chromium } from "playwright";
import { createServer } from "vite";

assert.equal(process.env.CP_TEST_PROPOSAL_BROWSER, "1");
const { backend, project, model, other, pin, owner, layout } = JSON.parse(
  process.env.CP_TEST_PROPOSAL_CONFIG,
);
assert.equal(new URL(backend).hostname, "127.0.0.1");
const captureDir = process.env.CP_TEST_PROPOSAL_CAPTURE;
const previewOnly = process.env.CP_TEST_PROPOSAL_PREVIEW_ONLY === "1";
assert.ok(!captureDir || previewOnly, "Capture session must not Apply");
const token = process.env.CP_TEST_PROPOSAL_TOKEN;
const restoredToken = process.env.CP_TEST_PROPOSAL_RESTORED_TOKEN;
const projectPath = `/api/v1/projects/${project}`;
const threadPath = `${projectPath}/comment-pins/${pin}/thread`;
const scenePath = `${projectPath}/scene-objects`;
const versionsPath = `${threadPath}/scene-proposals`;
const eventPath = `${projectPath}/comment-events`;
const root = new URL("../", import.meta.url);
const tsconfig = JSON.parse(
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
      ...Object.entries(tsconfig.compilerOptions.paths)
        .sort(([a], [b]) => b.length - a.length)
        .map(([key, [path]]) => ({
          find: new RegExp(`^${key.replace(/\*/g, "(.*)")}$`),
          replacement: fileURLToPath(new URL(path.replace(/\*/g, "$1"), root)),
        })),
    ],
  },
  server: {
    host: "127.0.0.1",
    port: 0,
    watch: null,
    hmr: false,
    proxy: {
      [`^${eventPath}$`]: {
        target: backend,
        ws: true,
        changeOrigin: true,
        rewriteWsOrigin: true,
      },
    },
  },
});

let editorToken = token;
function call(path, options = {}) {
  const { headers, ...rest } = options;
  return fetch(`${backend}${path}`, {
    ...rest,
    headers: { Authorization: `Bearer ${token}`, ...headers },
  });
}
async function scene() {
  const response = await call(scenePath);
  assert.equal(response.status, 200);
  return { etag: response.headers.get("ETag"), objects: await response.json() };
}
async function tool(step, body = {}) {
  const result = await call(`/__fixture/tool/${step}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Test-Driver": process.env.CP_TEST_PROPOSAL_DRIVER,
    },
    body: JSON.stringify(body),
  });
  assert.equal(result.status, 200, `fixture stage ${step}`);
  return result.json();
}
const publish = (object_id, x) =>
  tool("publish", {
    summary: "Untrusted raw model argument",
    operations: [
      { op: "update_model", object_id, changes: { position: [x, 0, 0] } },
    ],
  });

const mobile = layout === "mobile";
const attempts = [];
const errors = [];
const openRoutes = new Set();
const receivedEvents = [];
let socket;
let connected = 0;
let allowReconnect;
let denyReceipt = false;
let failHistory = false;
let failSceneBeforeApply = false;
let browser;
let closing = false;

try {
  await server.listen();
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await chromium.launch({
    executablePath: process.env.CP_EDITOR_CHROMIUM_PATH,
    args: ["--enable-unsafe-swiftshader", "--use-angle=swiftshader"],
  });
  const page = await browser.newPage({
    viewport: mobile
      ? { width: 393, height: 852 }
      : { width: 1280, height: 900 },
    hasTouch: mobile,
    isMobile: mobile,
    deviceScaleFactor: 1,
  });
  page.setDefaultTimeout(25000);
  page.on("pageerror", (error) => {
    errors.push(error.message);
    console.error(error.message);
  });
  await page.context().addCookies([
    {
      name: "camera-path-session",
      value: token,
      url: origin,
      httpOnly: true,
    },
  ]);
  await page.routeWebSocket(
    `ws://${new URL(origin).host}${eventPath}`,
    async (browserSocket) => {
      if (allowReconnect) await allowReconnect.promise;
      if (closing) return;
      socket = browserSocket;
      const upstream = browserSocket.connectToServer();
      connected++;
      upstream.onMessage((data) => {
        receivedEvents.push(JSON.parse(data));
        browserSocket.send(data);
      });
    },
  );
  await page.route(`${origin}/api/v1/**`, (route) => {
    const task = forward(route);
    openRoutes.add(task);
    return task.finally(() => openRoutes.delete(task));
  });
  async function forward(route) {
    if (closing) return route.abort();
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();
    const credentials = editorToken
      ? { Authorization: `Bearer ${editorToken}` }
      : {};
    if (method === "GET") {
      if (failHistory && path === versionsPath)
        return route.fulfill({
          status: 503,
          json: { detail: "Fixture interrupted proposal history" },
        });
      if (denyReceipt && path === attempts[0]?.path.slice(0, -"/apply".length))
        return route.fulfill({
          status: 503,
          json: { detail: "Fixture held receipt read" },
        });
      const upstream = await fetch(`${backend}${path}${url.search}`, {
        headers: credentials,
      });
      return route.fulfill({
        status: upstream.status,
        headers: Object.fromEntries(upstream.headers),
        body: Buffer.from(await upstream.arrayBuffer()),
      });
    }
    assert.equal(method, "POST", `unexpected browser write: ${method} ${path}`);
    assert.equal(previewOnly, false, `blocked write to ${path} during capture`);
    assert.match(path, new RegExp(`^${versionsPath}/[^/]+/apply$`));
    assert.equal(request.headers()["if-match"], undefined);
    const session = await fetch(`${backend}/api/v1/auth/session`, {
      headers: credentials,
    });
    assert.equal(session.status, 200);
    assert.equal(
      request.headers()["x-camera-path-comment-session"],
      (await session.json()).session_id,
    );
    const attempt = { path, payload: request.postDataJSON() };
    attempts.push(attempt);
    if (failSceneBeforeApply) {
      failSceneBeforeApply = false;
      const before = await scene();
      const drift = await call(`${scenePath}/${other}`, {
        method: "PATCH",
        headers: {
          "If-Match": before.etag,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ position: [3, 0, 0] }),
      });
      assert.equal(drift.status, 200);
      attempt.drift = await scene();
    }
    const upstream = await fetch(`${backend}${path}`, {
      method,
      headers: { ...credentials, "Content-Type": "application/json" },
      body: request.postData(),
    });
    attempt.status = upstream.status;
    if (attempts.length === 1) {
      // The exact receipt is committed, but neither the browser acknowledgement
      // nor the first independent read is delivered. Recovery must be GET-only.
      assert.equal(upstream.status, 200);
      denyReceipt = true;
      return route.abort();
    }
    return route.fulfill({
      status: upstream.status,
      headers: Object.fromEntries(upstream.headers),
      body: Buffer.from(await upstream.arrayBuffer()),
    });
  }
  const button = (name) => page.getByRole("button", { name, exact: true });
  const click = (name) => (mobile ? button(name).tap() : button(name).click());
  const waitText = (text) => page.getByText(text, { exact: true }).waitFor();
  const frame = (x, expectedVersion = null, ready = false) =>
    page.waitForFunction(
      ({ x, expectedVersion, ready }) => {
        const seen = window.readReviewFrame?.();
        return (
          seen?.x === x &&
          (seen.version ?? null) === expectedVersion &&
          (!ready || seen.exactFrameReady)
        );
      },
      { x, expectedVersion, ready },
    );
  const capture = async (label) => {
    if (captureDir)
      await page.screenshot({
        path: join(captureDir, `${layout}-${label}.png`),
        animations: "disabled",
      });
  };
  const open = "Open comment: Could we move the coral cube?";
  await page.goto(
    `${origin}/scripts/scene-review-fixture/http.html?${new URLSearchParams({ project, model, secondary: other, conversation: "1" })}`,
    { waitUntil: "commit" },
  );
  await frame(0);
  const canvas = await page.locator("canvas").elementHandle();
  await click("Open comment: Ordinary note");
  await waitText("Waiting for an agent.");
  assert.equal(await page.locator("[data-tool-state]").count(), 0);
  assert.equal(await button("Select v1").count(), 0);
  await click(mobile ? "Close" : "Close comment");
  await click(open);
  if (mobile)
    await button("Edit comment: Could we move the coral cube?").waitFor();
  else await waitText("Could we move the coral cube?");
  await tool("claim", { owner });
  const before = await scene();
  const failed = await tool("begin", { tool: "create_proposal" });
  await page
    .locator('[data-tool-state="started"]')
    .getByText("Preparing proposal")
    .waitFor();
  await tool("end", { success: false });
  await page
    .locator('[data-tool-state="failed"]')
    .getByText("Proposal was not published")
    .waitFor();
  const reading = await tool("begin", { tool: "read_scene" });
  await page
    .locator('[data-tool-state="started"]')
    .getByText("Inspecting scene")
    .waitFor();
  await capture("activity-in-progress");
  await tool("end", { success: true });
  await page
    .locator('[data-tool-state="succeeded"]')
    .getByText("Inspected scene")
    .waitFor();
  assert.ok(
    receivedEvents.some(
      (event) =>
        event.message_id === failed.marker && event.action === "updated",
    ),
  );
  assert.ok(
    receivedEvents.some(
      (event) =>
        event.message_id === reading.marker && event.action === "created",
    ),
  );

  const v1 = await publish(model, -1);
  await frame(-1, v1.version_id, true);
  await tool("finish", { reply: "I prepared a move for the coral cube." });
  await waitText("I prepared a move for the coral cube.");
  await revise("Keep the coral cube and move the blue cube instead.");
  const v2 = await publish(other, 1);
  await tool("finish");
  await frame(0, v2.version_id, true);
  assert.equal(
    await page.evaluate(() => window.readReviewFrame().secondaryX),
    1,
  );
  await waitText("Previewing v2 · not saved");
  assert.equal(await button("Select v2").getAttribute("aria-pressed"), "true");
  await capture("latest-v2");
  await click("Close preview");
  await frame(0);
  // The intent can retire before Three receives the canonical placement props.
  await page.waitForFunction(() => window.readReviewFrame().secondaryX === 2);
  await click("Select v1");
  await frame(-1, v1.version_id, true);
  assert.equal(
    await page.evaluate(() => window.readReviewFrame().secondaryX),
    2,
  );
  await capture("historical-v1");
  await click("Before");
  await frame(0, v1.version_id);
  assert.equal(await button("Apply v1").isDisabled(), true);
  await click("After");
  await frame(-1, v1.version_id, true);

  // Fail a real reconnect refresh with cached versions still mounted. A
  // successful Retry returns the same token, version and scene revision.
  await click("Follow latest");
  await frame(0, v2.version_id, true);
  const beforeRetry = await scene();
  const history = await call(versionsPath);
  assert.equal(history.status, 200);
  failHistory = true;
  await socket.close({ code: 1012 });
  await waitText("Could not refresh proposal history.");
  await frame(0, v2.version_id, true);
  assert.equal(await button("Apply v2").isDisabled(), true);
  if (mobile) {
    // Let renderer eligibility return while the history error still blocks
    // startup. Do not select any card: v2 is the default latest.
    await page.evaluate(() => window.setFixtureReviewAvailable(false));
    await waitText("v2 selected · preview not active");
    await page.evaluate(() => window.setFixtureReviewAvailable(true));
  } else {
    await click("Select v1");
  }
  const expected = mobile ? v2 : v1;
  await waitText(`v${expected.number} selected · preview not active`);
  assert.equal(
    await button(`Select v${expected.number}`).getAttribute("aria-pressed"),
    "true",
  );
  failHistory = false;
  const retryResponse = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === versionsPath &&
      response.request().method() === "GET" &&
      response.status() === 200,
  );
  await click("Retry");
  const retry = await retryResponse;
  assert.deepEqual(await retry.json(), await history.json());
  await page.getByText("Could not refresh proposal history.").waitFor({
    state: "hidden",
  });
  await waitText(`Previewing v${expected.number} · not saved`);
  await frame(mobile ? 0 : -1, expected.version_id, true);
  assert.deepEqual(attempts, []);
  assert.deepEqual(await scene(), beforeRetry);
  if (mobile) {
    await click("Select v1");
    await frame(-1, v1.version_id, true);
  }

  allowReconnect = Promise.withResolvers();
  const lastConnection = connected;
  await socket.close({ code: 1012 });
  await revise("One more option: move the coral cube to the right.");
  const v3 = await publish(model, 1);
  await tool("finish");
  // No event replay is needed: the next real socket open rereads both resources.
  allowReconnect.resolve();
  await button("Select v3").waitFor();
  assert.ok(connected > lastConnection);
  assert.equal(await button("Select v1").getAttribute("aria-pressed"), "true");
  await frame(-1, v1.version_id, true);
  assert.equal(
    await canvas.evaluate((node) => node === document.querySelector("canvas")),
    true,
  );
  assert.deepEqual((await scene()).objects, before.objects);
  assert.deepEqual(attempts, []);
  assert.equal(await page.getByText("Untrusted raw model argument").count(), 0);

  // Scope reset does not carry an explicit history choice into a fresh session.
  editorToken = undefined;
  await page.context().clearCookies();
  await page.evaluate(() => window.refreshReviewSession());
  await frame(0);
  assert.equal(await button("Select v1").count(), 0);
  editorToken = restoredToken;
  await page.context().addCookies([
    {
      name: "camera-path-session",
      value: restoredToken,
      url: origin,
      httpOnly: true,
    },
  ]);
  await page.evaluate(() => window.refreshReviewSession());
  if (!(await button("Select v3").count())) {
    const close = button(mobile ? "Close" : "Close comment");
    if (await close.count()) await click(mobile ? "Close" : "Close comment");
    await click(open);
  }
  await frame(1, v3.version_id, true);
  assert.equal(await button("Select v3").getAttribute("aria-pressed"), "true");
  await click("Select v1");
  await frame(-1, v1.version_id, true);
  if (!previewOnly) await verifyApply();
  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify({
      layout,
      versions: [v1.version_id, v2.version_id, v3.version_id],
      connected,
      historyRetryVersion: expected.number,
      previewWriteCount: 0,
      successfulApplyCount: attempts.filter(({ status }) => status === 200)
        .length,
      attemptStatuses: attempts.map(({ status }) => status),
      renderer: (await page.evaluate(() => window.readReviewFrame())).backend,
    }),
  );

  async function verifyApply() {
    const beforeApply = await scene();

    await button("Apply v1").evaluate((apply) => {
      document.addEventListener(
        "click",
        (event) => {
          if (event.isTrusted && apply.contains(event.target)) {
            apply.click();
            apply.click();
          }
        },
        { once: true },
      );
    });
    await click("Apply v1");
    await button("Retry refresh").waitFor();
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].path, `${versionsPath}/${v1.version_id}/apply`);
    const receipt = await call(`${versionsPath}/${v1.version_id}`).then((res) =>
      res.json(),
    );
    assert.equal(receipt.version.state, "applied");
    assert.equal(
      receipt.version.receipt.applied_scene_revision,
      Number(beforeApply.etag.slice(1, -1)) + 1,
    );
    denyReceipt = false;
    await click("Retry refresh");
    await waitText("Scene proposal applied.");
    await waitText("v1 was applied.");
    assert.equal(attempts.length, 1);

    await click("Select v2");
    await frame(-1, v2.version_id, true);
    failSceneBeforeApply = true;
    await click("Apply v2");
    await waitText("Conflict: v2 no longer matches the saved scene.");
    assert.equal(
      await button("Select v2").getAttribute("aria-pressed"),
      "true",
    );
    assert.equal(await button("Apply v3").count(), 0);
    assert.equal(attempts[1].path, `${versionsPath}/${v2.version_id}/apply`);
    assert.deepEqual(await scene(), attempts[1].drift);
    assert.deepEqual(
      attempts.map(({ status }) => status),
      [200, 409],
    );
  }

  async function revise(text) {
    const saved = await call(threadPath, {
      method: "POST",
      headers: {
        "If-Match": (await scene()).etag,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ text, client_message_id: crypto.randomUUID() }),
    });
    assert.equal(saved.status, 201);
    await tool("claim", { owner: (await saved.json()).message.id });
  }
} finally {
  closing = true;
  allowReconnect?.resolve();
  await Promise.allSettled([...openRoutes]);
  await browser?.close();
  await server.close();
}
