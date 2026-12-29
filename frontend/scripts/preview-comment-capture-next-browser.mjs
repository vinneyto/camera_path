import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright";
import {
  installAfterSettlement,
  installPreviewPlacementTrace,
} from "./comment-after-send-witness.mjs";
import {
  finishDiscoveryRoute,
  matchesDiscoveryHold,
  withResponseWaits,
} from "./preview-capture-network.mjs";

const cfg = JSON.parse(process.env.CP_NEXT_PREVIEW_CAPTURE_CONFIG);
const {
  origin,
  project,
  source,
  proposal,
  proposalObject,
  proposalRevision,
  sendCount,
  held,
  output,
} = cfg;
assert.equal(new URL(origin).hostname, "127.0.0.1");
const api = `/api/v1/projects/${project}`;
const create = `${api}/comment-pins/thread`;
const pending = `${api}/comment-scene-diffs`;
const sceneList = `${api}/scene-objects`;
const staleRevisionName = "Synthetic revision advance";
const browser = await chromium.launch({
  executablePath: process.env.CP_EDITOR_CHROMIUM_PATH,
  args: ["--enable-unsafe-swiftshader", "--use-angle=swiftshader"],
});
const writes = [];
const violations = [];
const completed = [];
const cameras = [];
const placements = [];
const phases = [];
const gates = [];
const discoveryIds = new WeakMap();
const interceptions = new Map();
const routingFailure = Promise.withResolvers();
const routeErrors = [];
const exerciseLifetime = new AbortController();
const projectRevisions = new Set();
let lastDiscoveryId = 0;
let permit;
let page;
async function reached(promise, message) {
  const abort = AbortSignal.timeout(16000);
  return Promise.race([
    promise,
    new Promise((_, reject) =>
      abort.addEventListener("abort", () => reject(new Error(message)), {
        once: true,
      }),
    ),
  ]);
}
function holdDiscovery(revision, { afterRequestId = 0, identity } = {}) {
  const release = Promise.withResolvers();
  const gate = {
    revision,
    afterRequestId,
    identity,
    release,
    changed: Promise.withResolvers(),
    outstanding: new Map(),
    canceled: [],
    released: false,
  };
  gates.push(gate);
  return gate;
}
function notifyHold(gate) {
  gate.changed.resolve();
  gate.changed = Promise.withResolvers();
}
async function waitForHeld(gate, afterId = 0) {
  const active = async () => {
    for (;;) {
      assert.ok(!gate.released, `Discovery gate ${gate.revision} is closed`);
      const held = [...gate.outstanding.values()].findLast(
        ({ proof, signal }) => !signal.aborted && proof.requestId > afterId,
      );
      if (held) return held;
      await gate.changed.promise;
    }
  };
  return reached(
    active(),
    `No active real discovery held at revision ${gate.revision}`,
  );
}
function activeHoldId(held) {
  if (!held) return null;
  const { gate, request, proof, signal } = held;
  return !signal.aborted &&
    !gate.released &&
    gate.outstanding.get(request) === held
    ? proof.requestId
    : null;
}
function releaseDiscovery(gate) {
  gate.released = true;
  gate.release.resolve();
  notifyHold(gate);
}
async function exercise() {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 660 },
    serviceWorkers: "block",
  });
  await context.route("**/*", (route) =>
    new URL(route.request().url()).origin === origin
      ? route.continue()
      : route.abort(),
  );
  await context.routeWebSocket("**/*", (route) => {
    if (new URL(route.url()).host === new URL(origin).host)
      route.connectToServer();
    else void route.close();
  });
  await context.addCookies([
    {
      name: "camera-path-session",
      value: process.env.CP_NEXT_PREVIEW_CAPTURE_TOKEN,
      url: origin,
      httpOnly: true,
    },
  ]);
  await context.addInitScript(installPreviewPlacementTrace);
  await context.addInitScript(installAfterSettlement, {
    discovery: pending,
    placement: true,
  });
  await context.addInitScript(() => {
    const sample = document.createElement("canvas");
    sample.width = 80;
    sample.height = 52;
    const ctx = sample.getContext("2d", { willReadFrequently: true });
    window.samplePreviewCapture = (canvas) => {
      ctx.clearRect(0, 0, 80, 52);
      ctx.drawImage(canvas, 0, 0, 80, 52);
      const bytes = ctx.getImageData(0, 0, 80, 52).data;
      const green = new Set();
      let blue = 0;
      for (let i = 0; i < bytes.length; i += 4) {
        const [r, g, b, a] = bytes.subarray(i, i + 4);
        if (a < 240) continue;
        if (g > 80 && g > 2 * r && g > 2 * b) green.add(i / 4);
        if (b > 80 && b > 1.5 * r && b > 1.2 * g) blue++;
      }
      const rect = canvas.getBoundingClientRect();
      const points = [];
      for (const i of green) {
        if (
          ![-81, -80, -79, -1, 0, 1, 79, 80, 81].every((n) => green.has(i + n))
        )
          continue;
        const x = Math.round(rect.left + (((i % 80) + 0.5) * rect.width) / 80);
        const y = Math.round(
          rect.top + ((Math.floor(i / 80) + 0.5) * rect.height) / 52,
        );
        if (document.elementFromPoint(x, y) === canvas) points.push({ x, y });
      }
      return { green: green.size, blue, points };
    };
    window.previewCaptureHits = [];
    // Count the existing comparison queue deadline, not rAF activity (which
    // can also occur during an ordinary retained-buffer photo). Do not alter it.
    window.previewCaptureQueue = null;
    const setTimeout = window.setTimeout;
    window.setTimeout = function (callback, delay, ...args) {
      if (
        window.previewCaptureQueue !== null &&
        delay === 4000 &&
        new Error().stack?.includes(".queueCapture")
      )
        window.previewCaptureQueue++;
      return Reflect.apply(setTimeout, this, [callback, delay, ...args]);
    };
    window.addEventListener(
      "pointerup",
      (event) => {
        if (event.ctrlKey && event.target === window.previewCaptureViewport)
          window.previewCaptureHits.push(event.isTrusted);
      },
      true,
    );
  });
  page = await context.newPage();
  page.setDefaultTimeout(16000);
  page.on("pageerror", (error) => violations.push(error.message));
  if (held) {
    // Observe the actual browser's project stream without intercepting it.
    const stream = await context.newCDPSession(page);
    const projectStreams = new Set();
    stream.on("Network.requestWillBeSent", ({ requestId, request }) => {
      if (request.url === `${origin}${api}/events`)
        projectStreams.add(requestId);
    });
    stream.on(
      "Network.eventSourceMessageReceived",
      ({ requestId, eventName, data }) => {
        if (!projectStreams.has(requestId) || eventName !== "project-revision")
          return;
        try {
          const { revision } = JSON.parse(data);
          assert.ok(Number.isSafeInteger(revision));
          projectRevisions.add(revision);
        } catch {
          violations.push("Invalid project-revision event in the held fixture");
        }
      },
    );
    await stream.send("Network.enable");
  }
  page.on("requestfailed", (request) => {
    const interception = interceptions.get(request);
    if (!interception || interception.controller.signal.aborted) return;
    interception.controller.abort();
    for (const gate of gates) {
      if (gate.outstanding.has(request))
        gate.canceled.push(discoveryIds.get(request));
    }
  });
  await page.route(`${origin}/api/v1/**`, async (route) => {
    const request = route.request();
    if (request.method() === "GET") {
      if (new URL(request.url()).pathname !== pending) return route.continue();
      const requestId = ++lastDiscoveryId;
      discoveryIds.set(request, requestId);
      if (
        !gates.some((gate) => !gate.released && requestId > gate.afterRequestId)
      )
        return route.continue();
      const controller = new AbortController();
      const { signal } = controller;
      const done = finishDiscoveryRoute(
        route,
        signal,
        async (response, canceled) => {
          const data = await response.json();
          if (signal.aborted) return;
          const gate = gates.find((gate) =>
            matchesDiscoveryHold(gate, requestId, data),
          );
          if (!gate) return;
          const peer = completed[0]?.pin;
          const entry = data.proposals.find(
            ({ proposal_id }) => proposal_id === proposal,
          );
          assert.equal(entry?.revision, proposalRevision);
          assert.ok(peer && entry.pin_ids.includes(peer));
          const proof = {
            requestId,
            revision: data.scene_revision,
            proposalRevision: entry.revision,
            includesCommittedPin: true,
          };
          gate.outstanding.set(request, { gate, request, proof, signal });
          notifyHold(gate);
          try {
            await Promise.race([gate.release.promise, canceled]);
          } finally {
            gate.outstanding.delete(request);
            notifyHold(gate);
          }
        },
      );
      interceptions.set(request, { controller, done });
      try {
        await done;
      } catch (error) {
        routeErrors.push({ requestId, error: error.stack ?? String(error) });
        routingFailure.resolve(error);
      } finally {
        interceptions.delete(request);
      }
      return;
    }
    const allowed = permit;
    permit = undefined; // one dispatch; do not retry an uncertain Send
    const reject = () => {
      violations.push(
        `Unexpected write ${request.method()} ${new URL(request.url()).pathname}`,
      );
      return route.abort();
    };
    if (
      !allowed ||
      request.method() !== "POST" ||
      new URL(request.url()).pathname !== create
    )
      return reject();
    const body = request.postDataJSON();
    if (
      !body ||
      request.headers()["if-match"] !== allowed.etag ||
      body.text !== allowed.text ||
      body.preview_hit?.proposal_id !== proposal ||
      body.preview_hit?.revision !== proposalRevision ||
      typeof body.client_message_id !== "string" ||
      body.annotation !== undefined ||
      !Number.isFinite(body.position?.[2]) ||
      Math.abs(body.position[2] - 0.2) > 0.0001
    )
      return reject();
    writes.push(body.client_message_id);
    return route.continue();
  });
  const button = (name) => page.getByRole("button", { name, exact: true });
  const field = page.getByRole("textbox", {
    name: "Comment message",
    exact: true,
  });
  const viewport = page.locator(
    "[data-project-scene] [data-scene-input-surface] canvas[data-engine]",
  );
  let scene;
  // The actual copied pixels are appended to the aria-hidden backdrop; the
  // separate, labelled canvas is the transparent stroke/input layer.
  const annotation = page.locator(
    "[data-scene-annotation] div[aria-hidden=true] > canvas",
  );
  const banner = page.getByText(/Your draft is still here\./);
  const draft = page.getByRole("complementary", {
    name: "New comment",
    exact: true,
  });
  const observe = (criteria, operate) =>
    withResponseWaits(page, criteria, operate, {
      parentSignal: exerciseLifetime.signal,
    });
  const pointerSites = [];
  const browserTurn = () =>
    page.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        ),
    );
  async function waitForStableHold(gate, afterId) {
    return reached(
      (async () => {
        for (;;) {
          const held = await waitForHeld(gate, afterId);
          // Both canonical GETs can finish on the wire before the connector
          // has observed their paired cache state. Let that UI turn retire
          // earlier requests; do not retry an actual camera click.
          await browserTurn();
          if (activeHoldId(held) === held.proof.requestId) return held;
        }
      })(),
      `No stable real discovery at revision ${gate.revision}`,
    );
  }
  async function waitForPixels(after) {
    await page.waitForFunction(
      ({ canvas, after }) => {
        if (!canvas.isConnected) return false;
        const { green, blue, points } = window.samplePreviewCapture(canvas);
        return (
          blue >= 18 &&
          (after ? green >= 18 && points.length > 10 : green === 0)
        );
      },
      { canvas: scene, after },
    );
  }
  const placementScope = (revision) => ({
    project,
    revision,
    peers: [source, ...completed.map(({ pin }) => pin)],
    object: proposalObject,
    proposal,
    proposalRevision,
  });
  function actWhileLive(dispatch) {
    exerciseLifetime.signal.throwIfAborted();
    return dispatch();
  }
  async function boundedPlacementRead(read, timeout) {
    const signal = AbortSignal.any([
      exerciseLifetime.signal,
      AbortSignal.timeout(timeout),
    ]);
    signal.throwIfAborted();
    const canceled = Promise.withResolvers();
    const cancel = () => canceled.reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
    try {
      return await Promise.race([
        Promise.resolve().then(() => {
          signal.throwIfAborted();
          return read();
        }),
        canceled.promise,
      ]);
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  }
  async function waitForPlacement(expected, successor) {
    const args = { canvas: scene, expected, successor };
    try {
      return await boundedPlacementRead(async () => {
        const handle = await page.waitForFunction(
          ({ canvas, expected, successor }) =>
            window.afterSettlement.inspectPlacement(canvas, expected, successor)
              .ready,
          args,
        );
        try {
          return await handle.jsonValue();
        } finally {
          await handle.dispose();
        }
      }, 16000);
    } catch (cause) {
      exerciseLifetime.signal.throwIfAborted();
      const last = await boundedPlacementRead(
        () =>
          page.evaluate(
            ({ canvas, expected, successor }) =>
              window.afterSettlement.inspectPlacement(
                canvas,
                expected,
                successor,
              ),
            args,
          ),
        1000,
      ).catch(() => null);
      exerciseLifetime.signal.throwIfAborted();
      throw new Error(
        `${successor ? "The held duplicate must not retire the admitted ordinary successor" : "No current ordinary After before placement"} at revision ${expected.revision}: ${JSON.stringify(last)}`,
        { cause },
      );
    }
  }
  async function place(i, revision, held, successor) {
    const expected = placementScope(revision);
    await waitForPlacement(expected, successor);
    exerciseLifetime.signal.throwIfAborted();
    await waitForPixels(true);
    const { points } = await scene.evaluate((canvas) =>
      window.samplePreviewCapture(canvas),
    );
    const sites = points.filter(({ x, y }) =>
      pointerSites.every((p) => Math.hypot(p.x - x, p.y - y) >= 30),
    );
    const p = sites[Math.floor(sites.length * [0.26, 0.75, 0.52, 0.9][i])];
    assert.ok(p, "Expected an exposed interior hit on the proposal-only mesh");
    pointerSites.push(p);
    const receipt = {
      index: i,
      point: p,
      heldRequest: held?.proof.requestId ?? null,
      writesBefore: writes.length,
      draftOpened: false,
    };
    placements.push(receipt);
    const previousHits = await page.evaluate(
      ({ index, point, placementId }) => {
        try {
          window.previewPlacementTrace?.arm(
            index,
            window.previewCaptureViewport,
            point,
            placementId,
          );
        } catch {
          // A missing diagnostic owner must not prevent the original gesture.
        }
        return window.previewCaptureHits.length;
      },
      { index: i, point: p, placementId: proposalObject },
    );
    try {
      if (held) assert.equal(activeHoldId(held), held.proof.requestId);
      await actWhileLive(() => page.keyboard.down("Control"));
      try {
        await actWhileLive(() => page.mouse.move(p.x, p.y));
        await page.evaluate(() => new Promise(requestAnimationFrame));
        receipt.readyAtClick = await waitForPlacement(expected, successor);
        receipt.holdAtClick = activeHoldId(held);
        if (held) assert.equal(receipt.holdAtClick, held.proof.requestId);
        await actWhileLive(() => page.mouse.click(p.x, p.y));
      } finally {
        await page.keyboard.up("Control");
      }
      exerciseLifetime.signal.throwIfAborted();
      await draft.waitFor();
      exerciseLifetime.signal.throwIfAborted();
      receipt.draftOpened = true;
      if (held) assert.equal(activeHoldId(held), held.proof.requestId);
      assert.deepEqual(
        await page.evaluate(
          (from) => window.previewCaptureHits.slice(from),
          previousHits,
        ),
        [true],
      );
    } finally {
      receipt.holdAtResult = activeHoldId(held);
      receipt.writesAfter = writes.length;
    }
    exerciseLifetime.signal.throwIfAborted();
  }
  async function photo(phase, text, expectCopy, held) {
    exerciseLifetime.signal.throwIfAborted();
    const writesBefore = writes.length;
    assert.equal(await field.inputValue(), text);
    // Sample the renderer's actual drawing buffer and rect before annotation
    // hides the input surface and mounts two other canvases.
    const live = expectCopy
      ? await scene.evaluate((canvas) => {
          const { green, blue } = window.samplePreviewCapture(canvas);
          const { x, y, width, height } = canvas.getBoundingClientRect();
          return { green, blue, bounds: { x, y, width, height } };
        })
      : null;
    await page.evaluate(() => (window.previewCaptureQueue = 0));
    const heldAtClick = activeHoldId(held);
    if (held)
      assert.equal(
        heldAtClick,
        held.proof.requestId,
        `${phase} lost its GET before click`,
      );
    await actWhileLive(() => button("Screenshot").click());
    await page
      .getByLabel("Annotation canvas", { exact: true })
      .or(banner)
      .first()
      .waitFor();
    const heldAtResult = activeHoldId(held);
    const queued = await page.evaluate(() => {
      const queued = window.previewCaptureQueue;
      window.previewCaptureQueue = null;
      return queued;
    });
    const error = (await banner.allTextContents()).join("; ");
    const mode =
      queued === 1 && !error
        ? "queued-comparison"
        : queued === 0 &&
            error ===
              "The scene comparison is not ready to capture. Your draft is still here."
          ? "comparison-admission-refused"
          : "unexpected";
    const receipt = {
      phase,
      queued,
      error,
      mode,
      live,
      raster: null,
      heldAtClick,
      heldAtResult,
      writesBefore,
      writesAfter: writes.length,
      draftPreserved: false,
    };
    cameras.push(receipt);
    if (!error) {
      receipt.raster = await annotation.evaluate((canvas) => {
        const { green, blue } = window.samplePreviewCapture(canvas);
        return { green, blue, width: canvas.width, height: canvas.height };
      });
      await actWhileLive(() => button("Close annotation").click());
    }
    receipt.draftPreserved = (await field.inputValue()) === text;
    assert.equal(receipt.draftPreserved, true);
    assert.equal(receipt.writesAfter, receipt.writesBefore);
    if (held)
      assert.equal(
        heldAtResult,
        heldAtClick,
        `${phase} lost its GET before result`,
      );
    assert.equal(
      mode,
      expectCopy ? "queued-comparison" : "comparison-admission-refused",
      JSON.stringify(receipt),
    );
    if (expectCopy) {
      const { raster } = receipt;
      assert.ok(
        raster.green >= 18 &&
          raster.blue >= 18 &&
          raster.width > 0 &&
          raster.height > 0,
        `Expected frozen After pixels: ${JSON.stringify(raster)}`,
      );
      assert.ok(
        live.green >= 18 &&
          live.blue >= 18 &&
          live.bounds.width > 0 &&
          live.bounds.height > 0,
        `Expected live After control before the camera click: ${JSON.stringify(live)}`,
      );
    } else assert.equal(await annotation.count(), 0);
  }
  await page.goto(`${origin}/projects/${project}/comment/${source}`, {
    waitUntil: "domcontentloaded",
    timeout: 60000,
  });
  await actWhileLive(() => button("After").click());
  await page.waitForFunction(
    () => window.editor?.getStatus().state === "ready",
  );
  scene = await viewport.elementHandle();
  await scene.evaluate((canvas) => {
    window.previewCaptureViewport = canvas;
  });
  await page.evaluate(async () => {
    await window.editor.waitForFrame();
    window.editor.setCamera({
      ...window.editor.getCamera(),
      position: [-1.05, 0, 6],
      target: [-1.05, 0, 0],
      fov: 42,
      zoom: 1,
    });
    await window.editor.waitForFrame();
  });
  await waitForPixels(true);
  await actWhileLive(() => button("Before").click());
  await waitForPixels(false);
  await actWhileLive(() => button("After").click());
  await waitForPixels(true);
  await actWhileLive(() => button("Close comment").click());
  for (let i = 0; i < sendCount; i++) {
    const baseRevision = cfg.sceneRevision + i;
    await place(i, baseRevision);
    const text = `Preview text-only Send ${i + 1}`;
    await actWhileLive(() => field.fill(text));
    await observe(
      [
        [
          "the Send receipt",
          (response) =>
            new URL(response.url()).pathname === create &&
            response.request().method() === "POST",
        ],
        // Observe the application's real discovery refresh; do not fill its cache.
        [
          "the post-Send discovery",
          async (response) =>
            new URL(response.url()).pathname === pending &&
            response.request().method() === "GET" &&
            response.ok() &&
            (await response.json()).scene_revision === baseRevision + 1,
        ],
      ],
      async (signal, [saved]) => {
        signal.throwIfAborted();
        permit = { text, etag: `"${baseRevision}"` };
        await actWhileLive(() => button("Send comment").click());
        const response = await saved;
        assert.equal(response.status(), 201);
        assert.equal(response.headers().etag, `"${baseRevision + 1}"`);
        const { pin, message } = await response.json();
        signal.throwIfAborted();
        assert.equal(message.text, text);
        assert.equal(message.annotation, null);
        completed.push({
          pin: pin.id,
          message: message.id,
          etag: response.headers().etag,
        });
        // Focus is a read-only refresh trigger if invalidation did not itself fetch.
        await page
          .getByLabel("Comment history")
          .getByText(text, { exact: true })
          .waitFor();
        signal.throwIfAborted();
        await page.evaluate(() => {
          window.dispatchEvent(new Event("visibilitychange"));
          window.dispatchEvent(new Event("focus"));
        });
      },
    );
    await button("After").waitFor();
    // This camera contract intentionally starts after After is visible again.
    // No claim about continuity or loader activity during the Sends.
    await waitForPixels(true);
    await actWhileLive(() => button("Close comment").click());
  }
  const unsent = "Keep this unsent After draft";
  const revision = cfg.sceneRevision + sendCount;
  if (!held) {
    await place(sendCount, revision);
    await actWhileLive(() => field.fill(unsent));
    await photo("settled", unsent, true);
  } else {
    // Let the first discover/confirm pair and its native successor complete.
    // The routing watermark comes *after* that browser witness: no request
    // already enrolled (including that pair) can count as the duplicate.
    const successor = await waitForPlacement(placementScope(revision));
    const afterRequestId = lastDiscoveryId;
    const current = holdDiscovery(revision, {
      afterRequestId,
      identity: successor.identity,
    });
    await actWhileLive(() =>
      page.evaluate(() => window.dispatchEvent(new Event("focus"))),
    );
    const currentRead = await waitForStableHold(current, afterRequestId);
    phases.push({
      label: "current-read-held",
      ...currentRead.proof,
      afterRequestId,
      successor,
    });
    // A native hit must be admitted during the held duplicate read, not before.
    await place(sendCount, revision, currentRead, successor);
    await actWhileLive(() => field.fill(unsent));
    await photo("current-held", unsent, true, currentRead);
    releaseDiscovery(current);

    // The real project-revision stream owns the canonical refresh after the
    // PATCH. A focus-driven discovery would race that refresh and could let a
    // second set of canonical reads retire the GET during the camera click.
    const stale = holdDiscovery(revision + 1);
    const [read, metadata] = await observe(
      [
        [
          "the newer scene",
          (response) =>
            new URL(response.url()).pathname === sceneList &&
            response.request().method() === "GET" &&
            response.ok() &&
            response.headers().etag === `"${revision + 1}"`,
        ],
        [
          "the newer metadata",
          (response) =>
            new URL(response.url()).pathname === api &&
            response.request().method() === "GET" &&
            response.ok() &&
            response.headers().etag === `"${revision + 1}"`,
        ],
      ],
      async (signal) => {
        // Separate request actor, not a camera/page write. Keep the saved scene
        // and proposal unchanged while making the owning native hit stale.
        // APIRequestContext does not add the browser's Origin header.
        signal.throwIfAborted();
        const advanceUrl = new URL(api, origin);
        const advance = await actWhileLive(() =>
          context.request.patch(advanceUrl.href, {
            headers: { Origin: advanceUrl.origin, "If-Match": `"${revision}"` },
            data: { name: staleRevisionName },
            maxRetries: 0,
          }),
        );
        signal.throwIfAborted();
        const advanceProof = {
          label: "independent-advance",
          status: advance.status(),
          etag: advance.headers().etag ?? null,
        };
        phases.push(advanceProof);
        const {
          name,
          revision: persistedRevision,
          detail,
        } = await advance.json();
        signal.throwIfAborted();
        Object.assign(advanceProof, {
          name,
          revision: persistedRevision,
          detail,
        });
        assert.equal(advanceProof.status, 200, JSON.stringify(advanceProof));
        assert.equal(advanceProof.etag, `"${revision + 1}"`);
        assert.equal(name, staleRevisionName);
        assert.equal(persistedRevision, revision + 1);
      },
    );
    assert.equal(await read.finished(), null);
    assert.equal(await metadata.finished(), null);
    // Witness the newer canonical commit without requesting a readable frame:
    // a display-only or unreadable viewport must not hold up the refusal test.
    await page
      .getByRole("heading", { name: staleRevisionName, exact: true })
      .waitFor();
    assert.ok(
      projectRevisions.has(revision + 1),
      "Missing the real project-revision event",
    );
    phases.push({ label: "project-revision-event", revision: revision + 1 });
    // Let the connector's canonical-query subscription start its own delayed
    // refresh. A second artificial focus here could cancel that very request.
    const staleRead = await waitForStableHold(
      stale,
      currentRead.proof.requestId,
    );
    phases.push({
      label: "stale-read-held",
      ...staleRead.proof,
      sceneEtag: read.headers().etag,
      metadataEtag: metadata.headers().etag,
    });
    // Exercise the existing valid draft after its presentation was retired.
    // Do not require #499's display continuity (or that green disappears).
    await photo("stale-held", unsent, false, staleRead);

    const [confirmation] = await observe(
      [
        [
          "the post-release confirmation",
          async (response) => {
            if (
              !(
                discoveryIds.get(response.request()) > staleRead.proof.requestId
              ) ||
              !response.ok()
            )
              return false;
            // The connector rereads discovery after resolving the asset identity.
            return (await response.json()).scene_revision === revision + 1;
          },
        ],
      ],
      async () => {
        releaseDiscovery(stale);
        const released = await staleRead.request.response();
        assert.ok(released?.ok(), "The exact delayed discovery must finish");
        assert.equal(await released.finished(), null);
      },
    );
    await browserTurn();
    phases.push({
      label: "stale-read-released",
      revision: revision + 1,
      requestId: staleRead.proof.requestId,
      confirmationRequestId: discoveryIds.get(confirmation.request()),
    });
    // The old hit may not borrow authority from a replacement presentation.
    // Keep its text witness, then explicitly re-place on the fresh After.
    assert.equal(await field.inputValue(), unsent);
    await actWhileLive(() => button("Close comment").click());
    await place(sendCount + 1, revision + 1);
    await actWhileLive(() => field.fill(unsent));
    await photo("fresh-retry", unsent, true);
  }
  assert.equal(writes.length, sendCount);
  assert.deepEqual(violations, []);
}

