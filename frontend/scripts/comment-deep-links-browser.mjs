import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright";

const cfg = JSON.parse(process.env.CP_COMMENT_DEEP_LINKS_CONFIG);
const base = `/projects/${cfg.project}`;
const api = `/api/v1${base}`;
const comment = (id) => `${base}/comment/${id}`;
const url = (path) => cfg.origin + path;
const assetPath = new URL(cfg.assetPath, cfg.origin).pathname;
const shots = [];
const receipts = [];
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM || undefined,
  args: [
    "--use-angle=swiftshader",
    "--enable-unsafe-swiftshader",
    "--disable-dev-shm-usage",
  ],
});
await mkdir(cfg.output, { recursive: true });

async function screenshot(page, file) {
  const png = await page.screenshot({
    path: join(cfg.output, file),
    animations: "disabled",
  });
  shots.push({
    file,
    width: png.readUInt32BE(16),
    height: png.readUInt32BE(20),
    sha256: createHash("sha256").update(png).digest("hex"),
    route: new URL(page.url()).pathname,
  });
}

async function openBrowser({ mobile = false, editor = false } = {}) {
  const context = await browser.newContext({
    viewport: mobile
      ? { width: 393, height: 852 }
      : { width: 1180, height: 800 },
    isMobile: mobile,
    hasTouch: mobile,
  });
  if (editor) {
    await context.addCookies([
      {
        name: "camera-path-session",
        value: process.env.CP_COMMENT_DEEP_LINKS_TOKEN,
        url: cfg.origin,
        httpOnly: true,
      },
    ]);
  }
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send("Network.enable");
  await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
  page.setDefaultTimeout(25_000);
  const requests = [],
    responses = [],
    errors = [];
  page.on("request", (r) =>
    requests.push({
      path: new URL(r.url()).pathname,
      method: r.method(),
      type: r.resourceType(),
      rsc: r.headers().rsc === "1",
    }),
  );
  page.on("response", (r) =>
    responses.push({ path: new URL(r.url()).pathname, status: r.status() }),
  );
  page.on("pageerror", (error) => errors.push(error.message));
  const named = (role, name) => page.getByRole(role, { name, exact: true });
  const marker = (pin) => named("button", `Open comment: ${pin.text}`);
  const press = (control) => (mobile ? control.tap() : control.click());
  const panel = mobile
    ? page.getByRole("dialog", { name: "Comment pin", exact: true })
    : page.locator("[data-comment-panel-side]");
  const history = panel.getByLabel("Comment history");
  const close = () =>
    press(
      panel.getByRole("button", {
        name: mobile ? "Close" : "Close comment",
        exact: true,
      }),
    );
  const historyLength = () => page.evaluate(() => window.history.length);
  async function thread(pin, path = comment(pin.id)) {
    await page.waitForURL(url(path));
    await history.getByText(pin.text).waitFor();
    await page.waitForFunction(
      (text) =>
        document
          .querySelector('[aria-label="Comment history"]')
          .innerText.includes(text),
      pin.text,
    );
    // The active desktop marker and the visible thread must agree. On touch the
    // existing sheet locks the background marker controls instead.
    if (!mobile)
      assert.equal(await marker(pin).getAttribute("aria-expanded"), "true");
    for (const other of [cfg.a, cfg.b, cfg.foreign].filter(
      ({ id }) => id !== pin.id,
    ))
      assert.equal(await history.getByText(other.text).count(), 0);
  }
  async function closed(path = base) {
    await page.waitForURL(url(path));
    await panel.waitFor({ state: "hidden" });
    assert.equal(
      await page
        .locator('button[data-scene-marker][aria-expanded="true"]')
        .count(),
      0,
    );
  }
  async function ready(projectId = cfg.project) {
    await page.waitForFunction(
      ({ projectId, editor }) =>
        window.editor?.projectId === projectId &&
        window.editor.getStatus().state === "ready" &&
        window.editor.getStatus().canEdit === editor,
      { projectId, editor },
    );
    const frame = await page.evaluate(() => window.editor.ready());
    assert.equal(frame.renderer, "webgl");
  }
  return {
    page,
    context,
    cdp,
    requests,
    responses,
    errors,
    named,
    marker,
    press,
    panel,
    close,
    historyLength,
    thread,
    closed,
    ready,
  };
}

