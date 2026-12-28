import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import tailwind from "@tailwindcss/postcss";
import { chromium } from "playwright";
import { createServer } from "vite";

assert.equal(process.env.CP_TEST_SCENE_TEXT_LABELS, "1");
const { backend, project, output } = JSON.parse(
  process.env.CP_SCENE_LABEL_CONFIG,
);
assert.equal(new URL(backend).hostname, "127.0.0.1");
const token = process.env.CP_SCENE_LABEL_TOKEN;
assert.ok(token);
const root = new URL("../", import.meta.url);
const tsconfig = JSON.parse(
  await readFile(new URL("tsconfig.json", root), "utf8"),
);
const projectPath = `/api/v1/projects/${project}`;
const labelPath = `${projectPath}/scene-text-labels`;
const measurements = ["distance-measurements", "area-measurements"];
const errors = [];
let labelReads = 0;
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
  plugins: [
    {
      name: "browser-reads-only",
      configureServer({ middlewares }) {
        middlewares.use((req, res, next) => {
          if (!req.url?.startsWith("/api/v1/")) return next();
          if (req.method !== "GET" || req.headers.authorization) {
            errors.push(`Unexpected browser request: ${req.method} ${req.url}`);
            res.writeHead(405).end();
            return;
          }
          next();
        });
      },
    },
  ],
  server: {
    host: "127.0.0.1",
    port: 0,
    watch: null,
    proxy: {
      "/api/v1/": {
        target: backend,
        configure(proxy) {
          proxy.on("proxyRes", (response, req) => {
            if (req.url === labelPath && response.statusCode === 200)
              labelReads++;
          });
        },
      },
    },
  },
});

// Programmatic writes use the real API from outside the guest browser.
async function call(method, path, status, { etag, body, auth = true } = {}) {
  const response = await fetch(`${backend}${path}`, {
    method,
    headers: {
      ...(auth && { Authorization: `Bearer ${token}` }),
      ...(etag && { "If-Match": etag }),
      ...(body && { "Content-Type": "application/json" }),
    },
    ...(body && { body: JSON.stringify(body) }),
  });
  assert.equal(response.status, status, `${method} ${path}`);
  return {
    etag: response.headers.get("etag"),
    data: status === 204 ? null : await response.json(),
  };
}
let browser;
const report = { layouts: {}, measurementCrops: [] };
const source =
  "Navigation waypoint with a long first line.\nSecond intentional line.";
const markdown = [
  "**Inspection note**",
  "First deliberate break",
  "",
  "- *Upper ledge*",
  "- Check the lower seam and return to the entry point",
  "- Final checklist item",
  "",
  "Final paragraph remains inside the badge.",
].join("\n");
const create = async (label) =>
  call("POST", labelPath, 201, {
    body: label,
    etag: (await call("GET", labelPath, 200, { auth: false })).etag,
  });
const change = async (label, body) =>
  call("PATCH", `${labelPath}/${label.id}`, 200, {
    body,
    etag: (await call("GET", labelPath, 200, { auth: false })).etag,
  });
const selector = (id) => `[data-scene-text-label="${id}"]`;
const pose = (page) =>
  page.evaluate(() => JSON.stringify(window.readLabelCamera()));
const state = (badge) =>
  badge.evaluate((el) => {
    const style = getComputedStyle(el);
    return {
      width: el.offsetWidth,
      height: el.offsetHeight,
      clientWidth: el.clientWidth,
      scrollWidth: el.scrollWidth,
      clientHeight: el.clientHeight,
      scrollHeight: el.scrollHeight,
      scrollTop: el.scrollTop,
      whiteSpace: style.whiteSpace,
      overflowY: style.overflowY,
      textOverflow: style.textOverflow,
      text: el.innerText,
    };
  });
async function aligned(page, label) {
  await page.waitForFunction(({ id, position }) => {
    const badge = document.querySelector(`[data-scene-text-label="${id}"]`);
    if (!badge) return false;
    const [x, y] = window.projectLabelPoint(position);
    const rect = badge.getBoundingClientRect();
    return (
      Math.abs(rect.left + rect.width / 2 - x) < 1 &&
      Math.abs(rect.bottom + 6 - y) < 1
    );
  }, label);
}
async function draw(page, name) {
  await page.screenshot({
    path: join(output, `${name}.png`),
    animations: "disabled",
  });
}
async function reframe(page) {
  await page.waitForFunction(() => window.readLabelCamera?.());
  assert.ok(await page.evaluate(() => window.frameLabelFixture()));
}
async function navigate(page, url, reload = false) {
  const listed = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === labelPath && response.ok(),
  );
  const documentResponse = reload ? await page.reload() : await page.goto(url);
  assert.ok(
    documentResponse?.ok(),
    `Fixture navigation returned ${documentResponse?.status()}`,
  );
  await listed;
  await reframe(page);
  for (const text of ["0.75 m", "0.765 m²"])
    await page.getByText(text, { exact: true }).waitFor({ state: "visible" });
  assert.equal(await page.locator("[data-measurement-label]").count(), 2);
}
async function dragTouch(page, x, y, dx, dy) {
  const cdp = await page.context().newCDPSession(page);
  try {
    const send = (type, touchPoints) =>
      cdp.send("Input.dispatchTouchEvent", { type, touchPoints });
    await send("touchStart", [{ x, y }]);
    for (let i = 1; i <= 8; i++)
      await send("touchMove", [{ x: x + (dx * i) / 8, y: y + (dy * i) / 8 }]);
    await send("touchEnd", []);
  } finally {
    await cdp.detach();
  }
}

