import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import tailwind from "@tailwindcss/postcss";
import { chromium } from "playwright";
import { createServer } from "vite";

assert.equal(process.env.CP_TEST_PROPOSAL_BROWSER, "1");
const {
  backend,
  project,
  model,
  other,
  pin,
  owner,
  layout,
  scenario,
  neighbor,
  conflict,
  child,
  plain,
  plainOwner,
  third,
} = JSON.parse(process.env.CP_TEST_PROPOSAL_CONFIG);
assert.equal(new URL(backend).hostname, "127.0.0.1");
const captureDir = process.env.CP_TEST_PROPOSAL_CAPTURE;
const receiptDir = process.env.CP_TEST_PROPOSAL_RECEIPTS;
const recoveryCase = scenario !== "standard";
const previewOnly = process.env.CP_TEST_PROPOSAL_PREVIEW_ONLY === "1";
assert.ok(!captureDir || previewOnly, "Capture session must not Apply");
const token = process.env.CP_TEST_PROPOSAL_TOKEN;
const restoredToken = process.env.CP_TEST_PROPOSAL_RESTORED_TOKEN;
const projectPath = `/api/v1/projects/${project}`;
const threadPath = `${projectPath}/comment-pins/${pin}/thread`;
const scenePath = `${projectPath}/scene-objects`;
const versionsPath = `${threadPath}/scene-proposals`;
const neighborDiff = `${projectPath}/comment-pins/${neighbor}/thread/scene-diff`;
const conflictDiff = `${projectPath}/comment-pins/${conflict}/thread/scene-diff`;
const independentPath = `${projectPath}/comment-pins/${plain}/thread/scene-proposals`;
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
const browser404s = [];
const errors = [];
const openRoutes = new Set();
const receivedEvents = [];
let socket;
let connected = 0;
let allowReconnect;
let denyReceipt = false;
let historyFailure;
let failSceneBeforeApply = false;
let independentVersion;
let browser;
let closing = false;