async function loadedSubject(qa) {
  const response = qa.page.waitForResponse(
    (r) => new URL(r.url()).pathname === assetPath && r.status() === 200,
  );
  assert.equal((await qa.page.goto(url(base))).status(), 200);
  const asset = await response;
  assert.equal((await asset.body()).subarray(0, 4).toString(), "glTF");
  await qa.ready();
  await qa.marker(cfg.a).waitFor();
  await qa.marker(cfg.b).waitFor();
  const subject = await qa.page.evaluate(async (modelId) => {
    const narrow = matchMedia(
      "(width < 1024px) and (any-pointer: coarse)",
    ).matches;
    window.editor.setCamera({
      position: narrow ? [0, 1.8, 6.2] : [0, 1.65, 4.7],
      target: [0, 0.6, 0],
      fov: 40,
      zoom: 1,
      near: 0.1,
      far: 100,
    });
    await window.editor.waitForFrame();
    const canvas = document.querySelector("canvas");
    const { left, top, width, height } = canvas.getBoundingClientRect();
    // Find a pick on the actual GLB, not a grid hit or pin's HTML overlay.
    for (const offset of [-0.08, -0.02, 0.07]) {
      for (const widthOffset of [0, 0.03, -0.03]) {
        const x = width * (0.5 + widthOffset),
          y = height * (0.5 + offset);
        if (
          window.editor.pick({ x, y })?.id === modelId &&
          document.elementFromPoint(left + x, top + y) === canvas
        )
          return { x: left + x, y: top + y };
      }
    }
    return null;
  }, cfg.modelId);
  assert.ok(subject, "The normal WebGL scene has a visible/pickable saved GLB");
  await qa.page.evaluate(() => {
    const documentAtStart = document;
    const workspace = document
      .querySelector("[data-project-sidebar]")
      .closest("main");
    const canvas = workspace.querySelector("canvas");
    const gl = canvas.getContext("webgl2");
    const editor = window.editor;
    const pose = editor.getCamera();
    let removed = 0;
    new MutationObserver((records) => {
      for (const record of records)
        for (const node of record.removedNodes)
          if (node.contains(workspace) || node.contains(canvas)) removed++;
    }).observe(document, { subtree: true, childList: true });
    window.commentLinkProbe = () => ({
      document: document === documentAtStart,
      workspace:
        document.querySelector("[data-project-sidebar]").closest("main") ===
        workspace,
      canvas: document.querySelector("canvas") === canvas,
      gl:
        Boolean(gl) &&
        canvas.getContext("webgl2") === gl &&
        !gl.isContextLost(),
      editor: window.editor === editor,
      cameraPose:
        JSON.stringify(window.editor.getCamera()) === JSON.stringify(pose),
      removed,
    });
  });
  return subject;
}

