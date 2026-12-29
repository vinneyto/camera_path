import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

export async function recordAnnotationHold(report, commit, observeHold) {
  // Keep the 201/readback path independent of every browser round trip.
  await report("commit-0.json", commit, { once: true });
  const held = await observeHold();
  await report("receipt-held.json", held);
  return held;
}

export function heldAnnotationProblem(sample, boundary, expected) {
  const { frame, sameCanvas, live, draw, controls } = sample;
  if (!sameCanvas || frame?.owner !== expected.owner)
    return "missing or replaced canvas owner";
  if (
    !(
      frame.started > boundary.at &&
      frame.at >= frame.started &&
      frame.number > boundary.number
    ) ||
    frame.phase !== boundary.phase
  )
    return "no same-canvas draw completed after the hold boundary";
  const prior = sample.previousFrame;
  if (
    prior?.phase !== boundary.phase ||
    prior.owner !== frame.owner ||
    !(
      prior.started > boundary.at &&
      prior.number > boundary.number &&
      prior.number < frame.number
    )
  )
    return "fewer than two completed draws on the held canvas";
  if (
    frame.observation?.held !== true ||
    live?.held !== true ||
    frame.observation.renderer !== expected.renderer ||
    live.renderer !== expected.renderer ||
    controls?.heldPresentation !== expected.presentation ||
    controls.cameraOnly !== false
  )
    return "no exact live held After owner";
  const heldDraw = {
    presentation: expected.presentation,
    aligned: true,
    readOnly: true,
    captureOnly: false,
    interactive: false,
    canEdit: false,
    pickDisabled: true,
  };
  if (
    ![frame.drawBefore, frame.drawAfter, draw].every(
      (seen) =>
        seen &&
        Object.entries(heldDraw).every(([key, value]) => seen[key] === value),
    )
  )
    return "held draw not positively display-only at native render and live read";
  if (
    !(frame.annotationOccludesScene
      ? frame.green >= 18 && frame.blue >= 18
      : frame.exposedGreen >= 18 && frame.exposedBlue >= 18)
  )
    return "held After or saved pixels missing";
  if (
    controls.selection !== expected.selection ||
    (expected.selection === "surface" && !controls.previewHit) ||
    controls.placement !== false ||
    controls.ordinaryPhoto !== "refused" ||
    controls.comparisonPhoto !== "refused" ||
    !["enabled", "disabled"].includes(controls.screenshot) ||
    (expected.selection === "surface" && controls.screenshot !== "disabled") ||
    controls.pending !== null ||
    !Array.isArray(controls.apply) ||
    controls.apply.some((button) => button.enabled !== false)
  )
    return "held placement, Screenshot scope or Apply exclusion not observed";
  return null;
}

export function annotationGlbTransfers(requests, oldDocument, newDocument) {
  assert.ok(
    oldDocument.id &&
      oldDocument.id === newDocument.id &&
      oldDocument.loaderId &&
      newDocument.loaderId &&
      oldDocument.loaderId !== newDocument.loaderId,
    "Reload did not replace the exact main document",
  );
  let beforeReload = 0;
  for (const { frameId, loaderId } of requests) {
    assert.ok(
      frameId === oldDocument.id &&
        (loaderId === oldDocument.loaderId ||
          loaderId === newDocument.loaderId),
      "Tagged GLB request without an identified document owner",
    );
    beforeReload += loaderId === oldDocument.loaderId;
  }
  return { beforeReload, reloadGets: requests.length - beforeReload };
}

export function assertAnnotationGlbBoundary(
  baseline,
  before,
  final,
  transfers,
) {
  assert.ok(
    final && final.persisted === false && final.document === before.document,
    "No final GLB parse count from the pre-reload document",
  );
  assert.equal(
    before.parses,
    baseline.parses,
    "Unchanged After GLB parsed again before reload (including Close)",
  );
  assert.equal(
    final.parses,
    baseline.parses,
    "Unchanged After GLB parsed again at old-document exit",
  );
  assert.equal(
    transfers.beforeReload,
    baseline.binaryGets,
    "Unchanged After GLB fetched again before reload (including Close)",
  );
}

// Read the mounted viewport's native metadata at the actual Screenshot click.
// This observer neither requests a product capture nor changes the scene.
export function observeAnnotationInput(selector) {
  const events = (window.annotationInput = []);
  for (const type of ["click", "pointerdown", "pointermove", "pointerup"]) {
    window.addEventListener(
      type,
      (event) => {
        const target = event.target;
        if (type === "click" && target.closest?.('[aria-label="Screenshot"]')) {
          const scene = document.querySelector(selector);
          const view =
            scene && window.afterSettlement.read(scene, false, true)?.view;
          events.push({
            type,
            trusted: event.isTrusted,
            view: view && JSON.parse(JSON.stringify(view)),
          });
        } else if (
          type !== "click" &&
          target.matches?.('canvas[aria-label="Annotation canvas"]') &&
          (type !== "pointermove" || event.buttons === 1)
        ) {
          events.push({
            type,
            trusted: event.isTrusted,
            xy: [event.clientX, event.clientY],
          });
        }
      },
      true,
    );
  }
}

