import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright";

const { origin, source, artifacts } = JSON.parse(process.env.CP491_FIXTURE);
const sourcePath = `/projects/${source.id}`;
const canvasSelector = "[data-project-scene] canvas";
const browser = await chromium.launch({
  timeout: 15_000,
  args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
});
const evidence = {
  attempts: [],
  samples: {},
  playing: {},
  pixelDifferences: {},
};
const images = new Map();
const cameraX = (seconds) => 0.6 * Math.min(1, Math.max(0, seconds - 4));

function assertAuthoredFrame(frame, seconds) {
  assert.equal(frame.renderer, "webgl");
  const { view_matrix: view, projection_matrix: projection } = frame.sceneView;
  // The saved quaternion looks down -Z; the saved route slides along X at Z=6.
  const expected = [
    1,
    0,
    0,
    0,
    0,
    1,
    0,
    0,
    0,
    0,
    1,
    0,
    -cameraX(seconds),
    0,
    -6,
    1,
  ];
  assert.ok(
    view.every((v, i) => Math.abs(v - expected[i]) < 0.005),
    `authored view at ${seconds}s: ${view}`,
  );
  assert.ok(
    Math.abs(projection[5] - 1 / Math.tan((20 * Math.PI) / 180)) < 0.005,
    "authored 40° lens",
  );
}

// Analyze the compositor screenshot, not the canonical-only editor capture
// (which deliberately rejects capture while native visibility is active).
async function analyzePixels({ png, reference, badgeBox }) {
  async function decode(data) {
    const image = new Image();
    image.src = `data:image/png;base64,${data}`;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.width;
    canvas.height = image.height;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(image, 0, 0);
    return ctx.getImageData(0, 0, canvas.width, canvas.height);
  }
  const { data, width, height } = await decode(png);
  const expected = reference ? await decode(reference) : null;
  if (expected && (width !== expected.width || height !== expected.height)) {
    throw new Error("Source and copy screenshot dimensions differ");
  }
  const pixels = Object.fromEntries(
    ["left", "right", "blue", "green", "line"].map((name) => [
      name,
      { count: 0, energy: 0, x: 0, y: 0 },
    ]),
  );
  let different = 0;
  // Exclude the controls above/below the scene, but keep the left placement
  // when the authored slide brings it close to the edge of the editor pane.
  for (let y = Math.floor(height * 0.13); y < height * 0.87; ++y) {
    for (let x = Math.floor(width * 0.03); x < width * 0.97; ++x) {
      const i = 4 * (y * width + x);
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      if (
        expected &&
        Math.max(
          Math.abs(r - expected.data[i]),
          Math.abs(g - expected.data[i + 1]),
          Math.abs(b - expected.data[i + 2]),
        ) > 18
      ) {
        different++;
      }
      const red = r - Math.max(g, b);
      const green = g - Math.max(r, b);
      const blue = b - Math.max(r, g);
      const magenta = Math.min(r, b) - g;
      const onBadge =
        badgeBox &&
        x >= badgeBox.left &&
        x <= badgeBox.right &&
        y >= badgeBox.top &&
        y <= badgeBox.bottom;
      // Only count the magenta native line outside the DOM badge.
      const stats =
        red > 20
          ? pixels[x < width / 2 ? "left" : "right"]
          : green > 70
            ? pixels.green
            : blue > 70
              ? pixels.blue
              : magenta > 30 && y > height * 0.6 && !onBadge
                ? pixels.line
                : undefined;
      if (!stats) continue;
      stats.count++;
      stats.energy += Math.max(red, green, blue, magenta);
      stats.x += x;
      stats.y += y;
    }
  }
  for (const stats of Object.values(pixels)) {
    if (stats.count) {
      stats.x /= stats.count;
      stats.y /= stats.count;
    }
  }
  return { width, height, pixels, different };
}