async function historyLane(mobile) {
  const qa = await openBrowser({ mobile, editor: true });
  const { page, marker, press, thread, close, closed, historyLength, named } =
    qa;
  try {
    const subject = await loadedSubject(qa);
    const len = await historyLength();
    const before = qa.requests.length;
    const first = await page.evaluate(() => window.editor.ready());
    await screenshot(
      page,
      mobile ? "touch-project.png" : "desktop-project.png",
    );

    await press(marker(cfg.a));
    await thread(cfg.a);
    assert.equal(await historyLength(), len + 1);
    if (mobile) {
      assert.equal(await marker(cfg.b).isEnabled(), false);
      await screenshot(page, "touch-comment-a.png");
      await close();
      await closed();
      assert.equal(await historyLength(), len + 2);
    } else {
      await press(marker(cfg.a));
      await thread(cfg.a);
      assert.equal(await historyLength(), len + 1);
      await screenshot(page, "desktop-comment-a.png");
    }
    await press(marker(cfg.b));
    await thread(cfg.b);
    assert.equal(await historyLength(), len + (mobile ? 3 : 2));
    if (!mobile) await screenshot(page, "desktop-comment-b.png");
    await close();
    await closed();
    const finalLength = len + (mobile ? 4 : 3);
    assert.equal(await historyLength(), finalLength);

    const back = mobile ? [cfg.b, null, cfg.a, null] : [cfg.b, cfg.a, null];
    const forward = mobile ? [cfg.a, null, cfg.b, null] : [cfg.a, cfg.b, null];
    for (const [direction, steps] of [
      ["back", back],
      ["forward", forward],
    ]) {
      for (const pin of steps) {
        await (direction === "back" ? page.goBack() : page.goForward());
        try {
          if (pin) await thread(pin);
          else await closed();
        } catch (error) {
          console.error(
            JSON.stringify({
              direction,
              wanted: pin?.text,
              current: page.url(),
              historyLength: await historyLength(),
              panelText: await qa.panel.allTextContents(),
              recentFlight: qa.requests.filter((r) => r.rsc).slice(-8),
            }),
          );
          throw error;
        }
        assert.equal(await historyLength(), finalLength);
      }
    }

    if (mobile) {
      await qa.cdp.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        touchPoints: [subject],
      });
      await page
        .getByRole("dialog")
        .getByRole("textbox", { name: "Comment text", exact: true })
        .waitFor();
      assert.equal(await historyLength(), finalLength);
      assert.equal(page.url(), url(base));
      await qa.cdp.send("Input.dispatchTouchEvent", {
        type: "touchEnd",
        touchPoints: [],
      });
      await page
        .getByRole("dialog")
        .getByRole("button", { name: "Close", exact: true })
        .tap();
    } else {
      await page.mouse.move(subject.x, subject.y);
      await page.keyboard.down("Control");
      await page.mouse.click(subject.x, subject.y);
      await page.keyboard.up("Control");
      await named("heading", "New comment").waitFor();
      assert.equal(await historyLength(), finalLength);
      assert.equal(page.url(), url(base));
      await named("button", "Close comment").click();
    }
    await closed();
    const after = await page.evaluate(async () => ({
      frame: await window.editor.waitForFrame(),
      owner: window.commentLinkProbe(),
    }));
    assert.ok(after.frame.sequence > first.sequence);
    assert.deepEqual(after.owner, {
      document: true,
      workspace: true,
      canvas: true,
      gl: true,
      editor: true,
      cameraPose: true,
      removed: 0,
    });
    assert.equal(await historyLength(), finalLength);
    const newRequests = qa.requests.slice(before);
    const unexpected = newRequests.filter(
      (r) =>
        r.type === "document" ||
        r.path === assetPath ||
        (r.path.startsWith(api) &&
          !r.path.startsWith(`${api}/comment-pins`) &&
          !r.path.endsWith("comment-scene-diffs") &&
          // Anchor progress has its own existing background polling clock.
          r.path !== `${api}/generation-jobs`),
    );
    assert.deepEqual(
      unexpected,
      [],
      "No document, whole-project resources, or saved GLB requests during history navigation",
    );
    assert.equal(qa.requests.filter((r) => r.path === assetPath).length, 1);
    assert.equal(qa.requests.filter((r) => r.method !== "GET").length, 0);
    assert.ok(
      qa.responses.some(
        (r) =>
          r.path === `${api}/comment-pins/${cfg.a.id}/thread` &&
          r.status === 200,
      ),
    );
    assert.ok(
      newRequests.some((r) => r.rsc && r.path === comment(cfg.a.id)),
      "Next App Router Flight request (not a fixture history shim)",
    );
    assert.deepEqual(qa.errors, []);
    receipts.push({
      layout: mobile ? "Chromium touch emulation" : "Chromium desktop",
      authenticated: true,
      exactBack: back.map((pin) => pin?.id ?? null),
      exactForward: forward.map((pin) => pin?.id ?? null),
      historyIncrease: finalLength - len,
      savedAssetRequests: 1,
      projectAssetRefetches: 0,
      owner: after.owner,
      unsavedPlacementLeftUrlUnchanged: true,
    });
    console.log(JSON.stringify(receipts.at(-1)));
    if (!mobile) {
      assert.equal((await page.goto(url(comment(cfg.a.id)))).status(), 200);
      await qa.ready();
      await thread(cfg.a);
      assert.equal((await page.reload()).status(), 200);
      await qa.ready();
      await thread(cfg.a);
      await named("textbox", "Comment message").waitFor();
      await close();
      await closed();
      receipts.push({ editorDirectReloadAndClose: true });
      const agent = `${base}/agent-viewer`;
      assert.equal((await page.goto(url(agent))).status(), 200);
      await page.waitForFunction(() => !!window.scene);
      assert.equal(
        (await page.evaluate(() => window.scene.ready())).renderer,
        "webgl",
      );
      assert.equal(await page.locator("[data-project-sidebar]").count(), 0);
      assert.deepEqual(qa.errors, []);
      receipts.push({ ancillary: "authorized standalone agent-viewer" });
    }
  } finally {
    await qa.context.close();
  }
}