try {
  const sessions = new Map(
    await Promise.all(
      [token, restoredToken].map(async (bearer) => {
        const response = await call("/api/v1/auth/session", {
          headers: { Authorization: `Bearer ${bearer}` },
        });
        assert.equal(response.status, 200);
        return [bearer, (await response.json()).session_id];
      }),
    ),
  );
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
      if (
        /(?:^|\/)thread\/scene-proposals(?:\/[^/]+)?$/.test(path) &&
        editorToken
      )
        assert.equal(
          request.headers()["x-camera-path-comment-session"],
          sessions.get(editorToken),
          `version GET is scoped to the initiating editor: ${path}`,
        );
      if (historyFailure && path === versionsPath)
        return route.fulfill({
          status: historyFailure,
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
      if (upstream.status === 404 && path.startsWith(`${versionsPath}/`))
        browser404s.push(path);
      return route.fulfill({
        status: upstream.status,
        headers: Object.fromEntries(upstream.headers),
        body: Buffer.from(await upstream.arrayBuffer()),
      });
    }
    assert.equal(method, "POST", `unexpected browser write: ${method} ${path}`);
    assert.equal(previewOnly, false, `blocked write to ${path} during capture`);
    const manual = recoveryCase && path === `${neighborDiff}/apply`;
    if (manual) {
      assert.equal(request.headers()["if-match"], (await scene()).etag);
      assert.deepEqual(request.postDataJSON(), { revision: 1 });
    } else {
      assert.ok(
        new RegExp(`^${versionsPath}/[^/]+/apply$`).test(path) ||
          path === `${independentPath}/${independentVersion?.version_id}/apply`,
        path,
      );
      assert.equal(request.headers()["if-match"], undefined);
      assert.deepEqual(Object.keys(request.postDataJSON()), ["review_token"]);
    }
    const session = await fetch(`${backend}/api/v1/auth/session`, {
      headers: credentials,
    });
    assert.equal(session.status, 200);
    const { session_id: sessionId } = await session.json();
    assert.equal(
      request.headers()["x-camera-path-comment-session"],
      manual ? undefined : sessionId,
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
      headers: {
        ...credentials,
        "Content-Type": "application/json",
        ...(manual && { "If-Match": request.headers()["if-match"] }),
      },
      body: request.postData(),
    });
    attempt.status = upstream.status;
    if (recoveryCase && attempts.length === 1) {
      assert.equal(upstream.status, 200);
      const exactPath = path.slice(0, -"/apply".length);
      attempt.receipt = await upstream.clone().json();
      const exact = await call(exactPath);
      assert.equal(exact.status, 200);
      assert.deepEqual((await exact.json()).version.receipt, attempt.receipt);
      const committed = await scene();
      assert.equal(
        committed.objects.find(({ id }) => id === model).position[0],
        3,
      );
      assert.equal(
        committed.objects.find(({ id }) => id === other).position[0],
        2,
      );
      assert.equal(
        committed.objects.find(({ id }) => id === child).parent_id,
        model,
      );
      assert.deepEqual(
        committed.objects.find(({ id }) => id === child).position,
        [1, 1, 0],
      );
      const deleted = await call(`${projectPath}/comment-pins/${pin}`, {
        method: "DELETE",
        headers: { "If-Match": committed.etag },
      });
      assert.equal(deleted.status, 204);
      const edit = await call(`${scenePath}/${model}`, {
        method: "PATCH",
        headers: {
          "If-Match": (await scene()).etag,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ position: [7, 0, 0] }),
      });
      assert.equal(edit.status, 200);
      attempt.laterEtag = edit.headers.get("ETag");
      assert.ok(
        Number(attempt.laterEtag.slice(1, -1)) >
          attempt.receipt.applied_scene_revision,
      );
      attempt.exactAfterDelete = (await call(exactPath)).status;
      assert.equal(attempt.exactAfterDelete, 404);
      if (scenario === "lost") return route.abort();
    }
    if (!recoveryCase && attempts.length === 1) {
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
    `${origin}/scripts/scene-review-fixture/http.html?${new URLSearchParams({ project, model, secondary: other, conversation: "1", ...(recoveryCase && { handoff: "1" }) })}`,
    { waitUntil: "commit" },
  );
  if (recoveryCase)
    await page.waitForFunction(
      () => window.readReviewFrame?.()?.ids.length > 0,
    );
  else await frame(0);
  if (recoveryCase && captureDir) {
    // Keep x=0 through x=5 inside the unobstructed canvas on both sides.
    await page.evaluate(async () => {
      await window.editor.ready();
      window.editor.setCamera({
        ...window.editor.getCamera(),
        position: [1.7, 5, 12.5],
        target: [1.7, 0, 0],
        fov: 45,
        zoom: 1,
      });
      await window.editor.waitForFrame();
    });
  }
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
  const reading = await tool("begin", { tool: "query_scene_objects" });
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

  const firstX = recoveryCase ? 3 : -1;
  const v1 = await publish(model, firstX);
  await frame(firstX, v1.version_id, true);
  await tool("finish", { reply: "I prepared a move for the coral cube." });
  await waitText("I prepared a move for the coral cube.");
  await revise("Keep the coral cube and move the blue cube instead.");
  const v2 = await publish(other, 1);
  await tool("finish");
  if (recoveryCase)
    await page.waitForFunction(
      (id) =>
        window.readReviewFrame?.()?.version === id &&
        window.readReviewFrame().exactFrameReady,
      v2.version_id,
    );
  else await frame(0, v2.version_id, true);
  assert.equal(
    await page.evaluate(() => window.readReviewFrame().secondaryX),
    1,
  );
  await waitText("Previewing v2 · not saved");
  assert.equal(await button("Select v2").getAttribute("aria-pressed"), "true");
  if (recoveryCase) {
    await verifyRecovery();
  } else {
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
    historyFailure = 503;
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
    historyFailure = undefined;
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

    // Unlike a transient refresh failure, 401 hides cached version cards and
    // retires their preview. It must not sign this editor out or dispatch Apply.
    historyFailure = 401;
    await socket.close({ code: 1012 });
    await waitText("Could not refresh proposal history.");
    await frame(0);
    assert.equal(await button("Select v1").count(), 0);
    assert.equal(await button("Apply v1").count(), 0);
    historyFailure = undefined;
    await click("Retry");
    await frame(-1, v1.version_id, true);
    assert.deepEqual(attempts, []);
    assert.deepEqual(await scene(), beforeRetry);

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
    assert.equal(
      await button("Select v1").getAttribute("aria-pressed"),
      "true",
    );
    await frame(-1, v1.version_id, true);
    assert.equal(
      await canvas.evaluate(
        (node) => node === document.querySelector("canvas"),
      ),
      true,
    );
    assert.deepEqual((await scene()).objects, before.objects);
    assert.deepEqual(attempts, []);
    assert.equal(
      await page.getByText("Untrusted raw model argument").count(),
      0,
    );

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
    assert.equal(
      await button("Select v3").getAttribute("aria-pressed"),
      "true",
    );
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
  }

  async function verifyRecovery() {
    const sceneStart = await scene();
    const ownDraft = await call(`${threadPath}/scene-diff`).then((res) =>
      res.json(),
    );
    const exactPath = `${versionsPath}/${v1.version_id}`;
    const exactBefore = (await call(exactPath).then((res) => res.json()))
      .version;
    await click("Select v1");
    const compare = (x, after) =>
      page.waitForFunction(
        ({ x, after, version, model, other, child }) => {
          const frame = window.readReviewFrame?.();
          return (
            frame?.version === version &&
            frame.x === x &&
            frame.secondaryX === 5 &&
            frame.visibleModels.some(
              ({ id, meshCount }) => id === model && meshCount > 0,
            ) &&
            frame.visibleModels.some(
              ({ id, meshCount }) => id === other && meshCount > 0,
            ) &&
            frame.visibleModels.some(
              (entry) =>
                entry.id === child && entry.x === x + 1 && entry.meshCount > 0,
            ) &&
            (!after || frame.exactFrameReady)
          );
        },
        { x, after, version: v1.version_id, model, other, child },
      );
    await compare(3, true);
    await capture("composed-historical-after");
    await click("Before");
    await compare(0, false);
    assert.equal(await button("Apply v1").isDisabled(), true);
    await capture("composed-historical-before");
    await click("After");
    await compare(3, true);
    assert.equal(
      await canvas.evaluate(
        (node) => node === document.querySelector("canvas"),
      ),
      true,
    );
    assert.deepEqual(await scene(), sceneStart);
    assert.deepEqual(
      await call(`${threadPath}/scene-diff`).then((res) => res.json()),
      ownDraft,
    );
    assert.equal(ownDraft.operations[0].changes.position[0], 8);
    assert.deepEqual(attempts, []);
    if (!previewOnly) {
      await fireApplyV1();
      if (scenario === "acknowledged") {
        await waitText("Scene proposal applied.");
        assert.equal(await button("Retry refresh").count(), 0);
        await page.waitForFunction(
          (etag) => window.readFixtureCanonical()?.etag === etag,
          attempts[0].laterEtag,
        );
        assert.equal(
          (
            await page.evaluate(() => window.readFixtureCanonical())
          ).objects.find(({ id }) => id === model).position[0],
          7,
        );
      } else {
        const uncertain =
          "Apply could not be verified. Refresh its status without applying again.";
        await waitText(uncertain);
        assert.equal(
          await page
            .getByText("Scene proposal applied.", { exact: true })
            .count(),
          0,
        );
        const missing = page.waitForResponse(
          (response) =>
            new URL(response.url()).pathname === exactPath &&
            response.status() === 404,
        );
        await click("Retry refresh");
        await missing;
        await waitText(uncertain);
        assert.equal(attempts.length, 1);
        await click("Open comment: Move the blue cube");
        await click("Apply changes");
        await waitText("Scene proposal applied.");
        await waitText(uncertain);
        assert.equal(
          (await call(neighborDiff).then((res) => res.json())).state,
          "applied",
        );
        await tool("claim", { owner: plainOwner });
        independentVersion = await publish(third, -3);
        await tool("finish");
        await revise(
          "Try a second placement for the green cube.",
          `${projectPath}/comment-pins/${plain}/thread`,
        );
        const independentLatest = await publish(third, -4);
        await tool("finish");
        await click("Open comment: Ordinary note");
        await page.waitForFunction(
          (id) =>
            window.readReviewFrame?.()?.version === id &&
            window.readReviewFrame().exactFrameReady,
          independentLatest.version_id,
        );
        await click("Select v1");
        await page.waitForFunction(
          (id) =>
            window.readReviewFrame?.()?.version === id &&
            window.readReviewFrame().exactFrameReady,
          independentVersion.version_id,
        );
        const independent = (
          await call(
            `${independentPath}/${independentVersion.version_id}`,
          ).then((res) => res.json())
        ).version;
        await click("Apply v1");
        await waitText("Scene proposal applied.");
        await waitText(uncertain);
        assert.deepEqual(
          attempts
            .slice(1)
            .map(({ path, status, payload }) => ({ path, status, payload })),
          [
            {
              path: `${neighborDiff}/apply`,
              status: 200,
              payload: { revision: 1 },
            },
            {
              path: `${independentPath}/${independentVersion.version_id}/apply`,
              status: 200,
              payload: { review_token: independent.review_token },
            },
          ],
        );
        assert.ok(browser404s.filter((path) => path === exactPath).length >= 2);
      }
      assert.equal(
        attempts.filter(({ path }) => path === `${exactPath}/apply`).length,
        1,
      );
      assert.deepEqual(attempts[0].payload, {
        review_token: exactBefore.review_token,
      });
      assert.equal(
        (await call(conflictDiff).then((res) => res.json())).state,
        "draft",
      );
    }
    assert.deepEqual(errors, []);
    const result = {
      layout,
      scenario,
      previewOnly,
      composition: {
        before: [0, 5],
        after: [3, 5],
        childWorldX: { before: 1, after: 4 },
      },
      attempts: attempts.map(
        ({ path, status, receipt, laterEtag, exactAfterDelete }) => ({
          path,
          status,
          receipt,
          laterEtag,
          exactAfterDelete,
        }),
      ),
      browser404s,
    };
    if (receiptDir)
      await writeFile(
        join(receiptDir, `${scenario}${previewOnly ? "-preview" : ""}.json`),
        JSON.stringify(result, null, 2),
      );
    console.log(JSON.stringify(result));
  }

  async function fireApplyV1() {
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
  }

  async function verifyApply() {
    const beforeApply = await scene();
    await fireApplyV1();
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
    // The parked readback belongs to this editor, not the credential that
    // dispatched the POST. On a replacement session it remains GET-only.
    editorToken = undefined;
    await page.context().clearCookies();
    await page.evaluate(() => window.refreshReviewSession());
    assert.equal(await button("Retry refresh").count(), 0);
    editorToken = token;
    await page.context().addCookies([
      {
        name: "camera-path-session",
        value: token,
        url: origin,
        httpOnly: true,
      },
    ]);
    await page.evaluate(() => window.refreshReviewSession());
    denyReceipt = false;
    await button("Retry refresh").waitFor();
    await click("Retry refresh");
    await waitText("Scene proposal applied.");
    if (!(await button("Select v1").count())) {
      const close = button(mobile ? "Close" : "Close comment");
      if (await close.count()) await click(mobile ? "Close" : "Close comment");
      await click(open);
    }
    await click("Select v1");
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

  async function revise(text, path = threadPath) {
    const saved = await call(path, {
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