try {
  await server.listen();
  const url = `${server.resolvedUrls.local[0]}scripts/scene-text-labels-fixture/index.html?project=${project}`;
  browser = await chromium.launch({
    executablePath: process.env.CP_EDITOR_CHROMIUM_PATH,
    args: ["--enable-unsafe-swiftshader", "--use-angle=swiftshader"],
  });
  report.chromium = browser.version();
  report.node = process.version;
  const control = await Promise.all(
    measurements.map(
      async (route) =>
        (await call("GET", `${projectPath}/${route}`, 200, { auth: false }))
          .data,
    ),
  );
  let labels;
  for (const mobile of [false, true]) {
    const layout = mobile ? "touch" : "desktop";
    const viewport = mobile
      ? { width: 393, height: 760 }
      : { width: 980, height: 700 };
    const context = await browser.newContext({
      viewport,
      hasTouch: mobile,
      isMobile: mobile,
      deviceScaleFactor: 1,
    });
    try {
      const page = await context.newPage();
      await page.route(/.*/, (route) =>
        new URL(route.request().url()).hostname === "127.0.0.1"
          ? route.continue()
          : route.abort(),
      );
      page.on("pageerror", (error) => {
        errors.push(error.message);
        console.error(error);
      });
      page.on("response", (response) => {
        if (
          response.status() >= 400 &&
          new URL(response.url()).pathname !== "/api/v1/auth/session"
        )
          console.error(
            `${response.status()} ${new URL(response.url()).pathname}`,
          );
      });
      await navigate(page, url);
      if (!mobile) {
        // Same frame and project before/after: preserve measurement text and actual pixels.
        const measurementBadges = page.locator("[data-measurement-label]");
        for (const badge of await measurementBadges.all()) {
          const box = await badge.boundingBox();
          assert.ok(box);
          report.measurementCrops.push(box);
        }
        await draw(page, "desktop-control");
        const single = (
          await create({
            position: [-0.99, 2.05, 0],
            text: source,
            width_px: 144,
          })
        ).data;
        const multi = (
          await create({
            position: [0.99, 2.05, 0],
            text: source,
            width_px: 144,
            line_mode: "multiline",
          })
        ).data;
        const fit = (
          await create({ position: [1.01, -0.58, 0], text: "Fit-to-content" })
        ).data;
        const scroll = (
          await create({
            position: [0, 0.13, 0],
            text: markdown,
            width_px: 162,
            max_height_px: 72,
            format: "markdown",
            line_mode: "multiline",
          })
        ).data;
        labels = { single, multi, fit, scroll };
      }
      const { single, multi, fit, scroll } = labels;
      for (const label of Object.values(labels)) await aligned(page, label);
      const a = page.locator(selector(single.id));
      const b = page.locator(selector(multi.id));
      const f = page.locator(selector(fit.id));
      const markdownBadge = page.locator(selector(scroll.id));
      const [singleState, multiState, fitState, capped] = await Promise.all(
        [a, b, f, markdownBadge].map(state),
      );
      assert.equal(singleState.width, 144);
      assert.equal(singleState.width, multiState.width);
      assert.equal(singleState.whiteSpace, "nowrap");
      assert.equal(singleState.textOverflow, "ellipsis");
      assert.equal(singleState.text, source.replace("\n", " "));
      assert.ok(singleState.scrollWidth > singleState.clientWidth);
      assert.equal(multiState.whiteSpace, "pre-wrap");
      assert.equal(multiState.text, source);
      assert.ok(multiState.height >= singleState.height * 2);
      assert.ok(
        fitState.width < singleState.width &&
          fitState.scrollWidth === fitState.clientWidth,
      );
      assert.equal(
        await markdownBadge.locator("p > strong").textContent(),
        "Inspection note",
      );
      assert.equal(
        await markdownBadge.locator("li > em").textContent(),
        "Upper ledge",
      );
      assert.equal(await markdownBadge.locator("li").count(), 3);
      assert.equal(await markdownBadge.locator("p").count(), 2);
      assert.equal(capped.height, 72);
      assert.ok(capped.scrollHeight > capped.clientHeight);
      assert.equal(capped.scrollTop, 0);
      await draw(page, `${layout}-layout`);
      const cameraBefore = await pose(page);
      const zone = await markdownBadge.boundingBox();
      assert.ok(zone);
      const x = Math.round(zone.x + zone.width / 2),
        y = Math.round(zone.y + zone.height - 11);
      if (mobile) await dragTouch(page, x, y, 0, -57);
      else {
        await page.mouse.move(x, y);
        await page.mouse.wheel(0, 300);
      }
      await page.waitForFunction(
        (id) =>
          document.querySelector(`[data-scene-text-label="${id}"]`).scrollTop >
          5,
        scroll.id,
      );
      assert.equal(await pose(page), cameraBefore);
      // A repeated gesture at the bounded edge must not reach orbit either.
      if (mobile) await dragTouch(page, x, y, 0, -57);
      else await page.mouse.wheel(0, 300);
      await draw(page, `${layout}-scrolled`);
      assert.equal(await pose(page), cameraBefore);
      const scrolled = await state(markdownBadge);
      if (mobile) await dragTouch(page, 19, viewport.height - 140, 56, -30);
      else {
        await page.mouse.move(75, 570);
        await page.mouse.down();
        await page.mouse.move(166, 616, { steps: 8 });
        await page.mouse.up();
      }
      await page.waitForFunction(
        (before) => JSON.stringify(window.readLabelCamera()) !== before,
        cameraBefore,
      );
      for (const label of Object.values(labels)) await aligned(page, label);
      await draw(page, `${layout}-orbit`);
      await navigate(page, url, true);
      for (const label of Object.values(labels)) await aligned(page, label);
      assert.equal((await state(markdownBadge)).scrollTop, 0);

      const changed = await change(single, { line_mode: "multiline" });
      assert.equal(changed.data.text, source);
      assert.deepEqual(
        await call("GET", `${labelPath}/${single.id}`, 200, { auth: false }),
        changed,
      );
      await page.waitForFunction(
        (id) =>
          getComputedStyle(
            document.querySelector(`[data-scene-text-label="${id}"]`),
          ).whiteSpace === "pre-wrap",
        single.id,
      );
      const grown = await change(scroll, { max_height_px: null });
      await page.waitForFunction(
        (id) =>
          getComputedStyle(
            document.querySelector(`[data-scene-text-label="${id}"]`),
          ).overflowY !== "auto",
        scroll.id,
      );
      const uncapped = await state(markdownBadge);
      assert.ok(
        uncapped.height > capped.height &&
          uncapped.scrollHeight === uncapped.clientHeight,
      );
      assert.equal(grown.data.text, markdown);
      await draw(page, `${layout}-expanded`);
      report.layouts[layout] = {
        viewport,
        single: singleState,
        multi: multiState,
        fit: fitState,
        capped,
        scrolled,
        uncapped,
      };
      if (!mobile) {
        await change(single, { line_mode: "single-line" });
        await change(scroll, { max_height_px: 72 });
      } else {
        const final = await change(scroll, {
          text: "Moved final label",
          position: [-0.8, 0.4, 0.3],
          width_px: null,
          line_mode: "single-line",
          format: "plain",
        });
        assert.deepEqual(
          await call("GET", `${labelPath}/${scroll.id}`, 200, { auth: false }),
          final,
        );
        await aligned(page, final.data);
        await page.getByText("Moved final label", { exact: true }).waitFor();
        await call("PATCH", `${labelPath}/${scroll.id}`, 401, {
          auth: false,
          etag: final.etag,
          body: { text: "Unauthorized" },
        });
        await call("DELETE", `${labelPath}/${scroll.id}`, 204, {
          etag: final.etag,
        });
        await markdownBadge.waitFor({ state: "detached" });
        await navigate(page, url, true);
        assert.equal(await markdownBadge.count(), 0);
        await aligned(page, changed.data);
        for (const label of [multi, fit]) await aligned(page, label);
        await draw(page, "touch-deleted");
        await call("GET", `${labelPath}/${scroll.id}`, 404, { auth: false });
      }
    } finally {
      await context.close();
    }
  }
  const end = await Promise.all(
    measurements.map(
      async (route) =>
        (await call("GET", `${projectPath}/${route}`, 200, { auth: false }))
          .data,
    ),
  );
  assert.deepEqual(end, control);
  assert.deepEqual(errors, []);
  assert.ok(labelReads >= 8);
  report.guestLabelGet200s = labelReads;
  report.measurements = control;
  await writeFile(
    join(output, "browser-checks.json"),
    JSON.stringify(report, null, 2),
  );
} finally {
  await browser?.close();
  await server.close();
}