export async function drawAnnotation(page, buffer, output) {
  const button = (name) => page.getByRole("button", { name, exact: true });
  const drawing = page.getByLabel("Annotation canvas", { exact: true });
  const raster = page.locator(
    "[data-scene-annotation] div[aria-hidden=true] > canvas",
  );
  await button("Screenshot").click();
  await drawing.waitFor({ timeout: 8500 });
  const clean = await raster.evaluate((el) => ({
    size: [el.width, el.height],
    png: el.toDataURL("image/png"),
  }));
  assert.deepEqual(clean.size, buffer);
  await writeFile(
    join(output, "clean-after-backdrop.png"),
    Buffer.from(clean.png.split(",")[1], "base64"),
  );
  const box = await drawing.boundingBox();
  assert.ok(box?.width > 0 && box.height > 0);
  const start = [box.x + box.width * 0.44, box.y + box.height * 0.26];
  const end = [start[0] + 85, start[1] + 25];
  for (const point of [start, end]) {
    assert.ok(
      await drawing.evaluate(
        (el, point) => document.elementFromPoint(...point) === el,
        point,
      ),
    );
  }
  await page.mouse.move(...start);
  await page.mouse.down();
  await page.mouse.move(...end, { steps: 9 });
  await page.mouse.up();
  await page.waitForFunction(() =>
    document.querySelector('button[aria-label="Undo"]:enabled'),
  );
  const events = await page.evaluate(() => window.annotationInput);
  const [click, down, ...stroke] = events;
  const up = stroke.pop();
  assert.equal(click?.type, "click");
  assert.ok(
    click.view?.view_matrix.length === 16,
    "Missing native view at Screenshot activation",
  );
  assert.equal(down?.type, "pointerdown");
  assert.equal(up?.type, "pointerup");
  assert.ok(
    stroke.length >= 5 && stroke.every(({ type }) => type === "pointermove"),
  );
  assert.ok(events.every(({ trusted }) => trusted));
  return { clean, box, events };
}

export function annotationPayload(body, { clean, box, events }) {
  const annotation = body.annotation;
  assert.ok(annotation?.png_base64, "No real annotation in native POST");
  const { png_base64: png, strokes, ...view } = annotation;
  assert.deepEqual(
    view,
    events[0].view,
    "POST view differs from the native Screenshot frame",
  );
  assert.deepEqual([view.raster_width, view.raster_height], clean.size);
  assert.equal(strokes.length, 1);
  const [stroke] = strokes;
  assert.ok(stroke.points.length >= 5);
  const endpoints = [events[1], events.at(-1)].map(({ xy: [x, y] }) => [
    (x - box.x) / box.width,
    (y - box.y) / box.height,
  ]);
  for (const [i, point] of [stroke.points[0], stroke.points.at(-1)].entries()) {
    assert.ok(
      point.every((value, j) => Math.abs(value - endpoints[i][j]) < 0.002),
    );
  }
  const bytes = Buffer.from(png, "base64");
  assert.equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  return { size: bytes.length, sha256: digest(bytes) };
}

// Called on the browser's decoded bitmaps, not a second capture of the scene.
export async function compareAnnotationPixels({ clean, saved, stroke }) {
  async function decode(data) {
    const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
    const image = await createImageBitmap(
      new Blob([bytes], { type: "image/png" }),
    );
    try {
      const canvas = new OffscreenCanvas(image.width, image.height);
      const ctx = canvas.getContext("2d");
      ctx.drawImage(image, 0, 0);
      return ctx.getImageData(0, 0, image.width, image.height);
    } finally {
      image.close();
    }
  }
  const a = await decode(clean);
  const b = await decode(saved);
  const { width, height } = a;
  if (b.width !== width || b.height !== height)
    throw new Error("Wrong PNG size");
  const pad = stroke.width_css_px * 3 + 5;
  const x = stroke.points.map(([u]) => u * width);
  const y = stroke.points.map(([, v]) => v * height);
  const rgb = stroke.color
    .slice(1)
    .match(/../g)
    .map((hex) => Number.parseInt(hex, 16));
  const roi = [
    Math.min(...x) - pad,
    Math.min(...y) - pad,
    Math.max(...x) + pad,
    Math.max(...y) + pad,
  ];
  let changed = 0,
    colored = 0;
  const green = [0, 0],
    blue = [0, 0];
  const rasters = [a.data, b.data];
  for (let i = 0; i < a.data.length; i += 4) {
    for (let j = 0; j < rasters.length; j++) {
      const data = rasters[j];
      const r = data[i],
        g = data[i + 1],
        blueChannel = data[i + 2];
      green[j] += g > 80 && g > 2 * r && g > 2 * blueChannel;
      blue[j] +=
        blueChannel > 80 && blueChannel > 1.5 * r && blueChannel > 1.2 * g;
      if (data[i + 3] !== 255) throw new Error("Non-opaque screenshot pixel");
    }
    if ([0, 1, 2].every((c) => a.data[i + c] === b.data[i + c])) continue;
    const px = (i / 4) % width,
      py = Math.floor(i / 4 / width);
    if (px < roi[0] || py < roi[1] || px > roi[2] || py > roi[3]) {
      throw new Error("PNG changed outside the pointer stroke");
    }
    changed++;
    colored +=
      rgb.reduce((sum, value, c) => sum + Math.abs(value - b.data[i + c]), 0) <=
      20;
  }
  return { size: [width, height], green, blue, changed, colored };
}