let firstFailure;
try {
  await Promise.race([
    exercise(),
    routingFailure.promise.then((error) => {
      throw error;
    }),
  ]);
} catch (error) {
  firstFailure = error;
  exerciseLifetime.abort(error);
}
if (firstFailure && page)
  await page
    .screenshot({
      path: join(output, "preview-capture-failure.png"),
      timeout: 3000,
    })
    .catch(() => {});
const discovery = gates.map((gate) => ({
  revision: gate.revision,
  canceled: gate.canceled,
  outstanding: [...gate.outstanding.values()].map(({ proof }) => proof),
}));
exerciseLifetime.abort();
const remaining = [...interceptions.values()];
for (const { controller } of remaining) controller.abort();
for (const gate of gates) releaseDiscovery(gate);
await Promise.allSettled(remaining.map(({ done }) => done));
// Route callbacks record terminal failures even during teardown.
if (routeErrors.length) firstFailure ??= await routingFailure.promise;
// Collection stops the observer immediately, so start it only after the
// failure screenshot and the original route cleanup, while the page is open.
const collected =
  page && placements.length
    ? await Promise.race([
        page
          .evaluate(() => window.previewPlacementTrace?.collect())
          .catch(() => null),
        new Promise((resolve) =>
          AbortSignal.timeout(1000).addEventListener(
            "abort",
            () => resolve(null),
            { once: true },
          ),
        ),
      ])
    : null;
for (const receipt of placements)
  receipt.trace =
    collected?.find(({ index }) => index === receipt.index) ?? null;
const cleanupErrors = [];
try {
  await browser.close();
} catch (error) {
  cleanupErrors.push(error.stack ?? String(error));
  firstFailure ??= error;
}
try {
  await writeFile(
    join(output, "browser.json"),
    JSON.stringify(
      {
        writes,
        violations,
        completed,
        cameras,
        placements,
        phases,
        discovery,
        projectRevisions: [...projectRevisions],
        routeErrors,
        cleanupErrors,
        failure: firstFailure && (firstFailure.stack ?? String(firstFailure)),
      },
      null,
      2,
    ),
  );
} catch (error) {
  console.error(error);
  firstFailure ??= error;
}
if (firstFailure) throw firstFailure;
