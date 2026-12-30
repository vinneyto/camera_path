import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright";

export async function verifySceneHistoryShortcuts(page, config, token) {
  const { url, backend, project, name, model, entry, artifacts, platform } =
    config;
  const base = `/api/v1/projects/${project}`;
  const history = `${base}/scene-history`;
  const replay = `${history}/replay`;
  const modifier = platform === "linux" ? "Control" : "Meta";
  const tag = (revision) => `"${revision}"`;
  page.setDefaultTimeout(12_000);
  const posts = [];
  const errors = [];
  page.on("pageerror", (error) => {
    errors.push(error.stack ?? error.message);
    console.error(error.stack ?? error.message);
  });
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith(`${base}/`) && request.method() === "POST") {
      posts.push({
        path,
        revision: request.headers()["if-match"],
        body: request.postDataJSON(),
      });
    }
  });
  const canvas = page.locator("[data-project-scene] canvas").first();
  const hint = page.getByText("Click a model to place a comment", {
    exact: true,
  });
  function waitForHistory(revision, timeout = 12_000) {
    return page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === history &&
        response.request().method() === "GET" &&
        response.ok() &&
        response.headers().etag === tag(revision),
      { timeout },
    );
  }
  async function readback(revision, visible) {
    const headers = { Authorization: `Bearer ${token}` };
    const [objects, stack] = await Promise.all(
      [`${base}/scene-objects`, history].map((path) =>
        fetch(`${backend}${path}`, { headers }),
      ),
    );
    for (const response of [objects, stack]) {
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("etag"), tag(revision));
    }
    assert.equal(
      (await objects.json()).find((object) => object.id === model)?.visible,
      visible,
    );
    const state = await stack.json();
    assert.equal(state.revision, revision);
    assert.equal(state[visible ? "redo" : "undo"][0].id, entry);
  }
  async function expectPixels(label, visible) {
    const end = Date.now() + 10_000;
    let png;
    let count;
    do {
      const clip = await canvas.boundingBox();
      assert.ok(clip, "missing visible scene canvas");
      png = await page.screenshot({ clip });
      count = await page.evaluate(async (data) => {
        const image = new Image();
        image.src = `data:image/png;base64,${data}`;
        await image.decode();
        const sample = document.createElement("canvas");
        sample.width = image.width;
        sample.height = image.height;
        const ctx = sample.getContext("2d");
        ctx.drawImage(image, 0, 0);
        const rgba = ctx.getImageData(0, 0, image.width, image.height).data;
        let count = 0;
        for (let i = 0; i < rgba.length; i += 4) {
          const [r, g, b] = [rgba[i], rgba[i + 1], rgba[i + 2]];
          if (r > 60 && b > 60 && r > 1.65 * g && b > 1.65 * g) count++;
        }
        return count;
      }, png.toString("base64"));
      if (visible ? count > 1000 : count === 0) break;
    } while (Date.now() < end);
    await writeFile(join(artifacts, `${platform}-${label}.png`), png);
    assert.ok(
      visible ? count > 1000 : count === 0,
      `${platform} ${label}: ${count} magenta pixels`,
    );
    return count;
  }
  let revision = config.revision;
  const initial = waitForHistory(revision, 45_000);
  void initial.catch(() => {});
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 40_000 });
  await page.getByRole("heading", { name, exact: true }).waitFor();
  await initial;
  // The hidden seed has no visible bounds to auto-frame. Establish a real,
  // deterministic camera pose before exercising the keyboard and compositor.
  await page.waitForFunction(
    () =>
      window.editor?.getStatus().state === "ready" &&
      window.editor.getStatus().canEdit,
  );
  await page.evaluate(() => {
    window.editor.setCamera({
      ...window.editor.getCamera(),
      position: [0, 0, 5],
      target: [0, 0, 0],
    });
  });
  await canvas.click({ position: { x: 30, y: 450 } });
  await expectPixels("initial", false);
  await page.evaluate(() => {
    window.historyTestKeys = [];
    window.addEventListener("keydown", (event) => {
      const key = event.key.toLowerCase();
      if (!["control", "meta", "z"].includes(key)) return;
      window.historyTestKeys.push({
        key,
        trusted: event.isTrusted,
        prevented: event.defaultPrevented,
        ctrl: event.ctrlKey,
        meta: event.metaKey,
        shift: event.shiftKey,
      });
    });
  });
  for (const [direction, held] of [
    ["undo", false],
    ["redo", true],
    ["undo", true],
    ["redo", false],
  ]) {
    const step = `${direction}-${held ? "pre-held" : "just-pressed"}`;
    const visible = direction === "undo";
    const receipt = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === replay &&
        response.request().method() === "POST",
    );
    const successor = waitForHistory(revision + 1);
    void receipt.catch(() => {});
    void successor.catch(() => {});
    await page.evaluate(() => {
      window.historyTestKeys.length = 0;
    });
    await page.keyboard.down(modifier);
    try {
      if (held) await hint.waitFor({ state: "visible" });
      await page.keyboard.press(visible ? "z" : "Shift+z");
    } finally {
      await page.keyboard.up(modifier);
    }
    const keys = await page.evaluate(() => window.historyTestKeys);
    const expected = {
      ctrl: modifier === "Control",
      meta: modifier === "Meta",
      trusted: true,
    };
    assert.deepEqual(
      keys,
      [
        {
          ...expected,
          key: modifier.toLowerCase(),
          shift: false,
          prevented: false,
        },
        { ...expected, key: "z", shift: !visible, prevented: true },
      ],
      `${platform} ${step}: expected trusted modifier then consumed Z`,
    );
    if (held) await hint.waitFor({ state: "hidden" });
    const response = await receipt;
    assert.equal(response.status(), 200);
    assert.deepEqual(posts.at(-1), {
      path: replay,
      revision: tag(revision),
      body: { direction, entry_id: entry },
    });
    assert.equal(response.headers().etag, tag(++revision));
    await successor;
    await readback(revision, visible);
    const pixels = await expectPixels(step, visible);
    console.log(
      JSON.stringify({ platform, step, keys, revision, visible, pixels }),
    );
  }
  assert.equal(posts.length, 4, JSON.stringify(posts));
  assert.deepEqual(errors, []);
  return revision;
}

if (import.meta.main) {
  const config = JSON.parse(process.env.CP491_FIXTURE);
  const token = process.env.CP491_EDITOR_TOKEN;
  const browser = await chromium.launch({
    args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
  });
  try {
    for (const platform of ["linux", "mac-ua"]) {
      const context = await browser.newContext({
        viewport: { width: 1120, height: 680 },
        deviceScaleFactor: 1,
        ...(platform === "mac-ua" && {
          userAgent:
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36",
        }),
      });
      try {
        await context.addCookies([
          {
            url: new URL(config.url).origin,
            name: "camera-path-session",
            value: token,
            httpOnly: true,
          },
        ]);
        config.revision = await verifySceneHistoryShortcuts(
          await context.newPage(),
          { ...config, platform },
          token,
        );
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
}