export async function reopenAnnotation(
  page,
  { origin, project, pin, message, text, size, sha256 },
  beforeReload,
  afterReload,
) {
  const href = `${origin}/api/v1/projects/${project}/comment-pins/${pin}/thread/messages/${message}/annotation`;
  const button = (name) => page.getByRole("button", { name, exact: true });
  const requests = [];
  function observeImageRequest(request) {
    if (request.url() === href || request.url() === `${href}?thumbnail=true`) {
      requests.push([request.method(), request.url()]);
    }
  }
  function waitForImage(url) {
    const waiting = page.waitForResponse(
      (response) =>
        response.url() === url && response.request().method() === "GET",
    );
    // Observe rejection before the action that should cause the request.
    void waiting.catch(() => {});
    return waiting;
  }
  async function readImage(waiting) {
    const response = await waiting;
    assert.equal(response.status(), 200);
    assert.match(response.headers()["content-type"], /^image\/png(?:$|;)/);
    return digest(await response.body());
  }
  async function imageInfo(el) {
    await el.decode();
    const rect = el.getBoundingClientRect();
    return {
      size: [el.naturalWidth, el.naturalHeight],
      src: el.currentSrc,
      fits:
        rect.width > 0 &&
        rect.height > 0 &&
        rect.left >= 0 &&
        rect.top >= 0 &&
        rect.right <= innerWidth &&
        rect.bottom <= innerHeight,
    };
  }
  let started = false;
  try {
    await button("Close comment").click();
    await page.waitForURL(`${origin}/projects/${project}`);
    page.on("request", observeImageRequest);
    await beforeReload();
    started = true;
    await page.reload({ waitUntil: "domcontentloaded", timeout: 30_000 });
  } catch (error) {
    // A failed lifecycle wait does not mean the old document survived.
    // Preserve the boundary evidence without letting diagnostics replace it.
    try {
      await afterReload({ started, error });
    } catch {
      // The boundary callback records its own diagnostic failure.
    }
    throw error;
  }
  await afterReload({ started });
  assert.equal(
    await page.evaluate(
      () => performance.getEntriesByType("navigation")[0].type,
    ),
    "reload",
  );
  const thumbnailResponse = waitForImage(`${href}?thumbnail=true`);
  await button(`Open comment: ${text}`)
    .and(page.locator(`#desktop-comment-pin-${pin}`))
    .click();
  await page.waitForURL(`${origin}/projects/${project}/comment/${pin}`);
  await page
    .getByLabel("Comment history")
    .getByText(text, { exact: true })
    .waitFor();
  await page.waitForFunction(() =>
    [
      ...document.querySelectorAll(
        '[aria-label="Scene comparison"] button[aria-pressed="true"]:enabled',
      ),
    ].some((el) => el.textContent.trim() === "After" && el.checkVisibility()),
  );
  const trigger = button("Open scene annotation");
  const thumb = await trigger.locator("img").evaluate(imageInfo);
  assert.equal(thumb.src, `${href}?thumbnail=true`);
  const thumbnailSha256 = await readImage(thumbnailResponse);
  assert.deepEqual(
    requests,
    [["GET", thumb.src]],
    "Original requested before opening lightbox",
  );
  const originalResponse = waitForImage(href);
  await trigger.click();
  const image = page.getByRole("dialog").locator("img");
  await image.waitFor({ state: "visible" });
  const original = await image.evaluate(imageInfo);
  assert.equal(original.src, href);
  assert.deepEqual(original.size, size);
  assert.ok(original.fits, "Saved lightbox image extends beyond the viewport");
  assert.equal(await readImage(originalResponse), sha256);
  assert.deepEqual(requests, [
    ["GET", thumb.src],
    ["GET", href],
  ]);
  return {
    pin,
    message,
    originalSize: original.size,
    sha256,
    thumbnail: thumb.size,
    thumbnailSha256,
  };
}