try {
  const context = await browser.newContext({
    viewport: { width: 820, height: 460 },
    deviceScaleFactor: 1,
  });
  await context.addCookies([
    {
      url: origin,
      name: "camera-path-session",
      value: process.env.CP491_EDITOR_TOKEN,
      httpOnly: true,
    },
  ]);
  const page = await context.newPage();
  page.setDefaultTimeout(25_000);
  page.on("pageerror", (error) => console.error(error.message));
  const scrubber = page.getByRole("slider", { name: "Playback position" });
  const canvas = page.locator(canvasSelector);
  const badge = page.locator("[data-measurement-label]", { hasText: "2.50 m" });
  const play = page.getByRole("button", { name: "Play", exact: true });
  const pause = page.getByRole("button", { name: "Pause", exact: true });

  async function seek(seconds) {
    await scrubber.fill(String(seconds));
    await page.waitForFunction(
      (time) =>
        document
          .querySelector('[aria-label="Playback position"]')
          ?.getAttribute("aria-valuetext") === `${time} seconds`,
      seconds,
    );
  }

  async function sample(label, phase, seconds, waitForAssets = false) {
    await seek(seconds);
    const deadline = Date.now() + 12_000;
    let result;
    do {
      const frame = await page.evaluate(() => window.editor.waitForFrame());
      if (
        frame.playback?.playing !== false ||
        frame.elapsedSeconds === undefined ||
        Math.abs(frame.elapsedSeconds - seconds) >= 1e-5
      )
        continue;
      assertAuthoredFrame(frame, seconds);
      const image = await canvas.screenshot({ timeout: 8_000 });
      const badgeBox = await badge.evaluateAll((elements, canvasSelector) => {
        const label = elements.find((el) =>
          el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }),
        );
        if (!label) return null;
        const rect = label.getBoundingClientRect();
        const canvas = document
          .querySelector(canvasSelector)
          .getBoundingClientRect();
        return {
          left: rect.left - canvas.left - 2,
          right: rect.right - canvas.left + 2,
          top: rect.top - canvas.top - 2,
          bottom: rect.bottom - canvas.top + 2,
        };
      }, canvasSelector);
      const png = image.toString("base64");
      const { pixels, different, width, height } = await page.evaluate(
        analyzePixels,
        {
          png,
          reference: images.get(phase),
          badgeBox,
        },
      );
      const badgeVisible = badgeBox !== null;
      result = {
        seconds: frame.elapsedSeconds,
        view: frame.sceneView,
        pixels,
        badgeVisible,
      };
      evidence.samples[label][phase] = result;
      if (
        waitForAssets &&
        !(
          badgeVisible &&
          [pixels.left, pixels.right, pixels.blue, pixels.green].every(
            ({ count }) => count > 300,
          )
        )
      )
        continue;
      if (label === "source") {
        images.set(phase, png);
      } else {
        evidence.pixelDifferences[phase] = different;
        assert.ok(
          different < width * height * 0.002,
          `${phase}: ${different} different scene pixels`,
        );
      }
      await writeFile(join(artifacts, `${label}-${phase}.png`), image);
      return result;
    } while (Date.now() < deadline);
    assert.fail(`${label}/${phase} at ${seconds}s: ${JSON.stringify(result)}`);
  }

  async function playback(label, title, id) {
    await page.getByRole("heading", { name: title, exact: true }).waitFor();
    await page.waitForFunction(
      (project) =>
        window.editor?.projectId === project &&
        window.editor.getStatus().state === "ready",
      id,
    );
    await page
      .getByRole("button", { name: "View from trajectory camera", exact: true })
      .click();
    evidence.samples[label] = {};
    // Load every model first; an empty/loading viewport cannot pass later Hide checks.
    const rest = await sample(label, "landed", 3.5, true);
    const start = await sample(label, "fade-start", 1);
    const fade = await sample(label, "mid-fade", 1.5);
    const lifted = await sample(label, "lifted", 2);
    assert.ok(
      start.pixels.left.count < 25,
      `${label}: Fade-in should start transparent`,
    );
    const fadeFraction = fade.pixels.left.energy / rest.pixels.left.energy;
    assert.ok(
      lifted.pixels.left.count > 300 &&
        fadeFraction > 0.1 &&
        fadeFraction < 0.85,
      `${label}: expected partial Fade-in, got ${fadeFraction}`,
    );
    assert.ok(
      lifted.pixels.left.y < rest.pixels.left.y - 30,
      `${label}: Drop-in must move just the left placement`,
    );
    for (const { pixels } of [start, fade, lifted]) {
      assert.ok(
        Math.abs(pixels.right.energy / rest.pixels.right.energy - 1) < 0.1,
        `${label}: the second placement sharing the file must not fade`,
      );
      assert.ok(
        Math.abs(pixels.right.y - rest.pixels.right.y) < 2,
        `${label}: the second placement sharing the file must not drop`,
      );
    }

    // Exercise continuous playback separately from deterministic, paused snapshots.
    await seek(4);
    await play.click();
    await pause.waitFor();
    const live = await page.evaluate(async () => {
      const deadline = performance.now() + 4000;
      do {
        const frame = await window.editor.waitForFrame();
        if (frame.playback?.playing && frame.playback.elapsed > 4.12)
          return frame;
      } while (performance.now() < deadline);
      throw new Error("Play did not submit an advancing camera frame");
    });
    assert.ok(
      live.playback.elapsed < 5.5,
      `${label}: no submitted playing sample on the authored slide`,
    );
    assertAuthoredFrame(live, live.playback.elapsed);
    evidence.playing[label] = {
      seconds: live.playback.elapsed,
      view: live.sceneView,
    };
    await pause.click();
    await play.waitFor();

    const moved = await sample(label, "camera-slid", 5.1);
    const placementHidden = await sample(label, "placement-hidden", 5.35);
    const groupHidden = await sample(label, "group-hidden", 5.75);
    const measurementHidden = await sample(label, "measurement-hidden", 6.25);
    assert.ok(
      moved.pixels.green.count > 300 &&
        moved.pixels.green.x < rest.pixels.green.x - 20,
      `${label}: authored camera must move an independent model's pixels`,
    );
    assert.ok(
      [moved.pixels.left, moved.pixels.right, moved.pixels.blue].every(
        ({ count }) => count > 300,
      ),
      `${label}: both nested placements and their outer sibling must render before Hide`,
    );
    assert.ok(
      placementHidden.pixels.left.count < 25 &&
        [
          placementHidden.pixels.right,
          placementHidden.pixels.blue,
          placementHidden.pixels.green,
        ].every(({ count }) => count > 300),
      `${label}: the direct placement key must hide only the left shared-file instance`,
    );
    for (const { pixels } of [groupHidden, measurementHidden]) {
      assert.ok(
        pixels.left.count + pixels.right.count + pixels.blue.count < 30,
        `${label}: group visibility must reach the nested placements and outer sibling`,
      );
      assert.ok(
        pixels.green.count > 300,
        `${label}: group visibility must not hide independent geometry`,
      );
    }
    assert.ok(
      groupHidden.badgeVisible && groupHidden.pixels.line.count > 35,
      `${label}: native measurement must survive the group Hide`,
    );
    assert.ok(
      !measurementHidden.badgeVisible &&
        measurementHidden.pixels.line.count < 8,
      `${label}: the measurement's own visibility key must hide its native line and badge`,
    );
  }

  await page.goto(`${origin}${sourcePath}`, { waitUntil: "domcontentloaded" });
  await playback("source", source.name, source.id);

  let copy;
  await page.route(`${origin}/api/v1${sourcePath}/duplicate`, async (route) => {
    const request = route.request();
    assert.equal(request.method(), "POST");
    const body = request.postDataJSON();
    const etag = request.headers()["if-match"];
    assert.equal(etag, `"${source.revision}"`);
    assert.deepEqual(Object.keys(body), ["request_id"]);
    assert.match(
      body.request_id,
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    const receipt = await route.fetch();
    assert.equal(receipt.status(), 201);
    assert.equal(receipt.headers().etag, '"0"');
    const data = await receipt.json();
    evidence.attempts.push({ etag, body, result: data.id });
    if (!copy) {
      copy = data;
      assert.notEqual(copy.id, source.id);
      assert.equal(copy.name, `${source.name} (copy)`);
      await route.abort("failed");
    } else {
      assert.deepEqual(data, copy);
      await route.fulfill({ response: receipt });
    }
  });
  await page.goto(origin, { waitUntil: "domcontentloaded" });
  // The create field is only visible after the app accepts the editor session.
  await page.getByRole("textbox", { name: "Project name" }).waitFor();
  async function duplicateFromMenu(captureMenu = false) {
    await page
      .getByRole("link", { name: source.name, exact: true })
      .click({ button: "right" });
    const duplicate = page.getByRole("menuitem", {
      name: "Duplicate project",
      exact: true,
    });
    if (captureMenu) {
      await duplicate.waitFor();
      await page.screenshot({ path: join(artifacts, "duplicate-menu.png") });
    }
    await duplicate.click();
  }
  await duplicateFromMenu(true);
  await page
    .getByRole("alert")
    .filter({ hasText: /Could not confirm the project copy/ })
    .waitFor();
  assert.equal(evidence.attempts.length, 1);
  assert.equal(page.url(), `${origin}/`);
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.getByRole("textbox", { name: "Project name" }).waitFor();
  await duplicateFromMenu();
  await page.waitForURL(`${origin}/projects/${copy.id}`);
  assert.equal(evidence.attempts.length, 2);
  assert.deepEqual(evidence.attempts[0], evidence.attempts[1]);
  await playback("copy", copy.name, copy.id);
  for (const [phase, a] of Object.entries(evidence.samples.source)) {
    const b = evidence.samples.copy[phase];
    assert.equal(a.seconds, b.seconds);
    assert.deepEqual(a.view, b.view);
    assert.equal(a.badgeVisible, b.badgeVisible);
  }
  console.log(
    `Editor menu and lost-response reload opened one copy; ${Object.keys(evidence.samples.source).length} paused WebGL snapshots and authored Play matched.`,
  );
} finally {
  await writeFile(
    join(artifacts, "browser-evidence.json"),
    JSON.stringify(evidence, null, 2),
  );
  await browser.close();
}
