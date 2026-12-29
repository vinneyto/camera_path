import assert from "node:assert/strict";
import { access, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";
import {
  discoveryGates,
  installAfterSendActivation,
  installAfterSettlement,
} from "./comment-after-send-witness.mjs";

// Synthetic text-only fixture. The natural revision refresh and real 201 are
// held independently; neither the reads nor the accepted writes are fabricated.
const cfg = JSON.parse(process.env.CP_AFTER_CONFIG);
const { origin, project, source, output, texts } = cfg;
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
let page;
let closing = false;

async function report(name, data) {
  const path = join(output, name);
  await writeFile(`${path}.tmp`, JSON.stringify(data, null, 2));
  await rename(`${path}.tmp`, path);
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
function observeFrames(selector) {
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
  await context.addInitScript(observeFrames, canvasSelector);
  await context.addInitScript(installAfterSettlement, discovery);
  await context.addInitScript(installAfterSendActivation, canvasSelector);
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
  await cdp.send("Network.enable");
  await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });

  const button = (name) => page.getByRole("button", { name, exact: true });
  const field = page.getByRole("textbox", {
    name: "Comment message",
    exact: true,
  });
  const canvas = page.locator(canvasSelector).first();
  const unreadable = (f) => !(f.exposedGreen >= 18 && f.exposedBlue >= 18);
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
  const currentAfter = ([selector, expected]) =>
    window.afterSettlement.current(selector, expected);
  async function settledAfter(expected, timeout = 8500) {
    const handle = await page.waitForFunction(
      currentAfter,
      [canvasSelector, expected],
      { timeout },
    );
    try {
      return await handle.jsonValue();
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
        await settledAfter(expected, remaining()).catch((cause) => {
          throw new Error(
            `Send ${send.i + 1}: no current After after stopped ${firstStop} click`,
            { cause },
          );
        });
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
          "annotation",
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
          Array.from({ length: send.i + 1 }, () => ["Send comment", true]),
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
        forwarded.push([method, path]);
        const response = await route.fetch({ maxRetries: 0, maxRedirects: 0 });
        if (response.status() !== 201) {
          assert.fail(
            `Disposable POST ${response.status()}: ${await response.text()}`,
          );
        }
        const receipt = await response.json();
        if (send.i === 0) pin = receipt.pin.id;
        else assert.equal(receipt.pin.id, pin);
        await phase(`held-201-${send.i}`);
        // Preserve the authoritative commit even if a renderer error has
        // already removed the canvas. The frame gates below still fail.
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
        return route.fulfill({ response });
      }
      assert.ok(
        !path.startsWith(`${api}/comment-pins/thread-receipts/`),
        "Ordinary Send did not need receipt recovery",
      );
      if (path !== discovery) return route.continue();
      const entry = gates.enroll(request);
      const response = await route.fetch({
        maxRetries: 0,
        maxRedirects: 0,
        timeout: 10_000,
      });
      if (!(await gates.admit(entry, response)) || entry.failed || closing) {
        await route.abort().catch(() => {});
        return;
      }
      return route.fulfill({ response });
    }
    const job = handle()
      .catch(async (error) => {
        if (!closing && request.failure()?.errorText !== "net::ERR_ABORTED") {
          faults.push(error.message);
          if (method !== "GET") active?.routeFault.resolve(error);
        }
        await route.abort().catch(() => {});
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
  const baseline = (checks.baseline = {
    ...(await frameStats()),
    binaryGets: binaryRequests.length,
  });
  assert.ok(
    baseline.parses > 0 &&
      binaryResponses.includes(200) &&
      !unreadable(baseline.frame),
  );

  let previous;
  for (const [i, text] of texts.entries()) {
    const path = i === 0 ? create : `${api}/comment-pins/${pin}/thread`;
    const beforeDraft =
      previous &&
      (await page.evaluate(currentAfter, [canvasSelector, previous]));
    if (previous) {
      assert.ok(beforeDraft, `After retired before draft ${i + 1}`);
      assert.deepEqual(beforeDraft.pose, baseline.pose);
    }
    await field.fill(text);
    assert.equal(await field.inputValue(), text);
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
    const received = page.waitForResponse(
      (response) =>
        response.url() === `${origin}${path}` &&
        response.request().method() === "POST",
      { timeout: 24_000 },
    );
    await Promise.race([
      Promise.all([
        clickSend(send, previous),
        received.then(async (response) => {
          assert.equal(response.status(), 201);
          assert.equal((await response.json()).pin.id, pin);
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
    await phase(`held-discovery-${i}`);
    await completed();
    const beforeDiscoveryRelease = await frameStats();
    await phase(`release-discovery-${i}`);
    gate.release();
    await page.getByText(text, { exact: true }).waitFor();
    await page.waitForURL(`${origin}/projects/${project}/comment/${pin}`);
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
  const { current, frames, count, parses } = await page.evaluate(
    ([selector, expected]) => {
      const { frames, count, parses } = window.afterSendWitness;
      return {
        current: window.afterSettlement.current(selector, expected),
        frames,
        count,
        parses,
      };
    },
    [canvasSelector, previous],
  );
  checks.frames = frames;
  assert.ok(current, "After retired before final success");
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
  console.log(
    `After continuity: ${sends.length} real 201s, ${checks.frames.length} completed frames, no dropout/extra GLB parse/GET`,
  );
} catch (error) {
  checks.failure = error.message;
  if (page) {
    checks.frames ??= await page
      .evaluate(() => window.afterSendWitness?.frames)
      .catch(() => undefined);
    await page
      .screenshot({ path: join(output, "failure.png"), timeout: 2500 })
      .catch(() => {});
  }
  throw error;
} finally {
  closing = true;
  lifetime.abort();
  gates.close();
  if (page) {
    const trace = await page
      .evaluate(() => ({
        discovery: window.afterSettlement?.discoveryLog(),
        activations: window.afterSendWitness?.activations,
        formSubmits: window.afterSendWitness?.formSubmits,
      }))
      .catch(() => undefined);
    Object.assign(checks, trace);
  }
  try {
    await browser.close();
    await within(
      Promise.allSettled(inFlight),
      "Outstanding browser routes at teardown",
      2500,
    );
  } finally {
    await report("continuity.json", checks);
  }
}
