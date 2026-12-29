// Standalone: node scripts/comment-after-send-witness.probe.mjs
// Exercises the fixture on loopback; does not launch Camera Path or Next.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { build } from "esbuild";
import { chromium } from "playwright";
import {
  discoveryGates,
  installAfterSendActivation,
  installAfterSettlement,
} from "./comment-after-send-witness.mjs";

const path = "/api/v1/projects/probe/comment-scene-diffs";
const assetPath = "/api/v1/library/fixture-asset";
const proposal = {
  proposal_id: "proposal",
  revision: 9,
  operations: [
    {
      op: "create_model",
      object_id: "object",
      data: { asset: { asset_id: "fixture-asset", file_id: "fixture-file" } },
    },
  ],
};
let file = {
  id: "fixture-file",
  format: "glb",
  download_url: "/model?lease=1",
};
const gates = discoveryGates(2, 3);
// Directly test cancellation independent of when CDP can report a failed
// intercepted request. The browser case below also aborts its real fetch.
const early = {};
const e = gates.enroll(early);
gates.cancel(early);
assert.equal(await gates.admit(e, null), false);
const unarmed = gates.enroll({});
await assert.rejects(
  gates.admit(unarmed, {
    status: () => 200,
    json: () => ({ scene_revision: 3 }),
  }),
  /before its Send was armed/,
);
const noValidator = gates.enroll({});
await assert.rejects(
  gates.admit(noValidator, { status: () => 304 }),
  /non-cacheable discovery JSON/,
);
const mixed = discoveryGates(2, 2);
const prior = mixed.arm(3);
const priorRequest = {};
const oldHold = mixed.admit(mixed.enroll(priorRequest), {
  status: () => 200,
  json: () => ({ scene_revision: 3 }),
});
await prior.held;
mixed.arm(4).release();
mixed.cancel(priorRequest);
assert.equal(
  await oldHold,
  false,
  "A newer release must not open the older hold",
);
assert.equal(prior.cancelled, 1);
mixed.close();

