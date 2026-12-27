import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { createServer } from "vite";
import { verifyExplodedGroup } from "./scene-groups-fixture/verify-exploded-group.mjs";
import { verifyExplodedAutoframe } from "./scene-groups-fixture/verify-exploded-autoframe.mjs";
import {
  verifyExplodedOutsideLight,
  verifyLateExplodedBounds,
} from "./scene-groups-fixture/verify-exploded-layout-regressions.mjs";
import { verifyExplodedViewport } from "./scene-groups-fixture/verify-exploded-viewport.mjs";

if (process.env.CP_TEST_SCENE_GROUPS !== "1")
  throw new Error("Opt in with CP_TEST_SCENE_GROUPS=1 (loopback fixture)");
const root = new URL("../", import.meta.url);
const renderer = process.env.CP_GROUP_RENDERER ?? "webgl";
const splats = process.env.CP_GROUP_SPLATS === "1";
const exploded = process.env.CP_GROUP_EXPLODED === "1";
const spec = process.env.CP_GROUP_SPEC;
assert.ok(
  !spec ||
    (exploded && ["autoframe", "late", "light", "viewport"].includes(spec)),
);
assert.ok(["webgpu", "webgl"].includes(renderer));
const tsconfig = JSON.parse(
  await readFile(new URL("tsconfig.json", root), "utf8"),
);
const release = Promise.withResolvers();
const held = Promise.withResolvers();
const framingParts = new Map(
  ["passive", "interactive"].map((scenario) => [
    `/framing-${scenario}.glb`,
    { requested: Promise.withResolvers(), release: Promise.withResolvers() },
  ]),
);
// One square GLB using embedded XYZ, normal and index bytes; no fixture download.
function makePartGlb(maxX) {
  const data = Buffer.alloc(108);
  [-0.45, -0.45, 0, maxX, -0.45, 0, maxX, 0.45, 0, -0.45, 0.45, 0].forEach(
    (value, i) => data.writeFloatLE(value, i * 4),
  );
  for (let i = 0; i < 4; i++) data.writeFloatLE(1, 48 + i * 12 + 8);
  [0, 1, 2, 0, 2, 3].forEach((value, i) =>
    data.writeUInt16LE(value, 96 + i * 2),
  );
  const json = JSON.stringify({
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [
      {
        primitives: [
          { attributes: { POSITION: 0, NORMAL: 1 }, indices: 2, material: 0 },
        ],
      },
    ],
    materials: [
      {
        pbrMetallicRoughness: {
          baseColorFactor: [0.75, 0.08, 0.06, 1],
          metallicFactor: 0,
          roughnessFactor: 1,
        },
      },
    ],
    buffers: [{ byteLength: data.length }],
    bufferViews: [
      { buffer: 0, byteLength: 48 },
      { buffer: 0, byteOffset: 48, byteLength: 48 },
      { buffer: 0, byteOffset: 96, byteLength: 12 },
    ],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: 4,
        type: "VEC3",
        min: [-0.45, -0.45, 0],
        max: [maxX, 0.45, 0],
      },
      { bufferView: 1, componentType: 5126, count: 4, type: "VEC3" },
      { bufferView: 2, componentType: 5123, count: 6, type: "SCALAR" },
    ],
  });
  const src = Buffer.from(json.padEnd(Math.ceil(json.length / 4) * 4, " "));
  const glb = Buffer.alloc(28 + src.length + data.length);
  for (const [offset, value] of [
    [0, 0x46546c67],
    [4, 2],
    [8, glb.length],
    [12, src.length],
    [16, 0x4e4f534a],
    [20 + src.length, data.length],
    [24 + src.length, 0x004e4942],
  ])
    glb.writeUInt32LE(value, offset);
  src.copy(glb, 20);
  data.copy(glb, 28 + src.length);
  return glb;
}
const glb = makePartGlb(0.45);
// The last GLB's real vertices extend well beyond its pending framing box.
const wideGlb = makePartGlb(8.45);
const fields =
  "x y z f_dc_0 f_dc_1 f_dc_2 opacity scale_0 scale_1 scale_2 rot_0 rot_1 rot_2 rot_3".split(
    " ",
  );