async function guestDirectLane() {
  const qa = await openBrowser();
  const { context, page, thread, ready, closed, historyLength, close, named } =
    qa;
  try {
    const direct = comment(cfg.b.id);
    assert.equal((await page.goto(url(direct))).status(), 200);
    await ready();
    await thread(cfg.b);
    assert.equal(await named("textbox", "Comment message").count(), 0);
    assert.deepEqual(await context.cookies(), []);
    assert.ok(
      qa.responses.some(
        (r) =>
          r.path === `${api}/comment-pins/${cfg.b.id}/public-thread` &&
          r.status === 200,
      ),
    );
    assert.ok(
      !qa.requests.some(
        (r) => r.path === `${api}/comment-pins/${cfg.b.id}/thread`,
      ),
    );
    assert.equal(
      (
        await context.request.get(url(`${api}/comment-pins/${cfg.b.id}/thread`))
      ).status(),
      401,
    );
    assert.equal((await page.reload()).status(), 200);
    await thread(cfg.b);
    await screenshot(page, "guest-direct-after-reload.png");
    const len = await historyLength();
    await close();
    await closed();
    assert.equal(await historyLength(), len + 1);
    await page.goBack();
    await thread(cfg.b);

    for (const id of [cfg.deleted, cfg.missingPin, cfg.foreign.id]) {
      const wrong = comment(id);
      assert.equal((await page.goto(url(wrong))).status(), 200);
      await ready();
      await named("heading", cfg.name).waitFor();
      await qa.marker(cfg.a).waitFor();
      await closed(wrong);
      assert.equal(
        (
          await context.request.get(
            url(`${api}/comment-pins/${id}/public-thread`),
          )
        ).status(),
        404,
      );
      assert.ok(
        !qa.requests.some((r) =>
          r.path.startsWith(`${api}/comment-pins/${id}/`),
        ),
      );
    }
    await page.goto(url(direct));
    await thread(cfg.b);
    await page.evaluate(() => {
      window.deepLinkDocument = document;
    });
    await named("link", "Projects").click();
    const otherBase = `/projects/${cfg.otherProject}`;
    await page.locator(`a[href="${otherBase}"]`).click();
    await closed(otherBase);
    await ready(cfg.otherProject);
    assert.equal(await qa.marker(cfg.a).count(), 0);
    assert.equal(
      await page.evaluate(() => window.deepLinkDocument === document),
      true,
    );
    await qa.marker(cfg.foreign).click();
    await thread(cfg.foreign, `${otherBase}/comment/${cfg.foreign.id}`);

    const absent = `/projects/${cfg.missingProject}/comment/${cfg.a.id}`;
    const missingApi = `/api/v1/projects/${cfg.missingProject}`;
    const missingRead = page.waitForResponse(
      (r) => new URL(r.url()).pathname === missingApi && r.status() === 404,
    );
    assert.equal((await page.goto(url(absent))).status(), 200);
    await missingRead;
    await page
      .getByText(/404|not found/i)
      .first()
      .waitFor();
    assert.equal(await page.locator("canvas").count(), 0);
    assert.equal(await qa.panel.count(), 0);
    assert.ok(
      !qa.requests.some((r) =>
        r.path.startsWith(`${missingApi}/comment-pins/`),
      ),
    );
    assert.equal(
      (
        await context.request.get(
          url(`${missingApi}/comment-pins/${cfg.a.id}/public-thread`),
        )
      ).status(),
      404,
    );

    const settings = `${base}/settings`;
    assert.equal((await page.goto(url(settings))).status(), 200);
    await named("heading", "Project settings").waitFor();
    assert.equal(
      await page.locator("canvas, [data-project-sidebar]").count(),
      0,
    );
    assert.equal((await page.goto(url(`${base}/viewer`))).status(), 200);
    await closed();
    await ready();
    assert.deepEqual(qa.errors, []);
    receipts.push({
      guest: true,
      publicThread: 200,
      privateThread: 401,
      foreignPin: 404,
      missingPin: 404,
      deletedPin: 404,
      missingProject: 404,
      directReloadAndClose: true,
      isolation: true,
      ancillary: ["viewer redirect", "settings"],
    });
    console.log(JSON.stringify(receipts.at(-1)));
  } finally {
    await context.close();
  }
}

try {
  const failures = [];
  for (const [label, run] of [
    ["desktop", () => historyLane(false)],
    ["touch", () => historyLane(true)],
    ["public direct", guestDirectLane],
  ]) {
    try {
      await run();
    } catch (error) {
      console.error(label, error);
      failures.push(error);
    }
  }
  if (failures.length)
    throw new AggregateError(failures, "Comment deep link acceptance failed");
  await writeFile(
    join(cfg.output, "browser.json"),
    JSON.stringify(
      {
        buildId: cfg.buildId,
        chromium: browser.version(),
        receipts,
        screenshots: shots,
      },
      null,
      2,
    ) + "\n",
  );
} finally {
  await browser.close();
}