const {
  outputFiles: [bundle],
} = await build({
  bundle: true,
  write: false,
  define: { "process.env.NODE_ENV": '"production"' },
  stdin: {
    resolveDir: new URL("../", import.meta.url).pathname,
    contents: `
    import React, { createContext } from 'react';
    import { flushSync } from 'react-dom';
    import { createRoot } from 'react-dom/client';
    import { ViewportFrameCapture } from './packages/scene-runtime/src/viewport/viewport-frame-capture';
    const Store = createContext(null), Viewport = createContext(null);
    const capture = new ViewportFrameCapture();
    capture.connect(() => {});
    capture.recordView({});
    const preview = {
      etag: '"3"', pairedCommentCamera: { revision: 3 },
      presentation: { commentSurfaces: new Map([['object', { proposalId: 'proposal', revision: 9 }]]) },
      status: new Map([['source', { state: 'included', revision: 9 }], ['pin', { state: 'included', revision: 9 }]]),
      rendered: false, before: null,
    };
    const state = { heldCommentAfter: preview.presentation, pendingScenePreview: preview };
    const store = { getState: () => state, getInitialState: () => state };
    const el = React.createElement;
    const root = createRoot(document.querySelector('main'));
    const selector = '[data-project-scene] canvas';
    const pose = { position: [-1.05, 0, 6], target: [-1.05, 0, 0], fov: 42, zoom: 1 };
    const orbitCamera = { current: { get: () => pose } };
    const { latest, frames } = window.afterSendWitness = { latest: new WeakMap(), frames: [], clicks: [] };
    let formSubmits = 0;
    window.editor = { getCamera: () => pose };
    let canvas, gl, owner = 0, number = 1;
    function mountCanvas() {
      const key = ++owner;
      flushSync(() => root.render(
        el(Store.Provider, { value: store }, el(Viewport.Provider, { value: { frameCapture: capture, orbitCamera } },
          el('div', { 'data-project-scene': '' }, el('canvas', { key, width: 2, height: 1 }),
            el('div', { 'aria-label': 'Scene comparison' }, el('button', { 'aria-pressed': true }, 'After')),
            el('form', { onSubmit: event => {
              event.preventDefault();
              formSubmits++;
              void fetch('/fixture-submit', {method: 'POST'});
            }}, el('button', {type: 'submit', 'aria-label': 'Send comment'}, 'Send comment')))))
      ));
      canvas = document.querySelector(selector);
      gl = canvas.getContext('webgl');
    }
    mountCanvas();
    const pixel = new Uint8Array(8);
    const witness = window.afterSettlement;
    const priorSnapshot = witness.read(canvas);
    const previousPresentation = priorSnapshot.presentation;
    preview.presentation = { ...preview.presentation };
    const expected = { revision: 3, peers: ['source', 'pin'], proposal: 'proposal', proposalRevision: 9,
      object: 'object', owner: 1, afterSample: 1, afterNative: priorSnapshot.sequence, previousPresentation };
    window.fixture = {
      state, preview, log: witness.discoveryLog, read: () => witness.read(canvas),
      current: (owner = 1) => witness.current(selector, { ...expected, owner }) || null,
      armSend: () => {
        window.afterSendWitness.armedSend = { index: 1, expected };
        return formSubmits;
      },
      sendTrace: () => ({ decision: window.afterSendWitness.activation, formSubmits }),
      retireRenderer: () => capture.retireSession(),
      replaceCanvas: () => {
        const old = canvas;
        mountCanvas();
        return old !== canvas && !old.isConnected && canvas.isConnected;
      },
      async draw(kind) {
        return new Promise(resolve => requestAnimationFrame(() => {
          const started = performance.now(), before = witness.read(canvas);
          gl.disable(gl.SCISSOR_TEST); gl.clearColor(0, kind === 'invalid' ? 0 : 1, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT);
          gl.enable(gl.SCISSOR_TEST); gl.scissor(1, 0, 1, 1);
          gl.clearColor(0, 0, 1, 1); gl.clear(gl.COLOR_BUFFER_BIT);
          gl.readPixels(0, 0, 2, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
          if (kind !== 'held' && kind !== 'stale-sequence') capture.recordView({});
          if (kind === 'ack' || kind === 'stale-sequence') preview.rendered = true;
          const frame = { started, number: ++number, owner, nativeBefore: before.sequence,
            exposedGreen: pixel[1] === 255 ? 18 : 0, exposedBlue: pixel[6] === 255 ? 18 : 0,
            observation: witness.completed(canvas, before, started) };
          latest.set(canvas, frame);
          frames.push(frame);
          resolve({ paint: [...pixel], frame, qualified: witness.qualifies(frame, { ...expected, owner }) });
        }));
      },
    };
  `,
  },
});

