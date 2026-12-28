import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import tailwind from "@tailwindcss/postcss";
import { chromium } from "playwright";
import { createServer } from "vite";

assert.equal(process.env.CP_TEST_SHARED_PROPOSAL, "1");
const config = JSON.parse(process.env.CP_SHARED_CONFIG);
const tokens = JSON.parse(process.env.CP_SHARED_SESSIONS);
assert.equal(new URL(config.backend).hostname, "127.0.0.1");
const {
  project,
  proposal,
  reviewed,
  revision,
  model,
  peers,
  original,
  originalPath,
  replacement,
  scoped,
  mode,
  evidence,
} = config;
const root = new URL("../", import.meta.url);
const tsconfig = JSON.parse(
  await readFile(new URL("tsconfig.json", root), "utf8"),
);
const projectPath = `/api/v1/projects/${project}`;
const exactPath = (peer) =>
  `${projectPath}/comment-pins/${peer.id}/thread/scene-diff`;
const applyPath = `${exactPath(peers[1])}/apply`;
const streamPath = `${projectPath}/events`;
const retirement = mode === "retirement";
const writeMode = mode === "apply" || retirement;
const appliedRevision = retirement ? revision + 1 : revision;
const expectedRequest = { proposal_id: proposal, revision: appliedRevision };
const nextRevision = reviewed + 1;
const viewport = { width: 1100, height: 680 };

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
    proxy: { [streamPath]: { target: config.backend, changeOrigin: true } },
  },
});

let browser;
const errors = [];
const writes = [];
const requests = [];
const captures = [];
const checkpoints = [];
const heldReads = [];
let nextExact;
let allowRetirementApply = false;

function holdExact(peer, version) {
  assert.equal(nextExact, undefined);
  const gate = {
    path: exactPath(peer),
    version,
    arrival: Promise.withResolvers(),
    release: Promise.withResolvers(),
  };
  nextExact = gate;
  heldReads.push(gate);
  return gate;
}