const splatHeader = Buffer.from(
  `ply\nformat binary_little_endian 1.0\nelement vertex 3\n${fields.map((name) => `property float ${name}\n`).join("")}end_header\n`,
);
const splatData = Buffer.alloc(3 * fields.length * 4);
for (const [index, x] of [-0.12, 0, 0.12].entries())
  [x, 0, 0, 1.5, -1.5, -1.25, 4, -2.0, -2.0, -2.0, 1, 0, 0, 0].forEach(
    (value, i) =>
      splatData.writeFloatLE(value, (index * fields.length + i) * 4),
  );
const ply = Buffer.concat([splatHeader, splatData]);
const reads = new Map();
const server = await createServer({
  configFile: false,
  root: fileURLToPath(root),
  resolve: {
    alias: Object.entries(tsconfig.compilerOptions.paths)
      .sort(([a], [b]) => b.length - a.length)
      .map(([pattern, [path]]) => ({
        find: new RegExp(`^${pattern.replace(/\*/g, "(.*)")}$`),
        replacement: fileURLToPath(new URL(path.replace(/\*/g, "$1"), root)),
      })),
  },
  server: { host: "127.0.0.1", port: 0, watch: null },
  plugins: [
    {
      name: "synthetic-group-geometry",
      configureServer(vite) {
        vite.middlewares.use((request, response, next) => {
          if (request.url === "/outside.ply") {
            response.setHeader("Content-Type", "application/octet-stream");
            response.end(ply);
            return;
          }
          const framing = framingParts.get(request.url);
          if (!framing && !["/part-a.glb", "/part-b.glb"].includes(request.url))
            return next();
          reads.set(request.url, (reads.get(request.url) ?? 0) + 1);
          if (request.url === "/part-b.glb") held.resolve();
          const send = () => {
            response.setHeader("Content-Type", "model/gltf-binary");
            response.setHeader("Cache-Control", "no-store");
            response.end(framing ? wideGlb : glb);
          };
          if (framing) {
            framing.requested.resolve();
            void framing.release.promise.then(send);
          } else if (request.url === "/part-b.glb")
            void release.promise.then(send);
          else send();
        });
      },
    },
  ],
});
let browser;
async function runFixture() {
  await server.listen();
  const { port } = server.httpServer.address();
  browser = await chromium.launch({
    executablePath: process.env.CP_EDITOR_CHROMIUM_PATH,
    args: [
      "--enable-unsafe-swiftshader",
      "--use-angle=swiftshader",
      "--enable-unsafe-webgpu",
      "--use-vulkan=swiftshader",
      "--enable-features=Vulkan",
    ],
  });
  const url = `http://127.0.0.1:${port}/scripts/scene-groups-fixture/?${renderer}${splats ? "&splats" : ""}${exploded ? "&exploded" : ""}`;
  const page = await browser.newPage({
    viewport: { width: 1200, height: 680 },
  });
  page.setDefaultTimeout(45000);
  const errors = [];
  page.on("pageerror", (error) => {
    errors.push(error.message);
    console.error(error);
  });
  page.on("console", (message) => {
    if (
      /GPUValidationError|Invalid CommandBuffer|Error while parsing WGSL|Error while validating/.test(
        message.text(),
      )
    ) {
      errors.push(message.text());
      console.error(message.text());
    }
  });
  let scene;
  let revision = 7;
  let guest = false;
  const sessionUrl = new URL("/api/v1/auth/session", url).href;
  const sessionReads = [];
  const writes = [];
  const mutationRequests = [];
  page.on("request", (request) => {
    if (!["GET", "HEAD", "OPTIONS"].includes(request.method()))
      mutationRequests.push({ method: request.method(), url: request.url() });
  });
  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    // AuthProvider revalidates even a fresh session during a slow render run.
    if (request.url() === sessionUrl && request.method() === "GET") {
      const status = guest ? 401 : 200;
      sessionReads.push(status);
      return route.fulfill({
        status,
        json: guest
          ? { detail: "Fixture: not signed in" }
          : {
              user_id: "editor",
              username: "editor",
              session_id: "fixture-session",
            },
      });
    }
    if (!path.includes("/scene-objects"))
      return route.fulfill({
        status: 404,
        json: { detail: "Fixture: not a real backend" },
      });
    if (request.method() === "GET")
      return route.fulfill({
        json: scene ?? [],
        headers: { ETag: `"${revision}"` },
      });
    const body = request.postDataJSON();
    writes.push({ path, body, match: request.headers()["if-match"], guest });
    assert.equal(guest, false);
    assert.equal(request.headers()["if-match"], `"${revision}"`);
    revision++;
    if (path.endsWith("/group")) {
      assert.deepEqual(body, { object_ids: ["outer", "near"] });
      const group = {
        ...scene[0],
        id: "created",
        name: "Group",
        sort_order: scene.length,
      };
      scene = scene
        .map((row) =>
          body.object_ids.includes(row.id)
            ? { ...row, parent_id: group.id }
            : row,
        )
        .concat(group);
      return route.fulfill({
        status: 201,
        json: group,
        headers: { ETag: `"${revision}"` },
      });
    }
    assert.ok(path.endsWith("/created/ungroup"));
    scene = scene
      .filter((row) => row.id !== "created")
      .map((row, i) => ({
        ...row,
        parent_id: row.parent_id === "created" ? null : row.parent_id,
        sort_order: i,
      }));
    return route.fulfill({ status: 204, headers: { ETag: `"${revision}"` } });
  });
  const navigate = (url) =>
    page.goto(url, { waitUntil: "commit", timeout: 120000 });
  if (spec !== "autoframe") await navigate(url);
  const canvas = page.locator("#groups canvas");
  const state = () => page.evaluate(() => window.groupFixture.state());
  const frame = () => page.evaluate(() => window.groupFixture.frame());
  const wait = (fn, arg) => page.waitForFunction(fn, arg);
  const focusPath = (path) =>
    wait(
      (expected) =>
        JSON.stringify(window.groupFixture.state().interaction.groupPath) ===
        JSON.stringify(expected),
      path,
    );
  const rootSelection = (ids) =>
    wait((expected) => {
      const { groupPath, selectedTarget, additionalObjectIds } =
        window.groupFixture.state().interaction;
      const [primary, ...additional] = expected;
      return (
        groupPath.length === 0 &&
        (primary === undefined
          ? selectedTarget === null
          : selectedTarget?.kind === "object" &&
            selectedTarget.id === primary) &&
        additionalObjectIds.length === additional.length &&
        additionalObjectIds.every((id, i) => id === additional[i])
      );
    }, ids);
  const tree = page.locator("#objects");
  const button = (name) => tree.getByRole("button", { name, exact: true });
  const selectAt = async (id, double = false) => {
    const point = (await state()).ids[id].point;
    await canvas[double ? "dblclick" : "click"]({ position: point });
  };
  const pickAt = (point) =>
    page.evaluate((point) => window.groupFixture.pick(point), point);
  const fixture = {
    page,
    canvas,
    renderer,
    state,
    wait,
    focusPath,
    selectAt,
    pickAt,
    rootSelection,
  };
  if (spec === "autoframe") {
    const autoframe = await verifyExplodedAutoframe({
      ...fixture,
      button,
      tree,
      async load(scenario) {
        const gate = framingParts.get(`/framing-${scenario}.glb`);
        const urlWithCase = new URL(url);
        urlWithCase.searchParams.set("autoframe", scenario);
        await navigate(urlWithCase.href);
        await Promise.race([
          gate.requested.promise,
          new Promise((_, reject) =>
            setTimeout(
              () =>
                reject(new Error(`No held ${scenario} framing GLB requested`)),
              110000,
            ).unref(),
          ),
        ]);
        return gate.release.resolve;
      },
    });
    assert.deepEqual(errors, []);
    assert.deepEqual(mutationRequests, []);
    console.log(
      JSON.stringify(
        { result: "pass", renderer, autoframe, mutationRequests },
        null,
        2,
      ),
    );
    return;
  }
  await Promise.race([
    held.promise,
    new Promise((_, reject) =>
      setTimeout(
        () => reject(new Error("No held group part requested")),
        110000,
      ).unref(),
    ),
  ]);
  if (splats) await wait(() => window.groupFixture.state().ids.splat);
  await wait(
    () =>
      window.groupFixture.state().rings === 1 &&
      window.groupFixture.state().ids["part-a"],
  );
  const heldState = await state();
  assert.equal(heldState.rings, 1);
  assert.equal(heldState.ids["part-b"], undefined);
  if (spec === "viewport") {
    release.resolve();
    const viewport = await verifyExplodedViewport({ ...fixture, tree, button });
    assert.deepEqual(errors, []);
    assert.deepEqual(mutationRequests, []);
    console.log(
      JSON.stringify(
        { result: "pass", renderer, viewport, mutationRequests },
        null,
        2,
      ),
    );
    return;
  }
  const lateBounds =
    exploded &&
    spec !== "light" &&
    (await verifyLateExplodedBounds(fixture, release.resolve));
  release.resolve();
  await wait(
    () =>
      window.groupFixture.state().rings === 0 &&
      window.groupFixture.state().ids["part-b"],
  );
  await frame();
  const baseline = await state();
  assert.equal(baseline.backend, renderer);
  assert.deepEqual(
    baseline.ids["part-a"].matrix,
    [0.9, 0.28, 0, 0, 0.4, 0.85, 0, 0, 0, 0, 1, 0, -1.4, 0.3, 0, 1],
  );
  const contents = process.env.CP_GROUP_CAPTURE_DIR;
  async function capture(label) {
    const png = await canvas.screenshot({
      ...(contents ? { path: `${contents}/${renderer}-${label}.png` } : {}),
    });
    return page.evaluate(
      async ({ image, points }) => {
        const img = new Image();
        img.src = `data:image/png;base64,${image}`;
        await img.decode();
        const cv = document.createElement("canvas");
        cv.width = img.width;
        cv.height = img.height;
        const ctx = cv.getContext("2d");
        ctx.drawImage(img, 0, 0);
        return Object.fromEntries(
          Object.entries(points).map(([id, { x, y }]) => [
            id,
            [...ctx.getImageData(Math.round(x), Math.round(y), 1, 1).data],
          ]),
        );
      },
      {
        image: png.toString("base64"),
        points: Object.fromEntries(
          ["near", "far", "part-a", "part-b", ...(splats ? ["splat"] : [])].map(
            (id) => [id, baseline.ids[id].point],
          ),
        ),
      },
    );
  }
  // A mounted Gaussian raycast proxy is not a completed sorted color frame.
  let before = await capture("root");
  if (splats) {
    for (
      let attempt = 0;
      attempt < 8 && before.splat[0] <= before.splat[1] * 2;
      attempt++
    ) {
      await page.evaluate(
        () =>
          new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(resolve)),
          ),
      );
      before = await capture("root");
    }
    assert.ok(
      before.splat[0] > before.splat[1] * 2,
      JSON.stringify({ before, errors }),
    );
  }
  assert.equal((await pickAt(baseline.ids["part-a"].point)).id, "outer");
  await selectAt("part-a");
  await wait(() => {
    const s = window.groupFixture.state();
    return (
      s.widgets.length === 1 &&
      s.widgets[0] === "outer" &&
      s.ids["part-a"].masked &&
      s.ids["part-b"].masked
    );
  });
  await capture("selected");
  await selectAt("part-a", true);
  await focusPath(["outer"]);
  await wait(() => window.groupFixture.state().ids.near.fogged);
  const focused = await capture("outer");
  assert.notDeepEqual(focused.near, before.near);
  assert.notDeepEqual(focused.far, before.far);
  assert.deepEqual(focused.near, focused.far);
  assert.deepEqual(focused["part-a"], before["part-a"]);
  if (splats) {
    assert.ok(
      focused.splat[1] > before.splat[1] + 15,
      JSON.stringify({ before, focused }),
    );
    assert.equal(await pickAt(baseline.ids.splat.point), null);
  }
  assert.equal(await pickAt(baseline.ids.near.point), null);
  assert.equal((await pickAt(baseline.ids["part-a"].point)).id, "part-a");
  assert.equal((await pickAt(baseline.ids["part-b"].point)).id, "inner");
  await selectAt("part-b", true);
  await focusPath(["outer", "inner"]);
  await wait(() => window.groupFixture.state().ids["part-a"].fogged);
  const nested = await capture("inner");
  assert.notDeepEqual(nested["part-a"], before["part-a"]);
  assert.deepEqual(nested["part-b"], before["part-b"]);
  assert.equal(await pickAt(baseline.ids["part-a"].point), null);
  assert.equal((await pickAt(baseline.ids["part-b"].point)).id, "part-b");
  await page.keyboard.press("Escape");
  await focusPath(["outer"]);
  await page.keyboard.press("Escape");
  await rootSelection(["outer"]);
  await page.keyboard.press("Escape");
  await rootSelection([]);
  const restored = await capture("restored");
  assert.deepEqual(restored, before);
  assert.equal((await pickAt(baseline.ids.near.point)).id, "near");
  assert.equal((await state()).ids["part-a"].uuid, baseline.ids["part-a"].uuid);
  assert.deepEqual(Object.fromEntries(reads), {
    "/part-a.glb": 1,
    "/part-b.glb": 1,
  });
  assert.equal(writes.length, 0);
  const inspection =
    exploded && !spec && (await verifyExplodedGroup({ ...fixture, contents }));
  const outsideLight =
    exploded && spec !== "late" && (await verifyExplodedOutsideLight(fixture));
  assert.deepEqual(mutationRequests, []);
  scene = await page.evaluate(() => window.groupFixture.rows);
  const [refreshedSession] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.url() === sessionUrl && response.request().method() === "GET",
    ),
    // Exercise the same session query without depending on the 60s poll.
    page.evaluate(() => window.groupFixture.refreshSession()),
  ]);
  assert.equal(refreshedSession.status(), 200);
  assert.ok(sessionReads.filter((status) => status === 200).length >= 2);
  await tree.locator("summary").click();
  await button("Add light").waitFor({ state: "visible" });
  await button("Sheared GLB A").click();
  await rootSelection(["outer"]);
  await button("GLB B").click({ modifiers: ["Control"] });
  await rootSelection([]); // Both rows resolve to the already-selected owner.
  assert.equal(await button("Group").count(), 0);
  await button("Sheared GLB A").click({ modifiers: ["Meta"] });
  await rootSelection(["outer"]);
  await button("Enter group").click();
  await focusPath(["outer"]);
  await button("Sheared GLB A").click({ modifiers: ["Control"] });
  assert.deepEqual((await state()).interaction.selectedTarget, {
    kind: "object",
    id: "part-a",
  });
  await button("Exit group").click();
  await rootSelection(["outer"]);
  await button("Outside near").click({ modifiers: ["Control"] });
  await rootSelection(["outer", "near"]);
  assert.equal(writes.length, 0);
  await button("Group").click();
  await rootSelection(["created"]);
  await button("Ungroup").click();
  await rootSelection([]);
  assert.equal(writes.length, 2);
  assert.deepEqual(
    writes.map(({ match }) => match),
    ['"7"', '"8"'],
  );
  assert.equal(scene.find(({ id }) => id === "part-a").parent_id, "outer");
  guest = true;
  await page.goto(`${url}&guest`, {
    waitUntil: "domcontentloaded",
    timeout: 120000,
  });
  await tree.locator("summary").click();
  await button("Outer group").click();
  await rootSelection(["outer"]);
  assert.equal(await button("Add light").count(), 0);
  assert.equal(await button("Ungroup").count(), 0);
  await button("Enter group").click();
  await focusPath(["outer"]);
  assert.ok(sessionReads.includes(401));
  assert.equal(writes.length, 2);
  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify(
      {
        result: "pass",
        browser: browser.version(),
        renderer,
        before,
        focused,
        nested,
        restored,
        requests: Object.fromEntries(reads),
        ...(inspection && {
          inspection: { ...inspection, mutationRequests: 0 },
        }),
        ...(lateBounds && { lateBounds }),
        ...(outsideLight && { outsideLight }),
        sessionReads,
        writes,
      },
      null,
      2,
    ),
  );
}
try {
  await runFixture();
} finally {
  release.resolve();
  for (const gate of framingParts.values()) gate.release.resolve();
  await browser?.close();
  await server.close();
}