const incoming = [];
let formPosts = 0;
const server = createServer((request, response) => {
  if (request.url === path) incoming.push(response);
  else if (request.url === "/fixture-submit" && request.method === "POST") {
    formPosts++;
    response.writeHead(201).end();
  } else if (request.url === assetPath)
    response
      .writeHead(200, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      })
      .end(
        JSON.stringify({ id: "fixture-asset", status: "ready", files: [file] }),
      );
  else if (request.url === "/fixture.js")
    response
      .writeHead(200, { "Content-Type": "text/javascript" })
      .end(bundle.contents);
  else
    response
      .writeHead(200, { "Content-Type": "text/html" })
      .end('<main></main><script src="/fixture.js"></script>');
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
let browser;
const jobs = new Set();
const errors = [];
async function upstream(index) {
  for (let i = 0; i < 250 && !incoming[index]; i++) await delay(10);
  assert.ok(incoming[index], `upstream ${index} not contacted`);
  return (revision, currentProposal = proposal) =>
    incoming[index]
      .writeHead(200, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      })
      .end(
        JSON.stringify({
          scene_revision: revision,
          proposals: [currentProposal],
        }),
      );
}
try {
  browser = await chromium.launch({
    executablePath: process.env.CP_EDITOR_CHROMIUM_PATH,
    args: ["--enable-unsafe-swiftshader", "--use-angle=swiftshader"],
  });
  const page = await browser.newPage();
  let gateResponses = true;
  let holdMetadata;
  await page.addInitScript(installAfterSettlement, path);
  await page.addInitScript(
    installAfterSendActivation,
    "[data-project-scene] canvas",
  );
  await page.route(origin + assetPath, async (route) => {
    const hold = holdMetadata;
    if (!hold) return route.continue();
    holdMetadata = undefined;
    const response = await route.fetch({ timeout: 5000 });
    hold.received.resolve();
    await hold.release.promise;
    return route.fulfill({ response });
  });
  page.on("requestfailed", (request) => gates.cancel(request));
  await page.route(origin + path, (route) => {
    if (!gateResponses) return route.continue();
    const entry = gates.enroll(route.request());
    const job = (async () => {
      const response = await route.fetch({ timeout: 5000 });
      if ((await gates.admit(entry, response)) && !entry.failed)
        await route.fulfill({ response });
      else await route.abort().catch(() => {});
    })()
      .catch((error) => {
        if (!entry.failed) errors.push(error.message);
      })
      .finally(() => jobs.delete(job));
    jobs.add(job);
    return job;
  });
  await page.goto(origin);
  await page.evaluate((path) => {
    window.controllers = {};
    window.reads = {};
    window.start = (name, producer = name) => {
      const owner = (window.controllers[producer] ??= new AbortController());
      window.reads[name] = { done: false };
      void window
        .fetch(path, { signal: owner.signal, cache: "no-store" })
        .then((response) => response.json())
        .then(
          (value) => {
            window.reads[name] = { done: true, value: value.scene_revision };
          },
          (error) => {
            window.reads[name] = { done: true, error: error.name };
          },
        );
    };
  }, path);
  const start = ([name, producer]) =>
    page.evaluate(
      ([name, producer]) => window.start(name, producer),
      [name, producer],
    );
  const abort = (producer) =>
    page.evaluate((name) => window.controllers[name].abort(), producer);
  const readAsset = (producer) =>
    page.evaluate(
      async ([assetPath, producer]) => {
        const { signal } = window.controllers[producer];
        const response = await fetch(assetPath, { signal, cache: "no-store" });
        return (await response.json()).files[0];
      },
      [assetPath, producer],
    );
  const wait = async (name) => {
    const handle = await page.waitForFunction(
      (name) => window.reads[name]?.done && window.reads[name],
      name,
      { timeout: 3500 },
    );
    try {
      return await handle.jsonValue();
    } finally {
      await handle.dispose();
    }
  };
  const obs = () => page.evaluate(() => window.fixture.read());
  assert.equal((await obs()).sequence, 1, "React DOM providers were not found");
  await start(["old"]);
  const old = await upstream(0);
  await start(["prearm"]);
  const prearm = await upstream(1);
  const send3 = gates.arm(3);
  prearm(3);
  assert.equal((await send3.held).scene_revision, 3);
  old(2);
  assert.equal((await wait("old")).value, 2);
  assert.equal(await page.evaluate(() => window.reads.prearm.done), false);
  await page.evaluate(() => window.controllers.prearm.abort());
  assert.equal((await wait("prearm")).error, "AbortError");

  await start(["superseded", "candidate"]);
  (await upstream(2))(3);
  send3.release();
  assert.equal((await wait("superseded")).value, 3);
  await start(["cancel-confirm", "candidate"]);
  const cancelled = await upstream(3);
  await page.evaluate(() => window.controllers.candidate.abort());
  cancelled(3);
  assert.equal((await wait("cancel-confirm")).error, "AbortError");
  assert.equal(
    (await obs()).confirmation,
    null,
    "Cancelled confirmation must not settle",
  );

  await start(["first", "live"]);
  (await upstream(4))(3);
  assert.equal((await wait("first")).value, 3);
  assert.equal(
    (await obs()).confirmation,
    null,
    "First read of a replacement is not confirmation",
  );
  assert.deepEqual(await readAsset("live"), file);
  await start(["confirm", "live"]);
  (await upstream(5))(3);
  assert.equal((await wait("confirm")).value, 3);
  assert.ok((await obs()).confirmation);
  const draw = (kind) =>
    page.evaluate((kind) => window.fixture.draw(kind), kind);
  const held = await draw("held");
  assert.equal(held.paint[1], 255);
  assert.equal(held.qualified, false, "Held green is not ordinary After");
  await page.evaluate(() => {
    window.fixture.state.heldCommentAfter = null;
  });
  assert.equal(
    (await draw("stale-sequence")).qualified,
    false,
    "Stale native sequence is not an ack",
  );
  await page.evaluate(() => {
    window.fixture.preview.rendered = false;
  });
  assert.equal((await draw("not-acknowledged")).qualified, false);
  const decisions = [];
  const fixedPose = {
    position: [-1.05, 0, 6],
    target: [-1.05, 0, 0],
    fov: 42,
    zoom: 1,
  };
  async function accept(label, number, owner = 1) {
    const result = await page.evaluate(
      (owner) => window.fixture.current(owner),
      owner,
    );
    if (result) assert.deepEqual(result.pose, fixedPose);
    decisions.push([label, number, result?.frame.number ?? null]);
  }
  const initial = await draw("ack");
  assert.equal(initial.qualified, true);
  await accept("ordinary fixed-camera frame", initial.frame.number);
  await accept("unchanged ordinary frame without redraw", initial.frame.number);
  const invalid = await draw("invalid");
  assert.ok(invalid.frame.number > initial.frame.number && !invalid.qualified);
  await accept("newer invalid draw supersedes old positive", null);
  const positive = await draw("later");
  assert.equal(positive.qualified, true);
  await accept(
    "newest qualifying draw, not the first ack",
    positive.frame.number,
  );
  await abort("live");
  assert.equal((await obs()).sequence, positive.frame.observation.sequence);
  await accept("confirming signal aborted without redraw", null);
  assert.equal(
    (await draw("later")).qualified,
    false,
    "New draws cannot borrow a canceled producer",
  );

  let nextRequest = 6;
  async function discover(producer, name, body) {
    await start([name, producer]);
    (await upstream(nextRequest++))(3, body);
    assert.equal((await wait(name)).value, 3);
  }
  async function confirm(producer, body) {
    await discover(producer, `${producer}-first`, body);
    assert.deepEqual(await readAsset(producer), file);
    await discover(producer, `${producer}-confirmed`, body);
  }
  await discover("renewal", "renewal-first");
  await accept("renewal first read is not confirmation", null);
  assert.equal((await draw("later")).qualified, false);
  // The earlier qualifying readiness has retired; React must never see this
  // native submit. Deliberately drive the race in this probe, not the live fixture.
  const send = page.getByRole("button", { name: "Send comment", exact: true });
  assert.equal(await page.evaluate(() => window.fixture.armSend()), 0);
  await send.click();
  const stopped = await page.evaluate(() => window.fixture.sendTrace());
  assert.equal(
    stopped.formSubmits,
    0,
    "Retired activation reached the React form",
  );
  assert.equal(stopped.decision?.status, "stopped");
  assert.equal(stopped.decision?.sample.reason, "discovery-pending");
  assert.equal(stopped.decision?.sample.retryable, true);
  assert.equal(formPosts, 0);
  // This is a new download URL for exactly the same ready GLB, as on the
  // producer's ordinary renewal path. Do not restamp or reset rendered.
  file = { ...file, download_url: "/model?lease=2" };
  assert.deepEqual(await readAsset("renewal"), file);
  await start(["renewal-confirmed", "renewal"]);
  const confirmRenewal = await upstream(nextRequest++);
  await accept("held confirmation has no continued authority", null);
  confirmRenewal(3);
  assert.equal((await wait("renewal-confirmed")).value, 3);
  const renewal = await obs();
  assert.ok(renewal.rendered);
  assert.equal(renewal.presentation, positive.frame.observation.presentation);
  assert.notEqual(
    renewal.confirmation.second,
    positive.frame.observation.confirmation.second,
  );
  await accept("confirmed renewal cannot use pre-confirmation paint", null);
  await page.evaluate(() => window.fixture.armSend());
  await send.click();
  const notPainted = await page.evaluate(() => window.fixture.sendTrace());
  assert.equal(notPainted.formSubmits, 0);
  assert.equal(notPainted.decision?.status, "stopped");
  assert.equal(notPainted.decision?.sample.reason, "awaiting-renewal-paint");
  assert.equal(formPosts, 0);
  await draw("held"); // Real pixels, but no new native sequence.
  await accept("renewed producer still needs native completion", null);
  const repainted = await draw("later");
  assert.equal(repainted.frame.observation.presentation, renewal.presentation);
  assert.ok(repainted.frame.observation.rendered);
  await accept(
    "same presentation repainted after ordinary renewal",
    repainted.frame.number,
  );
  await page.evaluate(() => window.fixture.armSend());
  const posted = page.waitForResponse(origin + "/fixture-submit", {
    timeout: 3500,
  });
  const acceptedResponse = await Promise.all([posted, send.click()]);
  assert.equal(acceptedResponse[0].status(), 201);
  const allowed = await page.evaluate(() => window.fixture.sendTrace());
  assert.equal(allowed.formSubmits, 1);
  assert.equal(allowed.decision?.status, "accepted");
  assert.equal(
    allowed.decision?.sample.decision.frame.number,
    repainted.frame.number,
  );
  assert.equal(formPosts, 1);
  await page.evaluate(() => {
    window.fixture.state.heldCommentAfter = window.fixture.preview.presentation;
    window.fixture.armSend();
  });
  await send.click();
  const heldClick = await page.evaluate(() => window.fixture.sendTrace());
  assert.equal(heldClick.decision?.status, "stopped");
  assert.equal(heldClick.decision?.sample.retryable, false);
  assert.equal(heldClick.formSubmits, 1);
  assert.equal(formPosts, 1);
  await page.evaluate(() => {
    window.fixture.state.heldCommentAfter = null;
  });
  console.log(
    "Trusted activation probe: pending and pre-paint stopped before submit; one trusted fresh POST; held click stopped without retry authority",
  );

  const restamp = () =>
    page.evaluate(() => {
      const { preview } = window.fixture;
      preview.presentation = { ...preview.presentation };
      preview.rendered = false;
    });
  async function freshAck(producer, label) {
    await confirm(producer);
    await restamp();
    const frame = await draw("ack");
    assert.ok(frame.qualified);
    await accept(label, frame.frame.number);
    return frame;
  }
  await abort("renewal");
  await accept("renewed producer aborted without redraw", null);
  const validFile = file;
  file = { ...validFile, id: "removed-before-confirmation" };
  await discover("incompatible-early", "incompatible-early-first");
  assert.deepEqual(await readAsset("incompatible-early"), file);
  await abort("incompatible-early");
  file = validFile;
  await confirm("restored-before-confirmation");
  await draw("later");
  await accept("aborted mismatch cannot revive the old native ack", null);
  await restamp();
  const restored = await draw("ack");
  assert.ok(restored.qualified);
  await abort("restored-before-confirmation");

  await discover("late-library", "late-library-first");
  file = { ...validFile, id: "late-incompatible-file" };
  const lateFile = file;
  const hold = (holdMetadata = {
    received: Promise.withResolvers(),
    release: Promise.withResolvers(),
  });
  const lateRead = readAsset("late-library");
  void lateRead.catch(() => {});
  await hold.received.promise;
  try {
    file = { ...validFile, download_url: "/model?lease=3" };
    await confirm("signed-renewed");
    const signed = await draw("later");
    await accept(
      "same ready file with renewed URL keeps the ack",
      signed.frame.number,
    );
    hold.release.resolve();
    assert.deepEqual(await lateRead, lateFile);
    const unchanged = await draw("later");
    await accept(
      "superseded incompatible metadata cannot retire the live ack",
      unchanged.frame.number,
    );
  } finally {
    hold.release.resolve();
  }
  await abort("late-library");
  await abort("signed-renewed");

  file = { ...file, id: "replacement-file" };
  await confirm("changed-lease");
  await draw("later");
  await accept(
    "same body with a different library file cannot inherit ack",
    null,
  );
  await abort("changed-lease");
  file = validFile;

  await confirm("recovered-lease");
  await draw("later");
  await accept("restored file cannot revive the retired ack", null);
  await restamp();
  const recovered = await draw("ack");
  assert.ok(recovered.qualified);
  await accept("restored file with its own native ack", recovered.frame.number);
  await abort("recovered-lease");

  // Only for the body faults, let differing real JSON reach the browser
  // witness without the separate revision gate's strict repeated-body check.
  gateResponses = false;
  const [operation] = proposal.operations;
  const changed = {
    ...proposal,
    operations: [
      { ...operation, data: { ...operation.data, position: [1, 0, 0] } },
    ],
  };
  await confirm("changed", changed);
  await draw("later");
  await accept("equal-revision changed body cannot inherit native ack", null);
  await abort("changed");

  await freshAck("pre-mismatch", "fresh native ack before inconsistent pair");
  await abort("pre-mismatch");
  await discover("mismatched", "mismatched-first");
  assert.deepEqual(await readAsset("mismatched"), file);
  await discover("mismatched", "mismatched-second", changed);
  await draw("later");
  await accept("different bodies on one signal do not confirm", null);
  await abort("mismatched");
  gateResponses = true;
  const fresh = await freshAck(
    "fresh",
    "fresh current acknowledgement after abort",
  );
  await abort("fresh");
  await confirm("same-revision");
  const liveReplacement = await obs();
  assert.equal(liveReplacement.sequence, fresh.frame.observation.sequence);
  assert.notEqual(
    liveReplacement.confirmation.second,
    fresh.frame.observation.confirmation.second,
  );
  await accept("new same-revision confirmation cannot reuse ack", null);
  await restamp();
  const replacement = await draw("ack");
  assert.ok(replacement.qualified);
  await accept(
    "fresh ack of same-revision replacement",
    replacement.frame.number,
  );
  await page.evaluate(() => {
    const { preview } = window.fixture;
    preview.pairedCommentCamera = { revision: 2 };
  });
  await accept("paired revision retired without redraw", null);
  await page.evaluate(() => {
    const { preview } = window.fixture;
    preview.pairedCommentCamera = { revision: 3 };
    // Same revision, camera, and rendered flag, but not the drawn stamp.
    preview.presentation = { ...preview.presentation };
  });
  await accept("presentation replaced without redraw", null);
  await restamp();
  const restamped = await draw("ack");
  assert.ok(restamped.qualified);
  await accept("fresh restamped frame", restamped.frame.number);
  await page.evaluate(() => window.fixture.retireRenderer());
  assert.equal((await obs()).sequence, restamped.frame.observation.sequence);
  await accept("renderer generation retired without redraw", null);
  await draw("later");
  await accept("new renderer paint without its native ack", null);
  await restamp();
  const remounted = await draw("ack");
  assert.ok(remounted.qualified);
  await accept("fresh renderer frame", remounted.frame.number);
  assert.equal(await page.evaluate(() => window.fixture.replaceCanvas()), true);
  await accept("replacement canvas has not drawn", null);
  await restamp();
  const newCanvas = await draw("ack");
  assert.ok(newCanvas.qualified);
  await accept("replacement canvas is not original WebGL owner", null);
  await accept("fresh frame on replacement canvas", newCanvas.frame.number, 2);

  await start(["next"]);
  const next = await upstream(nextRequest++); // Enrolled while the old Send still owned the driver.
  const send4 = gates.arm(4);
  next(4);
  assert.equal((await send4.held).scene_revision, 4);
  assert.equal(await page.evaluate(() => window.reads.next.done), false);
  send4.release();
  assert.equal((await wait("next")).value, 4);

  await start(["teardown"]);
  const send5 = gates.arm(5);
  (await upstream(nextRequest++))(5);
  await send5.held;
  gates.close();
  assert.equal((await wait("teardown")).error, "TypeError");
  await Promise.all(jobs);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ decisions }));
  assert.deepEqual(
    decisions.filter(([, expected, actual]) => actual !== expected),
    [],
  );
  console.log(
    "PASS: pre-arm/prior-Send arrivals, old pass, cancellation, live confirmation, held/native-frame negatives, fresh ack, teardown",
  );
} finally {
  gates.close();
  await browser?.close();
  await new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  });
}