try {
  await server.listen();
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await chromium.launch({
    executablePath: process.env.CP_EDITOR_CHROMIUM_PATH,
    args: ["--enable-unsafe-swiftshader", "--use-angle=swiftshader"],
  });
  const url = `${origin}/scripts/scene-review-fixture/http.html?${new URLSearchParams({ project, model, mesh: model, shared: "1", ...(mode === "capture" && { screenshotPerf: "1" }) })}`;

  async function open(who, peer, token) {
    const context = await browser.newContext({
      viewport,
      deviceScaleFactor: 1,
    });
    const page = await context.newPage();
    page.setDefaultTimeout(30_000);
    page.on("pageerror", (error) => errors.push([who, error.message]));
    const stream = page.waitForResponse(
      (response) => new URL(response.url()).pathname === streamPath,
    );
    await page.route(`${origin}/api/v1/**`, async (route) => {
      const request = route.request();
      const { pathname, search } = new URL(request.url());
      const method = request.method();
      if (pathname === streamPath && method === "GET") return route.continue();
      const gate =
        method === "GET" && nextExact?.path === pathname
          ? nextExact
          : undefined;
      if (gate) nextExact = undefined;
      if (method !== "GET") {
        const attempted = {
          who,
          path: pathname,
          method,
          etag: request.headers()["if-match"],
          body: request.postDataJSON(),
        };
        writes.push(attempted);
        if (!(
          writeMode &&
          (!retirement || allowRetirementApply) &&
          who === "editor-b" &&
          pathname === applyPath &&
          method === "POST" &&
          writes.length === 1
        ))
          return route.abort("failed");
      }
      const response = await route.fetch({
        url: `${config.backend}${pathname}${search}`,
        headers: {
          ...request.headers(),
          connection: "close",
          ...(token && { Authorization: `Bearer ${token}` }),
        },
        maxRetries: 0,
      });
      requests.push({ who, path: pathname, method, status: response.status() });
      if (method === "POST") {
        writes[0].status = response.status();
        writes[0].receipt = await response.json();
      }
      if (gate) {
        const exact = await response.json();
        gate.arrival.resolve({ status: response.status(), exact });
        await gate.release.promise;
      }
      if (response.headers()["content-type"]?.startsWith("application/json"))
        return route.fulfill({
          response,
          body: (await response.text()).replaceAll(`${config.backend}/`, "/"),
        });
      await route.fulfill({ response });
    });
    await page.goto(url, { waitUntil: "commit" });
    assert.equal((await stream).status(), 200);
    if (token)
      await page.waitForFunction(() => window.readReviewSession()?.user_id);
    await page.waitForFunction(
      () => window.readReviewFrame?.()?.backend === "webgl",
    );
    await page.evaluate(async () => {
      await window.editor.ready();
      window.editor.setCamera({
        ...window.editor.getCamera(),
        position: [0, 0.6, 5.2],
        target: [0, 0, 0],
      });
      await window.editor.waitForFrame();
    });
    return selectThread(who, page, peer);
  }

  async function selectThread(who, page, peer) {
    await page
      .getByRole("button", { name: `Open comment: ${peer.text}` })
      .click();
    const thread = page.locator("aside");
    const ownThread = thread.getByText(peer.text, { exact: true });
    await ownThread.waitFor();
    const comparison = page.getByRole("group", { name: "Scene comparison" });
    const before = comparison.getByRole("button", { name: "Before" });
    const after = comparison.getByRole("button", { name: "After" });
    const apply = thread.getByRole("button", { name: "Apply changes" });
    return { who, peer, page, before, after, apply, ownThread };
  }

  async function frame(tab, file, canonicalRevision, side, witness) {
    const { page, peer, who } = tab;
    try {
      await page.waitForFunction(
        ({ file, canonicalRevision, peer, witness, model }) => {
          const frame = window.readReviewFrame?.();
          const hit = window.placementSample?.([0.64, -0.4, 0]);
          const center = window.placementSample?.([0, -0.1, 0]);
          return (
            frame?.meshReady &&
            frame.meshOwners === 1 &&
            frame.files.length === 1 &&
            frame.files[0][0] === file[0] &&
            frame.files[0][1] === file[1] &&
            frame.canonicalRevision === `"${canonicalRevision}"` &&
            frame.selected?.id === peer &&
            !frame.held &&
            center?.ids.includes(model) &&
            hit?.ids.includes(model) === witness
          );
        },
        { file, canonicalRevision, peer: peer.id, witness, model },
      );
    } catch (error) {
      console.error(
        JSON.stringify({
          who,
          side,
          expectedFile: file,
          canonicalRevision,
          observed: await page.evaluate(() => ({
            frame: window.readReviewFrame?.(),
            center: window.placementSample?.([0, -0.1, 0]),
            edge: window.placementSample?.([0.64, -0.4, 0]),
          })),
        }),
      );
      throw error;
    }
    if (mode === "capture") {
      const basename = `${who}-${side}.png`;
      const performanceProbe = await page.evaluate(() => {
        try {
          return window.measureScreenshotFrames();
        } catch (error) {
          return { error: String(error) };
        }
      });
      await page.evaluate(() => window.editor.waitForFrame());
      const start = performance.now();
      await page.screenshot({ path: `${evidence}/${basename}` });
      captures.push({
        performanceProbe,
        screenshotMs: performance.now() - start,
        filename: basename,
        pin: peer.id,
        scene_revision: canonicalRevision,
        proposal_revision: revision,
        dimensions: viewport,
        renderer: "webgl",
      });
    }
  }

  async function compare(tab) {
    await tab.before.click();
    assert.equal(await tab.before.getAttribute("aria-pressed"), "true");
    await frame(tab, original, reviewed, "before", false);
    await tab.after.click();
    assert.equal(await tab.after.getAttribute("aria-pressed"), "true");
    await frame(tab, replacement, reviewed, "after", true);
    await tab.ownThread.waitFor();
  }

  async function verifyRetirement() {
    assert.ok(tokens[0] && tokens[1] && tokens[0] !== tokens[1]);
    const first = await open("editor-b", peers[0], tokens[1]);
    const { page } = first;
    await frame(first, replacement, reviewed, "after-v1", true);
    async function started(gate, tab) {
      const { exact, status } = await Promise.race([
        gate.arrival.promise,
        new Promise((_, reject) => {
          setTimeout(
            () =>
              reject(
                new Error(
                  `Exact GET did not start: ${gate.path} v${gate.version}`,
                ),
              ),
            10_000,
          ).unref();
        }),
      ]);
      assert.equal(status, 200);
      assert.equal(exact.state, "draft");
      assert.equal(exact.proposal_id, proposal);
      assert.equal(exact.revision, gate.version);
      assert.ok(await tab.apply.isDisabled());
      assert.deepEqual(writes, []);
      return exact;
    }
    async function release(gate) {
      const delivery = page.waitForResponse(
        (response) => new URL(response.url()).pathname === gate.path,
      );
      gate.release.resolve();
      assert.equal((await (await delivery).json()).revision, gate.version);
    }

    const v1 = holdExact(first.peer, revision);
    await first.apply.click();
    const old = await started(v1, first);
    const revised = await fetch(`${config.backend}${v1.path}`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${tokens[0]}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        revision,
        operations: old.operations.map((operation) => ({
          ...operation,
          changes: { ...operation.changes, name: "Revised shared model" },
        })),
      }),
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(revised.status, 200);
    assert.equal((await revised.json()).revision, appliedRevision);
    // The connector normally refreshes on window focus or its polling interval.
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.waitForFunction(
      ({ appliedRevision, pinId }) => {
        const preview = window.readReviewFrame?.();
        return (
          preview?.selected?.id === pinId &&
          preview?.proposalRevision === appliedRevision &&
          preview?.applyEnabled
        );
      },
      { appliedRevision, pinId: first.peer.id },
    );
    await first.ownThread.waitFor();
    checkpoints.push("open A: v2 enabled while v1 GET held");

    await first.before.click();
    assert.equal(await first.before.getAttribute("aria-pressed"), "true");
    await frame(first, original, reviewed, "before-v2", false);
    const before = holdExact(first.peer, appliedRevision);
    await first.apply.click();
    await started(before, first);
    await page.getByRole("button", { name: "Close comment" }).click();
    await first.ownThread.waitFor({ state: "detached" });
    const second = await selectThread(first.who, page, peers[1]);
    assert.equal(await second.after.getAttribute("aria-pressed"), "true");
    await frame(second, replacement, reviewed, "after-v2", true);
    const after = holdExact(second.peer, appliedRevision);
    await second.apply.focus();
    await page.keyboard.press("Space");
    await started(after, second);
    checkpoints.push("A Before → B After: exact B GET started while A held");
    await release(v1);
    await release(before);
    assert.ok(await second.apply.isDisabled());
    await second.apply.evaluate((button) => button.click());
    assert.deepEqual(writes, []);
    assert.deepEqual(
      requests
        .filter(
          ({ method, path }) =>
            method === "GET" && [v1.path, after.path].includes(path),
        )
        .map(({ path }) => path),
      [v1.path, before.path, after.path],
    );
    checkpoints.push("both retired GETs delivered; B stayed disabled; 0 POSTs");
    allowRetirementApply = true;
    await release(after);
    await page.getByText("Scene proposal applied.", { exact: true }).waitFor();
    await frame(second, replacement, nextRevision, "saved-v2", true);
    await second.ownThread.waitFor();
    await second.apply.waitFor({ state: "detached" });
    await second.after.waitFor({ state: "detached" });
    checkpoints.push("one B v2 POST; saved successor rendered");
  }

  if (mode === "capture") await mkdir(evidence, { recursive: true });
  if (mode === "guest" || mode === "capture") {
    const guest = await open("guest", peers[1]);
    await compare(guest);
    assert.equal(await guest.apply.count(), 0);
    assert.equal(
      await guest.page.getByRole("button", { name: /^Send$/ }).count(),
      0,
    );
    assert.ok(
      requests.some(
        (r) => r.who === "guest" && r.path === scoped && r.status === 200,
      ),
      "signed-out After must load the proposal's scoped bytes",
    );
    const guestReads = requests.filter((r) => r.who === "guest");
    assert.ok(
      guestReads.some((r) => r.path === originalPath && r.status === 200),
    );
    assert.deepEqual(
      guestReads.filter(
        (r) =>
          r.path === `${projectPath}/comment-scene-diffs` ||
          (r.path.startsWith("/api/v1/library/") && r.path !== originalPath),
      ),
      [],
    );
    await guest.page.context().close();
  }
  if (retirement) {
    await verifyRetirement();
  } else if (mode !== "guest") {
    assert.ok(tokens[0] && tokens[1] && tokens[0] !== tokens[1]);
    const first = await open("editor-a", peers[0], tokens[0]);
    await compare(first);
    const second = await open("editor-b", peers[1], tokens[1]);
    await compare(second);
    assert.equal(await first.apply.isEnabled(), true);
    assert.equal(await second.apply.isEnabled(), true);
    if (mode === "apply") {
      await second.before.click();
      await frame(second, original, reviewed, "before", false);
      const currentPeerThreads = [first, second].map(({ page, peer }) =>
        page.waitForResponse(
          (response) =>
            new URL(response.url()).pathname ===
              `${projectPath}/comment-pins/${peer.id}/thread` &&
            response.status() === 200 &&
            response.headers().etag === `"${nextRevision}"`,
        ),
      );
      await second.apply.click();
      await second.page
        .getByText("Scene proposal applied.", { exact: true })
        .waitFor();
      await Promise.all(currentPeerThreads);
      for (const tab of [second, first]) {
        await frame(tab, replacement, nextRevision, "saved", true);
        await tab.ownThread.waitFor();
        await tab.apply.waitFor({ state: "detached" });
        await tab.after.waitFor({ state: "detached" });
      }
    }
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(
    writes,
    writeMode
      ? [
          {
            who: "editor-b",
            method: "POST",
            path: applyPath,
            etag: `"${reviewed}"`,
            body: expectedRequest,
            status: 200,
            receipt: {
              revision: appliedRevision,
              reviewed_scene_revision: reviewed,
              applied_scene_revision: nextRevision,
            },
          },
        ]
      : [],
  );
  const result = {
    mode,
    project,
    proposal,
    reviewed,
    revision,
    peers: peers.map((peer) => peer.id),
    writes,
    captures,
    checkpoints,
  };
  if (mode === "capture")
    await writeFile(`${evidence}/frames.json`, JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result));
} catch (error) {
  if (retirement)
    console.error(JSON.stringify({ checkpoints, requests, writes }));
  throw error;
} finally {
  for (const { release } of heldReads) release.resolve();
  for (const context of browser?.contexts() ?? []) {
    for (const page of context.pages())
      await page.unrouteAll({ behavior: "ignoreErrors" });
  }
  await browser?.close();
  await server.close();
}
