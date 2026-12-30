import assert from "node:assert/strict";
import {
  access,
  link,
  readFile,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";
import {
  annotationGlbTransfers,
  annotationPayload,
  assertAnnotationGlbBoundary,
  compareAnnotationPixels,
  drawAnnotation,
  heldAnnotationProblem,
  observeAnnotationInput,
  recordAnnotationHold,
  reopenAnnotation,
} from "./comment-after-send-annotation.mjs";
import {
  discoveryGates,
  installAfterSendActivation,
  installAfterSettlement,
} from "./comment-after-send-witness.mjs";

// Synthetic text/annotation fixture. The natural revision refresh and real 201 are
// held independently; neither the reads nor the accepted writes are fabricated.
const cfg = JSON.parse(process.env.CP_AFTER_CONFIG);
const { origin, project, source, output, texts } = cfg;
const annotated = cfg.annotated === true;
if (annotated) assert.equal(texts.length, 1);
assert.equal(origin, `http://127.0.0.1:${new URL(origin).port}`);
const api = `/api/v1/projects/${project}`;
const create = `${api}/comment-pins/thread`;
const discovery = `${api}/comment-scene-diffs`;
const canvasSelector = "[data-project-scene] canvas";
const binaryRequests = [];
const binaryResponses = [];
const writes = [];
const forwarded = [];
const faults = [];
const sends = [];
const checks = {
  writes,
  forwarded,
  sends,
  faults,
  binaryRequests,
  binaryResponses,
};
const initialRevision = Number(cfg.etag.slice(1, -1));
const gates = discoveryGates(initialRevision, texts.length);
const inFlight = new Set();
const lifetime = new AbortController();
let active;
let pin;
let message;
let capture;
let page;
let closing = false;
let failure;
let recordReloadCounters;
let annotated201Route;

async function report(name, data, { once = false } = {}) {
  const path = join(output, name);
  const tmp = `${path}.tmp`;
  await writeFile(tmp, JSON.stringify(data, null, 2), {
    flag: once ? "wx" : "w",
  });
  if (!once) return rename(tmp, path);
  try {
    await link(tmp, path);
  } finally {
    await unlink(tmp);
  }
}

function captureDocumentTrace() {
  return page.evaluate(() => ({
    discovery: window.afterSettlement?.discoveryLog(),
    activations: window.afterSendWitness?.activations,
    formSubmits: window.afterSendWitness?.formSubmits,
  }));
}

async function waitForReader(i) {
  const deadline = performance.now() + 16_000;
  const file = join(output, `release-${i}`);
  while (performance.now() < deadline && !lifetime.signal.aborted) {
    try {
      await access(file);
      return;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      await delay(35, undefined, { signal: lifetime.signal });
    }
  }
  throw new Error(
    `Independent HTTP/SQLite verification did not release 201 for Send ${i + 1}`,
  );
}

async function waitForAnnotationReader(identity, deadline) {
  const file = join(output, `reader-${identity.index}.json`);
  let invalid;
  while (performance.now() < deadline && !lifetime.signal.aborted) {
    try {
      const result = JSON.parse(await readFile(file, "utf8"));
      if (
        performance.now() < deadline &&
        result &&
        Object.entries(identity).every(
          ([key, value]) => result[key] === value,
        ) &&
        ((result.verification === "verified" &&
          result.release === "approved" &&
          result.failure === null) ||
          (["verified", "error", "timeout"].includes(result.verification) &&
            result.release === "refused" &&
            typeof result.failure === "string"))
      ) {
        return result;
      }
      invalid = "invalid terminal readback identity or outcome";
    } catch (error) {
      if (error instanceof SyntaxError) invalid = "malformed terminal readback";
      else if (error.code !== "ENOENT")
        invalid = "terminal readback unavailable";
    }
    await delay(35, undefined, { signal: lifetime.signal });
  }
  const error = new Error(
    `Independent HTTP/SQLite verification did not acknowledge Send ${identity.index + 1}${invalid ? ` (${invalid})` : ""}`,
  );
  error.name = "TimeoutError";
  throw error;
}

async function within(promise, message, ms) {
  const timer = new AbortController();
  try {
    return await Promise.race([
      promise,
      delay(ms, undefined, { signal: timer.signal }).then(() =>
        assert.fail(message),
      ),
    ]);
  } finally {
    timer.abort();
  }
}

// Observe ordinary Spark/WebGL draws before the browser discards its backbuffer.
// This read-only probe never invokes a product capture, sets a renderer flag,
// changes the readback guard, or redraws the scene. The tagged GLB is the only
// parse counted, so Before/After controls can warm it without conflating parses
// with actual network transfers.
function observeFrames({ selector, annotated }) {
  const raf = window.requestAnimationFrame.bind(window);
  const dirty = new Set();
  const framebuffer = Symbol("draw framebuffer");
  const owners = new WeakMap();
  const latest = new WeakMap();
  const frames = [];
  const placements = [];
  const clicks = [];
  let owner = 0;
  let count = 0;
  let parses = 0;
  const width = 80,
    height = 52;
  const scratch = document.createElement("canvas");
  scratch.width = width;
  scratch.height = height;
  const ctx = scratch.getContext("2d", { willReadFrequently: true });
  function read(canvas) {
    ctx.clearRect(0, 0, width, height);
    ctx.drawImage(canvas, 0, 0, width, height);
    const pixels = ctx.getImageData(0, 0, width, height).data;
    const green = [],
      blue = [];
    for (let i = 0; i < pixels.length; i += 4) {
      if (pixels[i + 3] < 240) continue;
      const r = pixels[i],
        g = pixels[i + 1],
        b = pixels[i + 2];
      const x = (i / 4) % width,
        y = Math.floor(i / 4 / width);
      if (g > 80 && g > 2 * r && g > 2 * b) green.push([x, y]);
      if (b > 80 && b > 1.5 * r && b > 1.2 * g) blue.push([x, y]);
    }
    const rect = canvas.getBoundingClientRect();
    function coords([x, y]) {
      return [
        rect.x + ((x + 0.5) / width) * rect.width,
        rect.y + ((y + 0.5) / height) * rect.height,
      ];
    }
    // Stop hit-testing once enough of each model is exposed. Verify paint in
    // the real UI, not just pixels behind a panel on the raw canvas.
    function exposed(points) {
      let visible = 0;
      for (const point of points) {
        if (
          document.elementFromPoint(...coords(point)) === canvas &&
          ++visible === 18
        )
          break;
      }
      return visible;
    }
    return {
      ...(annotated && {
        annotationOccludesScene:
          Boolean(
            canvas
              .closest("[data-project-scene]")
              ?.querySelector("[data-scene-annotation]"),
          ) && getComputedStyle(canvas).visibility === "hidden",
      }),
      green,
      exposedGreen: exposed(green),
      exposedBlue: exposed(blue),
      blue: blue.length,
    };
  }
  const witness = {
    frames,
    latest,
    placements,
    clicks,
    phase: null,
    get count() {
      return count;
    },
    get parses() {
      return parses;
    },
  };
  window.afterSendWitness = witness;
  if (annotated) {
    window.addEventListener("pagehide", (event) => {
      void window
        .reportAfterSendPageExit({
          document: performance.timeOrigin,
          parses,
          persisted: event.persisted,
        })
        .catch(() => {});
    });
  }
  window.addEventListener(
    "pointerup",
    (event) => {
      if (event.ctrlKey && event.target.matches?.(selector)) {
        placements.push({
          trusted: event.isTrusted,
          x: event.clientX,
          y: event.clientY,
        });
      }
    },
    true,
  );
  const parse = JSON.parse;
  JSON.parse = function (text) {
    const value = parse.apply(this, arguments);
    if (
      typeof text === "string" &&
      text.includes('"asset-supplied"') &&
      value?.nodes?.[0]?.extras?.sceneObjectID === "asset-supplied"
    )
      parses++;
    return value;
  };
  for (const Type of [
    window.WebGLRenderingContext,
    window.WebGL2RenderingContext,
  ]) {
    if (!Type) continue;
    const bind = Type.prototype.bindFramebuffer;
    Type.prototype.bindFramebuffer = function (target, buffer) {
      const result = bind.apply(this, arguments);
      if (target === this.FRAMEBUFFER || target === this.DRAW_FRAMEBUFFER)
        this[framebuffer] = buffer;
      return result;
    };
    for (const method of [
      "clear",
      "drawArrays",
      "drawElements",
      "drawArraysInstanced",
      "drawElementsInstanced",
    ]) {
      const original = Type.prototype[method];
      if (!original) continue;
      Type.prototype[method] = function () {
        const result = original.apply(this, arguments);
        if (!this[framebuffer] && this.canvas.matches?.(selector))
          dirty.add(this);
        return result;
      };
    }
  }
  window.requestAnimationFrame = (callback) =>
    raf((now) => {
      const started = performance.now();
      const canvas =
        (witness.phase?.startsWith("release-discovery") ||
          witness.phase?.startsWith("before-send")) &&
        document.querySelector(selector);
      const before = canvas && window.afterSettlement.read(canvas);
      const heldCanvas =
        annotated &&
        witness.phase?.startsWith("held-") &&
        document.querySelector(selector);
      const drawBefore =
        heldCanvas && window.afterSettlement.readAnnotationDraw(heldCanvas);
      try {
        return callback(now);
      } finally {
        for (const gl of dirty) {
          if (!owners.has(gl)) owners.set(gl, ++owner);
          const { green, ...paint } = read(gl.canvas);
          const frame = {
            number: ++count,
            owner: owners.get(gl),
            at: performance.now(),
            started,
            nativeBefore: gl.canvas === canvas ? before?.sequence : null,
            observation:
              witness.phase &&
              window.afterSettlement.completed(
                gl.canvas,
                gl.canvas === canvas ? before : null,
                started,
              ),
            phase: witness.phase,
            green: green.length,
            ...paint,
            ...(heldCanvas === gl.canvas && {
              drawBefore,
              drawAfter: window.afterSettlement.readAnnotationDraw(gl.canvas),
            }),
          };
          latest.set(gl.canvas, { ...frame, points: green });
          if (witness.phase) frames.push(frame);
        }
        dirty.clear();
      }
    });
}

const browser = await chromium.launch({
  executablePath: process.env.CP_EDITOR_CHROMIUM_PATH,
  timeout: 15_000,
  args: ["--enable-unsafe-swiftshader", "--use-angle=swiftshader"],
});
try {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 660 },
    deviceScaleFactor: 1,
    serviceWorkers: "block",
  });
  await context.route("**/*", (route) => {
    const request = route.request();
    const local = new URL(request.url()).origin === origin;
    if (local && request.method() === "GET") return route.continue();
    if (request.method() !== "GET")
      faults.push(`Blocked non-fixture ${request.method()}`);
    return route.abort();
  });
  await context.routeWebSocket("**/*", (route) => {
    if (new URL(route.url()).host === new URL(origin).host)
      route.connectToServer();
    else void route.close();
  });
  await context.addCookies([
    {
      name: "camera-path-session",
      value: process.env.CP_AFTER_TOKEN,
      url: origin,
      httpOnly: true,
    },
  ]);
  await context.addInitScript(observeFrames, {
    selector: canvasSelector,
    annotated,
  });
  await context.addInitScript(
    installAfterSettlement,
    annotated ? { discovery, annotated } : discovery,
  );
  await context.addInitScript(installAfterSendActivation, canvasSelector);
  if (annotated)
    await context.addInitScript(observeAnnotationInput, canvasSelector);
  page = await context.newPage();
  page.setDefaultTimeout(13_000);
  page.on("pageerror", (error) => faults.push(error.message));
  page.on("request", (request) => {
    if (
      request.method() === "GET" &&
      new URL(request.url()).pathname === cfg.binary
    ) {
      binaryRequests.push({ at: performance.now(), method: "GET" });
    }
  });
  page.on("response", (response) => {
    if (
      new URL(response.url()).pathname === cfg.binary &&
      response.request().method() === "GET"
    ) {
      binaryResponses.push(response.status());
    }
  });
  page.on("requestfailed", (request) => {
    gates.cancel(request);
  });
  const cdp = await context.newCDPSession(page);
  const documentTransfers = [];
  let awaitingPageExit, latestMainNavigation;
  if (annotated) {
    await page.exposeBinding(
      "reportAfterSendPageExit",
      ({ frame }, snapshot) => {
        if (
          frame === page.mainFrame() &&
          awaitingPageExit?.document === snapshot.document
        ) {
          awaitingPageExit.final = snapshot;
          awaitingPageExit.resolve(snapshot);
        }
      },
    );
    cdp.on("Network.requestWillBeSent", ({ request, loaderId, frameId }) => {
      const url = new URL(request.url);
      if (
        request.method === "GET" &&
        url.origin === origin &&
        url.pathname === cfg.binary
      )
        documentTransfers.push({ loaderId, frameId });
    });
    cdp.on("Page.frameNavigated", ({ frame }) => {
      if (!frame.parentId) latestMainNavigation = frame;
    });
    await cdp.send("Page.enable");
  }
  await cdp.send("Network.enable");
  await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
  const mainDocument = async () =>
    (await cdp.send("Page.getFrameTree")).frameTree.frame;

  const button = (name) => page.getByRole("button", { name, exact: true });
  const field = page.getByRole("textbox", {
    name: "Comment message",
    exact: true,
  });
  const canvas = page.locator(canvasSelector).first();
  // While the native editor intentionally hides the GPU canvas, do not call
  // it exposed. Still require both models on every raw completed draw.
  const unreadable = (f) =>
    annotated && f.annotationOccludesScene
      ? !(f.green >= 18 && f.blue >= 18)
      : !(f.exposedGreen >= 18 && f.exposedBlue >= 18);
  const phase = (name) =>
    page.evaluate((name) => {
      window.afterSendWitness.phase = name;
    }, name);
  async function frameStats() {
    return canvas.evaluate((el) => {
      const { count, parses, latest } = window.afterSendWitness;
      const frame = { ...latest.get(el), points: undefined };
      return { frame, count, parses, pose: window.editor.getCamera() };
    });
  }
  async function completed(n = 4) {
    const before = await page.evaluate(() => window.afterSendWitness.count);
    await page.waitForFunction(
      ([before, n]) => window.afterSendWitness.count >= before + n,
      [before, n],
    );
  }
  async function heldAnnotationFrame(name, expected) {
    const boundary = await within(
      page.evaluate(
        ([selector, phase]) => {
          const w = window.afterSendWitness;
          w.heldCanvas = document.querySelector(selector);
          w.phase = phase;
          return {
            phase,
            at: performance.now(),
            number: w.count,
            canvas: !!w.heldCanvas,
          };
        },
        [canvasSelector, name],
      ),
      `Could not establish ${name} frame boundary`,
      1500,
    );
    assert.ok(boundary.canvas, `No mounted canvas entering ${name}`);
    const deadline = performance.now() + 5500;
    let sample, problem;
    while (performance.now() < deadline) {
      sample = await within(
        page.evaluate((selector) => {
          const el = document.querySelector(selector);
          const w = window.afterSendWitness;
          const observer = window.afterSettlement;
          const live = el && observer.read(el, true);
          const latest = el && w.latest.get(el);
          const frame = latest ? { ...latest, points: undefined } : null;
          return {
            frame,
            previousFrame: w.frames.at(-2),
            count: w.count,
            parses: w.parses,
            pose: live?.pose,
            live,
            sameCanvas: !!el && el === w.heldCanvas,
            draw: el && observer.readAnnotationDraw(el),
            controls: el && observer.readAnnotationControls(el),
          };
        }, canvasSelector),
        `Timed out reading ${name} frame`,
        Math.max(1, deadline - performance.now()),
      );
      problem = heldAnnotationProblem(sample, boundary, expected);
      if (!problem) return { ...sample, boundary };
      if (!sample.sameCanvas) break;
      await delay(35);
    }
    checks.failedHeldSample = { boundary, sample, problem };
    assert.fail(`${name}: ${problem ?? "no completed held frame observed"}`);
  }
  async function ordinaryAnnotationControls(selection) {
    const handle = await page.waitForFunction(
      ([selector, selection]) => {
        const el = document.querySelector(selector);
        const observer = window.afterSettlement;
        const controls = el && observer.readAnnotationControls(el);
        const draw = controls && observer.readAnnotationDraw(el);
        const live = draw && observer.read(el, true);
        return (
          live?.ordinaryAfter &&
          live.rendered &&
          !live.held &&
          draw.presentation === live.presentation &&
          draw.aligned &&
          draw.readOnly === false &&
          draw.captureOnly === false &&
          draw.interactive === true &&
          draw.canEdit === true &&
          draw.pickDisabled === false &&
          controls.selection === selection &&
          controls.placement === true &&
          controls.ordinaryPhoto === "comparison" &&
          controls.comparisonPhoto === "ready" &&
          controls.screenshot === "enabled" &&
          controls.apply.length === 1 &&
          controls.apply[0].enabled &&
          controls.apply[0].visible && { draw, controls }
        );
      },
      [canvasSelector, selection],
      { timeout: 8500 },
    );
    try {
      return await handle.jsonValue();
    } finally {
      await handle.dispose();
    }
  }
  async function colors(after, since = 0) {
    const handle = await page.waitForFunction(
      ([selector, after, since]) => {
        const frame = window.afterSendWitness.latest.get(
          document.querySelector(selector),
        );
        if (!frame || frame.number <= since || frame.exposedBlue < 18)
          return false;
        return (
          (after ? frame.exposedGreen >= 18 : frame.green === 0) && frame.number
        );
      },
      [canvasSelector, after, since],
    );
    try {
      return await handle.jsonValue();
    } finally {
      await handle.dispose();
    }
  }
  async function settledAfter(
    expected,
    { timeout = 8500, continuityAt, recordFrames = false } = {},
  ) {
    const handle = await page.waitForFunction(
      ([selector, expected, requireContinuity, recordFrames]) => {
        const sample = window.afterSettlement.inspectCurrent(
          selector,
          expected,
          requireContinuity,
        );
        if (sample?.decision) {
          if (!recordFrames) return { current: sample.decision };
          const { frames, count, parses } = window.afterSendWitness;
          return { current: sample.decision, frames, count, parses };
        }
        // During a continuity check, only an unchanged painted After renewing
        // its discovery confirmation (or its next paint) may wait.
        return requireContinuity && !sample?.retryable
          ? { reason: sample?.reason }
          : false;
      },
      [canvasSelector, expected, !!continuityAt, recordFrames],
      { timeout },
    );
    try {
      const snapshot = await handle.jsonValue();
      assert.ok(
        snapshot.current,
        `After retired ${continuityAt}: ${snapshot.reason}`,
      );
      return recordFrames ? snapshot : snapshot.current;
    } finally {
      await handle.dispose();
    }
  }
  async function clickSend(send, expected) {
    const deadline = performance.now() + 8500;
    let firstStop;
    function remaining() {
      const time = deadline - performance.now();
      assert.ok(
        time > 0,
        `Send ${send.i + 1}: no fresh click after ${firstStop}`,
      );
      return time;
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      if (firstStop) {
        await settledAfter(expected, { timeout: remaining() }).catch(
          (cause) => {
            throw new Error(
              `Send ${send.i + 1}: no current After after stopped ${firstStop} click`,
              { cause },
            );
          },
        );
        assert.equal(
          await field.inputValue(),
          texts[send.i],
          "Stopped gesture changed the draft",
        );
      }
      await page.evaluate(
        (armed) => {
          const witness = window.afterSendWitness;
          witness.activation = null;
          witness.armedSend = armed;
        },
        { index: send.i, expected },
      );
      await button("Send comment").click({ timeout: remaining() });
      const { activation, formSubmits } = await page.evaluate(() => {
        const w = window.afterSendWitness;
        return { activation: w.activation, formSubmits: w.formSubmits ?? 0 };
      });
      assert.ok(
        activation?.trusted && activation.index === send.i,
        `No trusted Send ${send.i + 1} activation`,
      );
      if (activation.status === "accepted") return;
      firstStop ??= activation.sample?.reason;
      assert.ok(
        activation.status === "stopped" && activation.sample?.retryable,
        `Send ${send.i + 1}: click-time After guard refused ${activation.sample?.reason ?? activation.status}`,
      );
      // Check the stopped event never reached the native form or transport.
      // Once an activation is accepted, this function cannot click again.
      assert.equal(activation.submitBefore, send.i);
      assert.equal(formSubmits, send.i, "Canceled activation reached the form");
      assert.ok(
        send.permit && writes.length === send.i && forwarded.length === send.i,
        "Canceled activation reached browser POST",
      );
    }
    assert.fail(
      `Send ${send.i + 1}: exhausted fresh gestures after stopped ${firstStop} click`,
    );
  }
  function dispatchReceipt(path, body, response, revision) {
    const etag = response.headers().etag;
    assert.equal(etag, `"${revision}"`);
    return {
      path,
      etag,
      body,
      status: response.status(),
      cacheControl: response.headers()["cache-control"],
    };
  }
  await page.route(`${origin}/api/v1/**`, (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const method = request.method();
    let terminalAttempted = false;
    function terminal(action, ...args) {
      assert.ok(!terminalAttempted, "Route terminal action already attempted");
      // Playwright may reject after it has already consumed the route.
      terminalAttempted = true;
      return route[action](...args);
    }
    async function handle() {
      if (method !== "GET") {
        const send = active;
        writes.push([method, path]);
        assert.ok(
          send?.permit && method === "POST" && path === send.path,
          `Unexpected ${method} ${path}`,
        );
        send.permit = false;
        const body = request.postDataJSON();
        if (annotated) {
          await report("intent.json", { path, key: body.client_message_id });
        }
        const headers = await request.allHeaders();
        assert.equal(headers.origin, origin);
        assert.equal(headers["if-match"], `"${send.revision - 1}"`);
        assert.equal(
          headers["x-camera-path-comment-session"],
          undefined,
          "Ordinary desktop Send is not reviewed Send",
        );
        assert.equal(body.text, texts[send.i]);
        for (const key of [
          "scene_object_id",
          ...(!annotated ? ["annotation"] : []),
          "attachments",
          "file_attachments",
          "linked_project_id",
        ])
          assert.ok(!(key in body), key);
        const preview = cfg.discovery.proposals[0];
        assert.deepEqual(
          body.preview_hit,
          send.i === 0
            ? { proposal_id: preview.proposal_id, revision: preview.revision }
            : undefined,
        );
        assert.equal(Array.isArray(body.position), send.i === 0);
        const { clicks, activation, formSubmits } = await page.evaluate(() => {
          const { clicks, activation, formSubmits } = window.afterSendWitness;
          return { clicks, activation, formSubmits };
        });
        assert.deepEqual(
          clicks,
          annotated
            ? [
                ["Screenshot", true],
                ["Send comment", true],
              ]
            : Array.from({ length: send.i + 1 }, () => ["Send comment", true]),
        );
        assert.ok(
          activation?.trusted &&
            activation.index === send.i &&
            activation.status === "accepted",
          "POST without its exact allowed native click",
        );
        assert.equal(formSubmits, send.i + 1);
        if (send.i > 0) {
          const sendDecision = activation.sample?.decision;
          assert.ok(
            sendDecision,
            `After retired by trusted Send ${send.i + 1}`,
          );
          assert.deepEqual(sendDecision.pose, baseline.pose);
          send.sendDecision = sendDecision;
        }
        if (annotated) {
          checks.submitted = annotationPayload(body, capture);
          await report("forwarding.json", {
            path,
            key: body.client_message_id,
          });
        }
        forwarded.push([method, path]);
        const response = await route.fetch({
          maxRetries: 0,
          maxRedirects: 0,
          ...(annotated ? { timeout: 10_000 } : {}),
        });
        const status = response.status();
        if (status !== 201) {
          if (annotated)
            await report("proxy-post.json", {
              status,
              etag: response.headers().etag ?? null,
            });
          assert.fail(`Disposable POST ${status}: ${await response.text()}`);
        }
        if (annotated) {
          annotated201Route = job;
          const actual = response.headers();
          const receiptBody = await response.text();
          let receipt, invalidReceipt;
          try {
            receipt = JSON.parse(receiptBody);
          } catch (error) {
            invalidReceipt = error;
          }
          const etag = actual.etag ?? null;
          const committed = {
            path,
            body,
            status,
            etag,
            cacheControl: actual["cache-control"] ?? null,
            headers: response.headersArray(),
            receiptBody,
            receipt,
            ifMatch: headers["if-match"],
          };
          // A real proxy 201 is definitive even with a bad header or missing
          // canvas. Publish the exact receipt before either can block release.
          const identity = {
            index: send.i,
            path,
            key: body.client_message_id,
            ifMatch: committed.ifMatch,
          };
          let deadline, holdError;
          try {
            send.before201Release = await recordAnnotationHold(
              report,
              committed,
              async () => {
                // The independent reader can start as soon as the journal is
                // linked. Its terminal acknowledgement is not release approval.
                deadline = performance.now() + 16_000;
                await report("proxy-post.json", { status, etag });
                assert.equal(
                  etag,
                  `"${send.revision}"`,
                  "Annotated proxy 201 ETag",
                );
                assert.equal(
                  committed.cacheControl,
                  "no-store",
                  "Annotated proxy 201 Cache-Control",
                );
                if (invalidReceipt) throw invalidReceipt;
                pin = receipt.pin.id;
                message = receipt.message.id;
                return heldAnnotationFrame(`held-201-${send.i}`, {
                  ...send.heldExpected,
                  selection: "surface",
                });
              },
            );
          } catch (error) {
            if (deadline === undefined) throw error; // No durable commit journal.
            holdError = error;
            try {
              await report("receipt-hold-error.json", {
                ...identity,
                failure: error.message,
              });
            } catch (reportError) {
              checks.holdReportFailure = reportError.message;
            }
          }
          let reader;
          try {
            reader = await waitForAnnotationReader(identity, deadline);
          } catch (error) {
            try {
              await report(`reader-wait-${send.i}.json`, {
                ...identity,
                verification:
                  error.name === "TimeoutError" ? "timeout" : "error",
                failure: error.message,
              });
            } catch (reportError) {
              checks.readerWaitReportFailure = reportError.message;
            }
            throw holdError ?? error;
          }
          if (holdError) throw holdError;
          assert.equal(reader.release, "approved", reader.failure);
          await within(
            phase(`release-201-${send.i}`),
            "Could not release annotated 201",
            2500,
          );
          return terminal("fulfill", { response });
        }
        const receipt = await response.json();
        if (send.i === 0) pin = receipt.pin.id;
        else assert.equal(receipt.pin.id, pin);
        await phase(`held-201-${send.i}`);
        const heldFrame = await page.evaluate((selector) => {
          const element = document.querySelector(selector);
          const sample = window.afterSendWitness.latest.get(element);
          return sample ? { ...sample, points: undefined } : null;
        }, canvasSelector);
        await report(`commit-${send.i}.json`, {
          ...dispatchReceipt(path, body, response, send.revision),
          receipt,
          heldFrame,
          ifMatch: headers["if-match"],
        });
        await waitForReader(send.i);
        await completed();
        send.before201Release = await frameStats();
        await phase(`release-201-${send.i}`);
        return terminal("fulfill", { response });
      }
      assert.ok(
        !path.startsWith(`${api}/comment-pins/thread-receipts/`),
        "Ordinary Send did not need receipt recovery",
      );
      if (path !== discovery) return terminal("continue");
      const entry = gates.enroll(request);
      const response = await route.fetch({
        maxRetries: 0,
        maxRedirects: 0,
        timeout: 10_000,
      });
      if (!(await gates.admit(entry, response)) || entry.failed || closing) {
        return terminal("abort");
      }
      return terminal("fulfill", { response });
    }
    const job = handle()
      .catch(async (error) => {
        if (
          !closing &&
          (method !== "GET" ||
            request.failure()?.errorText !== "net::ERR_ABORTED")
        ) {
          faults.push(error.message);
          if (method !== "GET") active?.routeFault.resolve(error);
        }
        if (!terminalAttempted) {
          // A preterminal error owns the one cleanup action. Cleanup must not
          // replace the captured failure, even if the route has since gone away.
          try {
            await terminal("abort");
          } catch {
            // A closed/aborted route no longer needs cleanup.
          }
        }
      })
      .finally(() => inFlight.delete(job));
    inFlight.add(job);
    return job;
  });

  await page.goto(`${origin}/projects/${project}/comment/${source}`, {
    waitUntil: "domcontentloaded",
    timeout: 45_000,
  });
  await button("After").click();
  await page.waitForFunction(
    () => window.editor?.getStatus().state === "ready",
  );
  checks.framing = await canvas.evaluate(async (el) => {
    const editor = window.editor;
    editor.setCamera({
      ...editor.getCamera(),
      position: [-1.05, 0, 6],
      target: [-1.05, 0, 0],
      fov: 42,
      zoom: 1,
    });
    const frame = await editor.waitForFrame();
    return {
      frame,
      pose: editor.getCamera(),
      bounds: el.getBoundingClientRect().toJSON(),
      buffer: [el.width, el.height],
    };
  });
  assert.equal(checks.framing.frame.renderer, "webgl");
  assert.ok(
    checks.framing.bounds.width >= 1000 && checks.framing.bounds.height >= 550,
  );
  const { position: pose } = checks.framing.pose;
  assert.ok(Math.abs(pose[0] + 1.05) < 1e-6 && Math.abs(pose[2] - 6) < 1e-6);
  assert.equal(await button("After").getAttribute("aria-pressed"), "true");
  const after = await colors(true);
  await button("Before").click();
  assert.equal(await button("Before").getAttribute("aria-pressed"), "true");
  const before = await colors(false, after);
  await button("After").click();
  await colors(true, before);
  if (annotated)
    checks.ordinaryBefore = await ordinaryAnnotationControls(source);
  await button("Close comment").click();
  await colors(true);
  const point = await canvas.evaluate((el) => {
    const { points } = window.afterSendWitness.latest.get(el);
    const rect = el.getBoundingClientRect();
    const grid = new Set(points.map(([x, y]) => `${x},${y}`));
    const interior = points.flatMap(([u, v]) => {
      if (
        ![-1, 0, 1].every((dy) =>
          [-1, 0, 1].every((dx) => grid.has(`${u + dx},${v + dy}`)),
        )
      )
        return [];
      const x = Math.round(rect.x + (rect.width * (u + 0.5)) / 80);
      const y = Math.round(rect.y + (rect.height * (v + 0.5)) / 52);
      return document.elementFromPoint(x, y) === el ? [{ x, y }] : [];
    });
    return interior[Math.floor(interior.length * 0.26)];
  });
  assert.ok(point, "No exposed interior After surface to click");
  await page.keyboard.down("Control");
  try {
    await page.mouse.move(point.x, point.y);
    await completed(2);
    assert.ok(
      await canvas.evaluate(
        (el, { x, y }) => document.elementFromPoint(x, y) === el,
        point,
      ),
    );
    await page.mouse.click(point.x, point.y);
  } finally {
    await page.keyboard.up("Control");
  }
  await page
    .getByRole("complementary", { name: "New comment", exact: true })
    .waitFor();
  assert.deepEqual(
    await page.evaluate(() => window.afterSendWitness.placements),
    [{ trusted: true, ...point }],
  );
  assert.deepEqual(
    writes,
    [],
    "Trusted modifier click opened a draft, not a Send",
  );
  assert.equal(
    await page.getByLabel("Annotation canvas", { exact: true }).count(),
    0,
  );
  await completed();
  const initialDocument = annotated && (await mainDocument());
  const baseline = (checks.baseline = {
    ...(await frameStats()),
    binaryGets: binaryRequests.length,
  });
  assert.ok(
    baseline.parses > 0 &&
      binaryResponses.includes(200) &&
      !unreadable(baseline.frame),
  );
  if (annotated) {
    assert.ok(initialDocument.id && initialDocument.loaderId);
    assert.equal(
      documentTransfers.filter(
        ({ frameId, loaderId }) =>
          frameId === initialDocument.id &&
          loaderId === initialDocument.loaderId,
      ).length,
      baseline.binaryGets,
    );
  }

  let previous;
  for (const [i, text] of texts.entries()) {
    const path = i === 0 ? create : `${api}/comment-pins/${pin}/thread`;
    const beforeDraft =
      previous &&
      (await settledAfter(previous, { continuityAt: `before draft ${i + 1}` }));
    if (previous) assert.deepEqual(beforeDraft.pose, baseline.pose);
    await field.fill(text);
    assert.equal(await field.inputValue(), text);
    if (annotated) {
      capture = await drawAnnotation(page, checks.framing.buffer, output);
      const {
        clean: { size },
        events,
        box,
      } = capture;
      checks.capture = { size, events, box };
      assert.equal(await field.inputValue(), text);
      assert.deepEqual(writes, [], "Screenshot and drawing must not write");
    }
    const revision = initialRevision + i + 1;
    const gate = gates.arm(revision);
    const send = (active = {
      i,
      path,
      permit: true,
      revision,
      routeFault: Promise.withResolvers(),
    });
    await phase(`before-send-${i}`);
    await completed(2);
    const beforeSend = await frameStats();
    assert.ok(
      !unreadable(beforeSend.frame),
      `No visible After before Send ${i + 1}`,
    );
    assert.ok(
      beforeSend.frame.observation?.presentation,
      "No mounted After presentation witness",
    );
    if (annotated)
      send.heldExpected = {
        owner: baseline.frame.owner,
        renderer: beforeSend.frame.observation.renderer,
        presentation: beforeSend.frame.observation.presentation,
      };
    const received = page.waitForResponse(
      (response) =>
        response.url() === `${origin}${path}` &&
        response.request().method() === "POST",
      // The annotated receipt's own bounded readback wait must settle first.
      { timeout: annotated ? 45_000 : 24_000 },
    );
    await Promise.race([
      Promise.all([
        clickSend(send, previous),
        received.then(async (response) => {
          assert.equal(response.status(), 201);
          const receivedReceipt = await response.json();
          assert.equal(receivedReceipt.pin.id, pin);
          if (annotated) {
            assert.equal(receivedReceipt.message.id, message);
            assert.equal(receivedReceipt.message.text, text);
            await report("browser-201.json", { pin, message });
          }
        }),
      ]),
      send.routeFault.promise.then((error) => {
        throw error;
      }),
    ]);
    const after201 = await frameStats();
    const held = await within(
      gate.held,
      `No natural revision-${send.revision} discovery`,
      8500,
    );
    const peers = [source, pin].sort();
    assert.deepEqual(held, {
      ...cfg.discovery,
      scene_revision: send.revision,
      proposals: [
        { ...cfg.discovery.proposals[0], pin_id: peers[0], pin_ids: peers },
      ],
    });
    let beforeDiscoveryRelease;
    if (annotated) {
      assert.ok(
        gate.pending.size && !gate.opened,
        "No live matching discovery body held",
      );
      beforeDiscoveryRelease = await heldAnnotationFrame(
        `held-discovery-${i}`,
        {
          ...send.heldExpected,
          selection: pin,
        },
      );
      assert.ok(
        gate.pending.size && !gate.opened,
        "Discovery was not still held at the witness",
      );
      await report("discovery-held.json", beforeDiscoveryRelease);
    } else {
      await phase(`held-discovery-${i}`);
      await completed();
      beforeDiscoveryRelease = await frameStats();
    }
    await phase(`release-discovery-${i}`);
    if (annotated)
      assert.ok(
        gate.pending.size,
        "Matching discovery was canceled before release",
      );
    gate.release();
    await page.getByText(text, { exact: true }).waitFor();
    await page.waitForURL(`${origin}/projects/${project}/comment/${pin}`);
    if (annotated) {
      await page
        .getByLabel("Annotation canvas", { exact: true })
        .waitFor({ state: "detached" });
    }
    await page.waitForFunction(
      () =>
        document.querySelector('button[aria-label="Send comment"]')?.disabled,
    );
    assert.equal(await field.inputValue(), "");
    const proposal = cfg.discovery.proposals[0];
    const expected = {
      revision,
      peers,
      proposal: proposal.proposal_id,
      proposalRevision: proposal.revision,
      object: proposal.operations[0].object_id,
      owner: baseline.frame.owner,
      afterSample: beforeDiscoveryRelease.count,
      afterNative: beforeDiscoveryRelease.frame.observation?.sequence,
      previousPresentation: beforeSend.frame.observation.presentation,
    };
    const settled = await settledAfter(expected).catch((error) => {
      throw new Error(
        `Send ${i + 1}: no exposed ordinary After acknowledgement for revision ${revision} after live discovery confirmation`,
        { cause: error },
      );
    });
    previous = expected;
    await completed(2);
    sends.push({
      receiver: pin,
      revision: send.revision,
      matches: gate.matches,
      cancelled: gate.cancelled,
      beforeDraft,
      sendDecision: send.sendDecision,
      beforeSend,
      before201Release: send.before201Release,
      after201,
      beforeDiscoveryRelease,
      settled,
    });
  }
  const { current, frames, count, parses } = await settledAfter(previous, {
    continuityAt: "before final success",
    recordFrames: true,
  });
  checks.frames = frames;
  assert.deepEqual(current.pose, baseline.pose);
  checks.end = { ...current, count, parses, binaryGets: binaryRequests.length };
  checks.dropouts = checks.frames.filter(unreadable);
  for (const [i, send] of sends.entries()) {
    for (const name of [
      "before-send",
      "held-201",
      "held-discovery",
      "release-discovery",
    ]) {
      assert.ok(
        checks.frames.filter(({ phase }) => phase === `${name}-${i}`).length >=
          2,
        `Missing completed frames: ${name}-${i}`,
      );
    }
    for (const checkpoint of [
      send.beforeSend,
      send.before201Release,
      send.after201,
      send.beforeDiscoveryRelease,
      send.settled,
    ]) {
      assert.deepEqual(
        checkpoint.pose,
        baseline.pose,
        `Camera moved during Send ${i + 1}`,
      );
    }
  }
  assert.deepEqual(
    [...new Set(checks.frames.map(({ owner }) => owner))],
    [baseline.frame.owner],
  );
  assert.equal(
    checks.dropouts.length,
    0,
    "After or the saved control disappeared in completed Send/refresh frames",
  );
  assert.equal(
    checks.end.parses,
    baseline.parses,
    "Unchanged After GLB parsed again",
  );
  assert.equal(
    checks.end.binaryGets,
    baseline.binaryGets,
    "Unchanged After GLB fetched again",
  );
  assert.deepEqual(writes, [
    ["POST", create],
    ...texts.slice(1).map(() => ["POST", `${api}/comment-pins/${pin}/thread`]),
  ]);
  assert.deepEqual(forwarded, writes);
  assert.deepEqual(faults, []);
  if (annotated) {
    // Archive and validate uninterrupted After first; a reload cannot cure
    // an earlier renderer or discovery failure.
    assert.equal(
      await page.evaluate(() => window.afterSendWitness.formSubmits),
      1,
    );
    checks.ordinaryAfter = await ordinaryAnnotationControls(pin);
    await report("ordinary-after.json", {
      ...checks.end,
      controls: checks.ordinaryAfter,
    });
    const sent = JSON.parse(
      await readFile(join(output, "commit-0.json"), "utf8"),
    );
    const {
      png_base64: saved,
      strokes: [stroke],
    } = sent.body.annotation;
    checks.raster = await page.evaluate(compareAnnotationPixels, {
      clean: capture.clean.png.split(",")[1],
      saved,
      stroke,
    });
    assert.deepEqual(checks.raster.size, capture.clean.size);
    assert.ok(Math.min(...checks.raster.green, ...checks.raster.blue) > 1000);
    assert.ok(checks.raster.changed >= 40 && checks.raster.colored >= 10);
    let preReload;
    checks.reload = await reopenAnnotation(
      page,
      {
        origin,
        project,
        pin,
        message,
        text: texts[0],
        size: capture.clean.size,
        sha256: checks.submitted.sha256,
      },
      async () => {
        // The helper already clicked Close and observed the project route.
        // Include a completed old-document draw after Close; do not force one.
        await completed(2);
        const { id, loaderId } = await mainDocument();
        assert.equal(id, initialDocument.id);
        assert.equal(
          loaderId,
          initialDocument.loaderId,
          "Close replaced the document",
        );
        const sampled = await page.evaluate(() => ({
          document: performance.timeOrigin,
          parses: window.afterSendWitness.parses,
        }));
        preReload = checks.preReload = { ...sampled, id, loaderId };
        awaitingPageExit = {
          document: preReload.document,
          ...Promise.withResolvers(),
        };
        checks.outgoing = await captureDocumentTrace();
        await report("outgoing-document.json", checks, { once: true });
        assert.equal(
          preReload.parses,
          baseline.parses,
          "Unchanged After GLB parsed again before reload (including Close)",
        );
        assert.equal(
          binaryRequests.length,
          baseline.binaryGets,
          "Unchanged After GLB fetched again before reload (including Close)",
        );
      },
      async ({ started, error: reloadError }) => {
        // Seal the outgoing loader and pagehide proof before touching the
        // saved pin. The new document's own counters are not old evidence.
        const oldDocument = {
          id: initialDocument.id,
          loaderId: initialDocument.loaderId,
        };
        const oldGets = () =>
          documentTransfers.filter(
            ({ frameId, loaderId }) =>
              frameId === oldDocument.id && loaderId === oldDocument.loaderId,
          ).length;
        const boundary = (checks.glbBoundary = {
          transition: started ? "no-proven-replacement" : "not-started",
          reloadError: reloadError?.message ?? null,
          preReload: preReload ?? null,
          oldDocument,
          newDocument: null,
          beforeReload: oldGets(),
          final: awaitingPageExit?.final ?? null,
          failure: null,
        });
        let boundaryError;
        try {
          if (started) {
            const replaced = (frame) =>
              frame?.id === oldDocument.id &&
              frame.loaderId &&
              frame.loaderId !== oldDocument.loaderId;
            let frame;
            try {
              frame = await within(
                mainDocument(),
                "Could not read the CDP reload loader",
                2500,
              );
            } catch (error) {
              if (!replaced(latestMainNavigation)) throw error;
            }
            if (!replaced(frame)) frame = latestMainNavigation;
            if (replaced(frame)) {
              const newDocument = { id: frame.id, loaderId: frame.loaderId };
              boundary.newDocument = newDocument;
              boundary.transition = reloadError
                ? "crossed-but-wait-failed"
                : "crossed";
              const final = await within(
                awaitingPageExit.promise,
                "No final GLB parse count from the pre-reload document",
                2500,
              );
              boundary.final = final;
              const readReloadCounters = async () => {
                const parses = await within(
                  page.evaluate(() => window.afterSendWitness.parses),
                  "Could not read the incoming document's GLB parses",
                  2500,
                );
                const transfers = annotationGlbTransfers(
                  documentTransfers,
                  oldDocument,
                  newDocument,
                );
                return {
                  beforeReload: transfers.beforeReload,
                  reload: { parses, binaryGets: transfers.reloadGets },
                };
              };
              Object.assign(boundary, await readReloadCounters());
              recordReloadCounters = async () => {
                const counters = await readReloadCounters();
                await report("reload-counters.json", counters.reload);
                if (!boundary.failure)
                  assertAnnotationGlbBoundary(
                    baseline,
                    preReload,
                    final,
                    counters,
                  );
              };
              assertAnnotationGlbBoundary(baseline, preReload, final, boundary);
            } else if (!reloadError) {
              assert.fail("Reload did not replace the exact main document");
            }
          }
        } catch (error) {
          boundaryError = error;
          boundary.failure = error.message;
        }
        boundary.beforeReload = oldGets();
        boundary.final ??= awaitingPageExit?.final ?? null;
        try {
          await report("glb-boundary.json", boundary, { once: true });
        } catch (error) {
          checks.boundaryReportFailure = error.message;
          if (!boundaryError) throw error;
        }
        if (boundaryError) throw boundaryError;
      },
    );
    assert.deepEqual(writes, [["POST", create]]);
    assert.deepEqual(faults, []);
    await report("reload.json", checks.reload);
  }
} catch (error) {
  failure = error;
  checks.failure = error.message;
  if (annotated201Route) {
    // A concurrent browser failure must not close a journaled 201's route
    // while the independent reader still owns its bounded acknowledgement.
    await within(
      annotated201Route,
      "Outstanding annotated 201 during failure",
      20_000,
    ).catch((error) => {
      checks.pending201Failure = error.message;
    });
  }
  if (page && !checks.outgoing) {
    checks.frames ??= await page
      .evaluate(() => window.afterSendWitness?.frames)
      .catch(() => undefined);
  }
  if (page) {
    await page
      .screenshot({ path: join(output, "failure.png"), timeout: 2500 })
      .catch(() => {});
  }
} finally {
  closing = true;
  lifetime.abort();
  gates.close();
  if (page && !checks.outgoing)
    Object.assign(checks, await captureDocumentTrace().catch(() => undefined));
  async function finish(name, action) {
    try {
      await action();
    } catch (error) {
      checks[name] = error.message;
      failure ??= error;
    }
  }
  await finish("reloadCounterFailure", () => recordReloadCounters?.());
  await finish("browserCloseFailure", () => browser.close());
  await finish("routeDrainFailure", () =>
    within(
      Promise.allSettled(inFlight),
      "Outstanding browser routes at teardown",
      2500,
    ),
  );
  await finish("continuityReportFailure", () =>
    report("continuity.json", checks),
  );
  if (failure) throw failure;
}
console.log(
  `After continuity: ${sends.length} real 201s, ${checks.frames.length} completed frames, no dropout/extra GLB parse/GET`,
);
