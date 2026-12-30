import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import tailwind from "@tailwindcss/postcss";
import { chromium } from "playwright";
import { createServer } from "vite";

const root = new URL("../", import.meta.url);
const fixture = "scripts/comment-attachment-fixture";
const base = "/projects/attachment-fixture";
const pin = "pin-a";
const threadPath = `${base}/comment/${pin}`;
const note = "Saved fixture note";
const draft = "Keep this unsent reply\nincluding its second line.";
const savedPin = {
  id: pin,
  position: [0, 0, 0],
  text: note,
  status: "not_in_progress",
};
const api = `/api/v1${base}`;
const reads = new Map([
  [
    "/api/v1/auth/session",
    { session_id: "session", username: "editor", user_id: "editor" },
  ],
  [`${api}/comment-pins`, [savedPin]],
  [`${api}/scene-objects`, []],
  [
    `${api}/comment-pins/${pin}/thread`,
    {
      pin: savedPin,
      messages: [
        {
          id: "note",
          text: note,
          author_kind: "editor",
          author_id: "editor",
          is_solution: false,
        },
      ],
    },
  ],
  [
    "/api/v1/projects",
    [
      { id: "attachment-fixture", name: "This project" },
      { id: "linked-fixture", name: "Other fixture project" },
    ],
  ],
]);
const { compilerOptions } = JSON.parse(
  await readFile(new URL("tsconfig.json", root), "utf8"),
);
const server = await createServer({
  configFile: false,
  root: fileURLToPath(root),
  cacheDir: "node_modules/.vite-comment-attachment",
  optimizeDeps: { entries: [`${fixture}/index.html`] },
  css: { postcss: { plugins: [tailwind({ base: fileURLToPath(root) })] } },
  resolve: {
    alias: [
      {
        find: /^next\/navigation$/,
        replacement: fileURLToPath(new URL(`${fixture}/navigation.ts`, root)),
      },
      {
        find: /^next\/link$/,
        replacement: fileURLToPath(
          new URL("scripts/scene-review-fixture/fixture-link.tsx", root),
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
  plugins: [
    {
      name: "attachment-fixture-entry",
      configureServer({ middlewares }) {
        middlewares.use((request, _response, next) => {
          if ([base, threadPath].includes(request.url))
            request.url = `/${fixture}/index.html`;
          next();
        });
      },
    },
  ],
  server: { host: "127.0.0.1", port: 0, watch: null, hmr: false },
});

let browser;
try {
  browser = await chromium.launch({
    executablePath: process.env.CP_EDITOR_CHROMIUM_PATH,
    timeout: 20_000,
    args: ["--enable-unsafe-swiftshader", "--use-angle=swiftshader"],
  });
  await server.listen();
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  console.log(`Chromium ${browser.version()} at ${origin}`);
  const unexpected = [];
  const errors = [];
  async function newPage(options) {
    const context = await browser.newContext({
      serviceWorkers: "block",
      ...options,
    });
    await context.route("**/*", (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin === origin && request.method() === "GET") {
        if (!url.pathname.startsWith("/api/")) return route.continue();
        if (reads.has(url.pathname))
          return route.fulfill({
            json: reads.get(url.pathname),
            headers: { etag: '"7"' },
          });
      }
      unexpected.push(`${request.method()} ${request.url()}`);
      return route.abort();
    });
    const nextPage = await context.newPage();
    nextPage.setDefaultTimeout(5000);
    nextPage.on("pageerror", (error) => {
      errors.push(error.message);
      console.error(error);
    });
    nextPage.on("response", (response) => {
      if (!response.ok())
        console.error(`${response.status()} ${response.url()}`);
    });
    await nextPage.addInitScript(() => {
      window.fixtureEvents = [];
      window.fixtureSubmits = 0;
      document.addEventListener("submit", () => window.fixtureSubmits++, true);
      for (const type of ["pointerdown", "click"]) {
        document.addEventListener(
          type,
          (event) => {
            const path = event.composedPath();
            window.fixtureEvents.push({
              type,
              tag: event.target.tagName,
              panel: path.some(
                (node) =>
                  node instanceof Element &&
                  node.matches("[data-comment-panel-side]"),
              ),
              history: path.some(
                (node) =>
                  node instanceof Element &&
                  node.matches('[aria-label="Comment history"]'),
              ),
              canvas: path.some((node) => node instanceof HTMLCanvasElement),
              trusted: event.isTrusted,
            });
          },
          true,
        );
      }
    });
    return nextPage;
  }
  const page = await newPage({ viewport: { width: 1100, height: 720 } });
  await page.goto(`${origin}${base}`, { timeout: 25_000 });
  const marker = page.locator(`#desktop-comment-pin-${pin}`);
  const panel = page.locator("[data-comment-panel-side]");
  const message = panel
    .getByLabel("Comment history")
    .getByText(note, { exact: true });
  const field = panel.getByRole("textbox", { name: "Comment message" });
  const trigger = panel.getByRole("button", { name: "Add attachment" });
  const menu = page.getByRole("menu", { name: "Add attachment" });
  const file = menu.getByRole("menuitem", { name: "Attach file" });
  const link = menu.getByRole("menuitem", { name: "Link another project" });
  const canvas = page.locator("[data-scene-input-surface] canvas");
  await canvas.waitFor({ timeout: 15_000 });

  async function resetThread() {
    if (!(await panel.isVisible())) await marker.click();
    await page.waitForURL(`${origin}${threadPath}`);
    await message.waitFor();
    await field.fill(draft);
  }
  async function openMenu() {
    await trigger.click();
    await file.waitFor();
    await link.waitFor();
  }
  async function state() {
    return {
      url: new URL(page.url()).pathname,
      selected: (await marker.getAttribute("aria-expanded")) === "true",
      history: await message.isVisible(),
      draft: (await field.count()) === 1 ? await field.inputValue() : null,
      menu: await menu.isVisible(),
    };
  }
  const kept = {
    url: threadPath,
    selected: true,
    history: true,
    draft,
    menu: false,
  };
  const closed = {
    url: base,
    selected: false,
    history: false,
    draft: null,
    menu: false,
  };
  const failures = [];
  function receipt(name, data) {
    console.log(JSON.stringify({ case: name, ...data }));
  }
  function check(name, run) {
    try {
      run();
    } catch (error) {
      failures.push({ name, message: error.message });
    }
  }
  async function hitAt({ x, y }) {
    return page.evaluate(
      ({ x, y }) => {
        const node = document.elementFromPoint(x, y);
        return {
          tag: node?.tagName,
          panel: !!node?.closest("[data-comment-panel-side]"),
          history: !!node?.closest('[aria-label="Comment history"]'),
          menu: !!node?.closest('[role="menu"]'),
          bodyPointerEvents: getComputedStyle(document.body).pointerEvents,
        };
      },
      { x, y },
    );
  }
  async function pointerClick({ x, y }) {
    await page.evaluate(() => {
      window.fixtureEvents.length = 0;
    });
    // Locator.click waits for the intended DOM target and would hide this bug.
    await page.mouse.click(x, y);
    return page.evaluate(() => window.fixtureEvents);
  }

  for (const [name, target, fraction] of [
    ["thread-body", message, 0.8],
    ["composer", field, 0.85],
  ]) {
    await resetThread();
    const box = await target.boundingBox();
    const point = {
      x: box.x + box.width * fraction,
      y: box.y + box.height / 2,
    };
    const before = await hitAt(point);
    assert.ok(
      before.panel &&
        (name === "thread-body" ? before.history : before.tag === "TEXTAREA"),
      name,
    );
    await openMenu();
    const popup = await menu.boundingBox();
    assert.ok(
      point.x < popup.x ||
        point.x > popup.x + popup.width ||
        point.y < popup.y ||
        point.y > popup.y + popup.height,
      `${name}: point must be outside menu`,
    );
    const hit = await hitAt(point);
    const events = await pointerClick(point);
    await menu.waitFor({ state: "hidden" });
    const actual = await state();
    const focus = await page.evaluate(() =>
      document.activeElement?.getAttribute("aria-label"),
    );
    receipt(name, { before, hit, events, actual, focus });
    check(name, () => {
      assert.deepEqual(actual, kept);
      assert.deepEqual(hit, before);
      for (const type of ["pointerdown", "click"]) {
        const event = events.find((item) => item.type === type);
        assert.ok(
          event?.trusted && event.panel && !event.canvas,
          `${name}: ${type} must reach panel`,
        );
        assert.ok(
          name === "thread-body" ? event.history : event.tag === "TEXTAREA",
        );
      }
      if (name === "composer") assert.equal(focus, "Comment message");
    });
  }

  await resetThread();
  await trigger.focus();
  await page.keyboard.press("Enter");
  await file.waitFor();
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "hidden" });
  await page.waitForFunction(
    () =>
      document.activeElement?.getAttribute("aria-label") === "Add attachment",
  );
  assert.deepEqual(await state(), kept);
  receipt("escape", { focus: "Add attachment", actual: kept });

  await openMenu();
  const chooser = page.waitForEvent("filechooser");
  await file.click();
  await (
    await chooser
  ).setFiles({
    name: "fixture.pdf",
    mimeType: "application/pdf",
    buffer: Buffer.from("%PDF-1.4\n%%EOF"),
  });
  await panel.getByLabel("Pending files").getByText("fixture.pdf").waitFor();
  assert.deepEqual(await state(), kept);
  receipt("attach-file", { pending: "fixture.pdf", actual: kept });

  await openMenu();
  await link.click();
  const picker = page.getByRole("dialog", { name: "Link another project" });
  await picker.getByRole("button", { name: "Other fixture project" }).click();
  await picker.waitFor({ state: "hidden" });
  await panel
    .getByRole("group", { name: "Pending project link" })
    .getByText("Other fixture project")
    .waitFor();
  await panel.getByLabel("Pending files").getByText("fixture.pdf").waitFor();
  assert.deepEqual(await state(), kept);
  receipt("link-project", { pending: "Other fixture project", actual: kept });

  await page.getByRole("button", { name: "Open scene context menu" }).click();
  const applicationMenu = page.getByRole("menu", { name: "Context menu" });
  await applicationMenu.waitFor();
  const noteBox = await message.boundingBox();
  const contextPoint = {
    x: noteBox.x + noteBox.width / 2,
    y: noteBox.y + noteBox.height / 2,
  };
  const contextEvents = await pointerClick(contextPoint);
  await applicationMenu.waitFor({ state: "hidden" });
  assert.ok(contextEvents[0]?.trusted && contextEvents[0].history);
  assert.deepEqual(await state(), kept);
  receipt("application-context-menu", { events: contextEvents, actual: kept });

  const sceneTrigger = page.getByRole("button", {
    name: "Open scene context menu",
  });
  await sceneTrigger.click();
  const sceneItem = applicationMenu.getByRole("menuitem", {
    name: "Fixture context action",
  });
  async function waitForPosition(label, x, y) {
    await page.waitForFunction(
      ({ label, x, y }) => {
        const box = document
          .querySelector(`[data-app-context-menu][aria-label="${label}"]`)
          ?.getBoundingClientRect();
        return (
          box &&
          Math.abs(box.x - x) <= 2 &&
          (y === undefined ? box.y >= 8 : Math.abs(box.y - y) <= 2)
        );
      },
      { label, x, y },
    );
  }
  await waitForPosition("Context menu", 40, 80);
  await openMenu();
  assert.equal(await page.locator("[data-app-context-menu]").count(), 1);
  assert.equal(await applicationMenu.count(), 0);
  const triggerBox = await trigger.boundingBox();
  await waitForPosition("Add attachment", triggerBox.x);
  await sceneTrigger.click();
  await waitForPosition("Context menu", 40, 80);
  assert.equal(await page.locator("[data-app-context-menu]").count(), 1);
  assert.equal(await menu.count(), 0);
  const itemBox = await sceneItem.boundingBox();
  const menuEvents = await pointerClick({
    x: itemBox.x + itemBox.width / 2,
    y: itemBox.y + itemBox.height / 2,
  });
  assert.ok(menuEvents.every((event) => !event.canvas));
  await applicationMenu.waitFor({ state: "hidden" });
  assert.deepEqual(await state(), kept);
  receipt("context-menu-replaces-in-both-directions", { menuEvents });

  await page.getByRole("button", { name: "Unrelated dropdown" }).click();
  const otherMenu = page.getByRole("menu", { name: "Unrelated dropdown" });
  await otherMenu.waitFor();
  const unrelatedHit = await hitAt(contextPoint);
  assert.equal(unrelatedHit.bodyPointerEvents, "none");
  assert.equal(unrelatedHit.panel, false);
  await page.keyboard.press("Escape");
  await otherMenu.waitFor({ state: "hidden" });
  assert.deepEqual(await state(), kept);
  receipt("unrelated-dropdown-still-modal", { hit: unrelatedHit });

  async function verifyClosed(name) {
    await page.waitForURL(`${origin}${base}`);
    await panel.waitFor({ state: "hidden" });
    assert.deepEqual(await state(), closed, name);
  }
  await panel.getByRole("button", { name: "Close comment" }).click();
  await verifyClosed("explicit-close");
  receipt("explicit-close", { actual: closed });

  for (const open of [false, true]) {
    await resetThread();
    const box = await canvas.boundingBox();
    const point = { x: box.x + box.width / 2, y: box.y + box.height / 4 };
    assert.equal((await hitAt(point)).tag, "CANVAS");
    if (open) await openMenu();
    const hit = await hitAt(point);
    const events = await pointerClick(point);
    const actual = await state();
    const name = open ? "canvas-with-attachment-menu" : "canvas-without-menu";
    receipt(name, { hit, events, actual });
    check(name, () => {
      assert.equal(hit.tag, "CANVAS");
      assert.ok(events[0]?.trusted && events[0].canvas && !events[0].panel);
      assert.deepEqual(actual, closed);
    });
  }
  const mobile = await newPage({
    viewport: { width: 393, height: 720 },
    hasTouch: true,
    isMobile: true,
  });
  await mobile.goto(`${origin}${base}`, { timeout: 25_000 });
  await mobile.getByRole("button", { name: "Open fixture pin" }).tap();
  const sheet = mobile.getByRole("dialog", { name: "Comment pin" });
  const mobileField = sheet.getByRole("textbox", { name: "Comment text" });
  await mobileField.fill(draft);
  await sheet.getByRole("button", { name: "Add attachment" }).tap();
  const mobileMenu = mobile.getByRole("menu", { name: "Add attachment" });
  await mobileMenu.waitFor();
  const mobilePointerEvents = await mobile.evaluate(
    () => getComputedStyle(document.body).pointerEvents,
  );
  assert.equal(mobilePointerEvents, "none");
  await mobileMenu
    .getByRole("menuitem", { name: "Link another project" })
    .tap();
  const mobilePicker = mobile.getByRole("dialog", {
    name: "Link another project",
  });
  await mobilePicker
    .getByRole("button", { name: "Other fixture project" })
    .tap();
  await mobilePicker.waitFor({ state: "hidden" });
  await sheet
    .getByRole("group", { name: "Pending project link" })
    .getByText("Other fixture project")
    .waitFor();
  assert.equal(await mobileField.inputValue(), draft);
  assert.equal(new URL(mobile.url()).pathname, threadPath);
  receipt("touch-mobile-picker-unchanged", {
    bodyPointerEvents: mobilePointerEvents,
    draft,
    pending: "Other fixture project",
  });

  assert.deepEqual(unexpected, []);
  assert.deepEqual(errors, []);
  const submits =
    (await page.evaluate(() => window.fixtureSubmits)) +
    (await mobile.evaluate(() => window.fixtureSubmits));
  assert.equal(submits, 0);
  receipt("no-send-or-writes", { submits, unexpected, errors });
  assert.deepEqual(failures, []);
} finally {
  await browser?.close();
  await server.close();
}
