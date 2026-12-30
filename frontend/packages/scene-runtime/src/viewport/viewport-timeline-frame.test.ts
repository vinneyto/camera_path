import { viewportTimelineVisibilityDependents } from "./with-viewport-timeline-visibility-dependents";
import {
  isViewportPickVisible,
  readViewportPickPresentation,
} from "@camera-path/render-pipeline";
import {
  BoxGeometry,
  Group,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  PerspectiveCamera,
  Raycaster,
  Scene,
  Vector3,
} from "three";
import { describe, expect, it, vi } from "vitest";
import {
  ViewportTimelineFrame,
  type ViewportTimelineSource,
} from "./viewport-timeline-frame";
import {
  viewportTimelineContactBases,
  viewportTimelinePlacements,
} from "./viewport-timeline-placements";
import { readTimelineBadgePresentation } from "./publish-timeline-badges";
import { raycastSceneAtPointer } from "../interaction/raycast-scene-at-pointer";
import { raycastPlacementSurfaces } from "../picking/raycast-placement-surfaces";

const source: ViewportTimelineSource = {
  revision: 31,
  objects: [
    { id: "parent", parent_id: null, group: true, visible: true },
    { id: "mesh", parent_id: "parent", visible: true },
    { id: "child", parent_id: "parent", visible: false },
  ],
  tracks: [
    {
      property: "visible",
      enabled: true,
      target: { kind: "group", id: "parent" },
      keys: [
        { id: "hide", time_seconds: 1, value: false },
        { id: "show", time_seconds: 2, value: true },
      ],
    },
  ],
};

function fixture() {
  const scene = new Scene();
  const mesh = new Group();
  const child = new Group();
  child.visible = false;
  mesh.position.x = 2;
  scene.add(mesh, child);
  viewportTimelinePlacements.set(mesh, "mesh");
  viewportTimelinePlacements.set(child, "child");
  const camera = new PerspectiveCamera();
  const ready = vi.fn(() => true);
  const report = vi.fn();
  const disposeGate = vi.fn();
  const drawWithoutGaussians = vi.fn((draw: () => void) => draw());
  const owner = new ViewportTimelineFrame(scene, {
    container: null,
    beginViewportVisibility: () => ({
      ready,
      draw: (render) => render(),
      drawWithoutGaussians,
      dispose: disposeGate,
    }),
    createCloud() {
      throw new Error("Not part of this fixture");
    },
    createHighlightVolume() {
      throw new Error("Not part of this fixture");
    },
    dispose: vi.fn(),
    invalidate: vi.fn(),
  });
  const submit = (
    elapsedSeconds: number,
    overrides?: Partial<Parameters<typeof owner.submit>[0]>,
  ) =>
    owner.submit({
      source,
      elapsedSeconds,
      camera,
      draw: vi.fn(),
      canDraw: () => true,
      capture: false,
      report,
      ...overrides,
    });
  return {
    scene,
    mesh,
    child,
    camera,
    owner,
    ready,
    report,
    submit,
    disposeGate,
    drawWithoutGaussians,
  };
}

describe("viewport timeline admission", () => {
  it("draws a held visibility sample without reviving prior or new picks", () => {
    const { owner, scene, mesh, submit } = fixture();
    let epoch = 0;
    const admittedEpoch = epoch;
    expect(submit(0, { canPick: () => epoch === admittedEpoch })).toBe(true);
    const original = readViewportPickPresentation(scene)!;
    const originalHit = owner.captureHit(mesh);
    expect(original.isCurrent()).toBe(true);
    expect(originalHit?.()).toBe(true);

    epoch++;
    expect(original.isCurrent()).toBe(false);
    expect(originalHit?.()).toBe(false);
    const heldDraw = vi.fn(() => expect(mesh.visible).toBe(false));
    expect(submit(1, { canPick: () => false, draw: heldDraw })).toBe(true);
    expect(heldDraw).toHaveBeenCalledOnce();
    expect(mesh.visible).toBe(true);
    const held = readViewportPickPresentation(scene)!;
    expect(held.isCurrent()).toBe(false);
    expect(isViewportPickVisible(scene, mesh)).toBe(false);
    expect(owner.captureHit(mesh)).toBeUndefined();

    expect(submit(2)).toBe(true);
    expect(owner.captureHit(mesh)?.()).toBe(true);
    expect(held.isCurrent()).toBe(false);
    expect(originalHit?.()).toBe(false);
  });

  it("rechecks authored membership after the exit deadline and releases native ownership after drawing", () => {
    const { owner, ready, report, submit, disposeGate } = fixture();
    submit(1);
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    try {
      ready.mockReturnValue(false);
      expect(submit(1, { source: undefined })).toBe(false);
      now.mockReturnValue(4001);
      ready.mockReturnValue(true);
      const draw = vi.fn(() => {
        expect(owner.readPresented()?.elapsedSeconds).toBe(1);
        expect(disposeGate).not.toHaveBeenCalled();
      });
      expect(submit(1, { source: undefined, draw })).toBe(true);
      expect(draw).toHaveBeenCalledOnce();
      expect(owner.readPresented()).toBeUndefined();
      expect(disposeGate).toHaveBeenCalledOnce();
      expect(report).not.toHaveBeenCalled();
    } finally {
      now.mockRestore();
    }
  });

  it("safely leaves the old frame while the authored sort is stuck and resumes only at a matching draw", () => {
    const { scene, owner, ready, submit, drawWithoutGaussians, disposeGate } =
      fixture();
    submit(1);
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    try {
      ready.mockReturnValue(false);
      expect(submit(1, { source: undefined })).toBe(false);
      now.mockReturnValue(4001);
      expect(submit(1, { source: undefined })).toBe("reduced");
      expect(drawWithoutGaussians).toHaveBeenCalledOnce();
      expect(owner.readPresented()).toBeUndefined();
      expect(readViewportPickPresentation(scene)?.isCurrent()).toBe(false);
      expect(disposeGate).not.toHaveBeenCalled();
      ready.mockReturnValue(true);
      expect(submit(1, { source: undefined })).toBe(true);
      expect(readViewportPickPresentation(scene)).toBeUndefined();
      expect(disposeGate).toHaveBeenCalledOnce();
    } finally {
      now.mockRestore();
    }
  });

  it("keeps guarded source exit pending past the Spark deadline and requests the authored recovery frame", () => {
    const { owner, ready, submit, drawWithoutGaussians } = fixture();
    submit(1);
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    const draw = vi.fn();
    const requestFrame = vi.fn();
    const successor = {
      source: undefined,
      allowReduced: false,
      draw,
      requestFrame,
    };
    try {
      ready.mockReturnValue(false);
      expect(submit(1, successor)).toBe(false);
      now.mockReturnValue(4001);
      expect(submit(1, successor)).toBe(false);
      expect(drawWithoutGaussians).not.toHaveBeenCalled();
      expect(draw).not.toHaveBeenCalled();
      expect(requestFrame).toHaveBeenCalledTimes(2);
      expect(owner.needsAuthoredRestoration()).toBe(true);
      ready.mockReturnValue(true);
      expect(submit(1, successor)).toBe(true);
      expect(draw).toHaveBeenCalledOnce();
      expect(owner.needsAuthoredRestoration()).toBe(false);
    } finally {
      now.mockRestore();
    }
  });

  it("qualifies the guarded draw with the same Show sample that paints the nested asset", () => {
    const { owner, mesh, child, submit } = fixture();
    const authoredHidden = {
      ...source,
      objects: source.objects.map((object) =>
        object.id === "parent" ? { ...object, visible: false } : object,
      ),
    };
    mesh.visible = false;
    let loaded = false;
    const canDraw = vi.fn(
      (visibility?: ReadonlyMap<string, boolean>) =>
        visibility?.get("mesh") === true &&
        visibility.get("child") === false &&
        loaded,
    );
    const draw = vi.fn(() => {
      expect(mesh.visible).toBe(true);
      expect(child.visible).toBe(false);
    });
    const guarded = {
      source: authoredHidden,
      allowReduced: false,
      canDraw,
      draw,
    };
    expect(submit(2, guarded)).toBe(false);
    expect(draw).not.toHaveBeenCalled();
    expect(owner.readPresented()).toBeUndefined();
    loaded = true;
    canDraw.mockClear();
    expect(submit(2, guarded)).toBe(true);
    expect(draw).toHaveBeenCalledOnce();
    expect(canDraw).toHaveBeenCalledTimes(3);
    expect(
      canDraw.mock.calls.every(
        ([sample]) => sample === canDraw.mock.calls[0]?.[0],
      ),
    ).toBe(true);
    expect(owner.readPresented()?.elapsedSeconds).toBe(2);
    expect(mesh.visible).toBe(false);
  });

  it("does not offer live or replacement geometry over an old canvas, or revive a stale contact", () => {
    const { scene, mesh, camera, owner, ready, submit } = fixture();
    mesh.position.x = 0;
    const surface = new Mesh(
      new BoxGeometry(0.5, 0.5, 0.5),
      new MeshBasicMaterial(),
    );
    surface.userData.sceneSurfacePickable = true;
    mesh.add(surface);
    camera.position.z = 5;
    camera.updateMatrixWorld();
    scene.updateMatrixWorld(true);
    const raycaster = new Raycaster();
    const rect = { left: 0, top: 0, width: 100, height: 100 } as DOMRect;
    const direct = (clientX: number) =>
      raycastSceneAtPointer(raycaster, { scene, camera }, rect, {
        clientX,
        clientY: 50,
      });
    const placement = (x: number) => {
      raycaster.set(camera.position, new Vector3(x, 0, -5).normalize());
      return raycastPlacementSurfaces(scene, raycaster);
    };
    expect(submit(0)).toBe(true);
    const lease = owner.captureHit(surface);
    expect(direct(50)[0]?.object).toBe(surface);
    expect(placement(0)).not.toBeNull();
    mesh.position.x = 1;
    const replacedX = (new Vector3(1, 0, 0).project(camera).x + 1) * 50;
    ready.mockReturnValue(false);
    expect(submit(1)).toBe(false);
    expect(direct(replacedX)).toHaveLength(0);
    expect(placement(1)).toBeNull();
    expect(lease?.()).toBe(false);
    const replacement = surface.clone();
    mesh.remove(surface);
    mesh.add(replacement);
    mesh.position.x = 0;
    expect(direct(50)).toHaveLength(0);
    ready.mockReturnValue(true);
    expect(submit(0)).toBe(true);
    expect(direct(50)[0]?.object).toBe(replacement);
    expect(lease?.()).toBe(false);
  });
  it("keeps the previous immutable sample, hit lease and camera until a native draw completes", () => {
    const { scene, mesh, child, camera, owner, ready, submit } = fixture();
    expect(submit(0.999)).toBe(true);
    const prior = owner.readPresented();
    const priorPick = readViewportPickPresentation(scene);
    const lease = owner.captureHit(mesh);
    expect(prior?.groups.size).toBe(0);
    expect(lease?.()).toBe(true);
    camera.position.x = 5;
    ready.mockReturnValueOnce(false);
    const draw = vi.fn();
    expect(submit(1, { draw })).toBe(false);
    expect(draw).not.toHaveBeenCalled();
    expect(owner.readPresented()).toBe(prior);
    expect(readViewportPickPresentation(scene)).toBe(priorPick);
    expect(priorPick?.camera.position.x).toBe(0);
    expect(lease?.()).toBe(true);
    expect(
      submit(1, {
        draw: () => {
          expect(mesh.visible).toBe(false);
          expect(owner.readPresented()).toBe(prior);
        },
      }),
    ).toBe(true);
    expect(mesh.visible).toBe(true);
    expect(mesh.position.x).toBe(2);
    expect(isViewportPickVisible(scene, mesh)).toBe(false);
    expect(lease?.()).toBe(false);
    expect(submit(2)).toBe(true);
    expect(isViewportPickVisible(scene, mesh)).toBe(true);
    expect(isViewportPickVisible(scene, child)).toBe(false);
    expect(lease?.()).toBe(false);
    expect(submit(0.999)).toBe(true);
    expect(owner.readPresented()?.groups.size).toBe(0);
    expect(submit(0.999, { source: undefined })).toBe(true);
    expect(owner.readPresented()).toBeUndefined();
    expect(readViewportPickPresentation(scene)).toBeUndefined();
  });

  it("retires an exploded contact when its assembled basis changes at the same displayed matrix", () => {
    const { mesh, owner, ready, submit } = fixture();
    viewportTimelineContactBases.set(
      mesh,
      new Matrix4().makeTranslation(1, 0, 0),
    );
    expect(submit(0)).toBe(true);
    const lease = owner.captureHit(mesh);
    expect(lease?.()).toBe(true);
    // A changed assembled location can be cancelled by a different manual
    // explode offset. The visible point is the same, but its saved pin isn't.
    viewportTimelineContactBases.set(
      mesh,
      new Matrix4().makeTranslation(1.5, 0, 0),
    );
    ready.mockReturnValueOnce(false);
    expect(submit(1)).toBe(false);
    expect(mesh.position.x).toBe(2);
    expect(lease?.()).toBe(false);
    expect(submit(0)).toBe(true);
    expect(owner.captureHit(mesh)?.()).toBe(true);
    expect(lease?.()).toBe(false);
  });

  it("rejects offscreen, screenshot, failed and superseded submissions", () => {
    const { scene, mesh, owner, submit } = fixture();
    submit(0);
    const first = owner.readPresented();
    const lease = owner.captureHit(mesh);
    expect(submit(1, { canDraw: () => false })).toBe(false);
    expect(submit(1, { capture: true })).toBe(true);
    expect(() =>
      submit(1, {
        draw: () => {
          throw new Error("draw failed");
        },
      }),
    ).toThrow("draw failed");
    let owned = true;
    expect(
      submit(1, {
        canDraw: () => owned,
        draw: () => {
          owned = false;
        },
      }),
    ).toBe(false);
    expect(owner.readPresented()).toBe(first);
    expect(lease?.()).toBe(true);
    expect(mesh.visible).toBe(true);
    expect(isViewportPickVisible(scene, mesh)).toBe(true);
    expect(submit(1, { source: { ...source, tracks: [] } })).toBe(true);
    expect(owner.readPresented()).not.toBe(first);
    expect(owner.readPresented()?.revision).toBe(31);
    expect(owner.readPresented()?.groups.size).toBe(0);
    expect(lease?.()).toBe(false);
  });

  it("retires stalled preparation for one membership without a promise or background retry", () => {
    const { owner, ready, report, submit } = fixture();
    submit(0);
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    try {
      ready.mockReturnValue(false);
      expect(submit(1)).toBe(false);
      now.mockReturnValue(4001);
      const calls = ready.mock.calls.length;
      expect(submit(1.75)).toBe(false);
      expect(ready).toHaveBeenCalledTimes(calls + 1);
      expect(ready).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.anything(),
        false,
        false,
        false,
      );
      expect(report).toHaveBeenCalledWith(
        expect.stringContaining("last frame"),
      );
      expect(owner.readPresented()?.elapsedSeconds).toBe(0);
      ready.mockReturnValue(true);
      expect(submit(2)).toBe(true);
      expect(owner.readPresented()?.elapsedSeconds).toBe(2);
    } finally {
      now.mockRestore();
    }
  });
});

it("draws group fade against each authored material without touching shared users", () => {
  const { scene, mesh, owner, submit } = fixture();
  const opaque = new MeshBasicMaterial();
  const translucent = new MeshBasicMaterial({
    opacity: 0.4,
    transparent: true,
  });
  const geometry = new BoxGeometry();
  const first = new Mesh(geometry, opaque);
  const second = new Mesh(geometry, translucent);
  const unrelated = new Mesh(geometry, translucent);
  mesh.add(first, second);
  scene.add(unrelated);
  const animated: ViewportTimelineSource = {
    ...source,
    objects: source.objects.map((object) => ({
      ...object,
      mesh: object.id === "mesh",
    })),
    tracks: [],
    fadeTracks: [
      {
        kind: "fade_in",
        target: { kind: "group", id: "parent" },
        start_seconds: 2,
        duration_seconds: 4,
      },
    ],
  };

  for (const [time, factor] of [
    [2, 0],
    [4, 0.5],
    [6, 1],
    [4, 0.5],
    [1, 1],
  ]) {
    expect(
      submit(time, {
        source: animated,
        draw: () => {
          expect(mesh.visible).toBe(factor > 0);
          if (factor > 0) {
            expect(first.material.opacity).toBe(factor);
            expect(second.material.opacity).toBe(0.4 * factor);
          }
          expect(unrelated.material.opacity).toBe(0.4);
        },
      }),
    ).toBe(true);
    expect(first.material).toBe(opaque);
    expect(second.material).toBe(translucent);
    expect(mesh.visible).toBe(true);
    expect(owner.readPresented()?.elapsedSeconds).toBe(time);
  }

  owner.reset();
  opaque.dispose();
  translucent.dispose();
  geometry.dispose();
});

it("draws group drop at the playhead and retains only the admitted world transform", () => {
  const { scene, mesh, child, owner, submit } = fixture();
  viewportTimelineContactBases.set(
    mesh,
    new Matrix4().makeTranslation(2, 0, 0).scale(new Vector3(2, 1, 1)),
  );
  child.position.set(-1, 3, 0);
  mesh.scale.set(2, 1, 1);
  const animated: ViewportTimelineSource = {
    ...source,
    objects: [
      ...source.objects,
      { id: "text_label:label", parent_id: null, visible: true },
    ],
    tracks: [
      {
        property: "visible",
        enabled: true,
        target: { kind: "text_label", id: "label" },
        keys: [{ id: "hide", time_seconds: 3, value: false }],
      },
    ],
    dropTracks: [
      {
        kind: "drop_in",
        target: { kind: "group", id: "parent" },
        start_seconds: 2,
        duration_seconds: 4,
        distance_metres: 8,
        direction: [100, 0, 0],
      },
    ],
  };
  const before = mesh.position.clone();
  const world = (node: Group) =>
    new Vector3().setFromMatrixPosition(node.matrixWorld);
  for (const [time, dx] of [
    [2, 8],
    [4, 4],
    [6, 0],
    [4, 4],
    [1, 0],
  ]) {
    expect(
      submit(time, {
        source: animated,
        draw: () => {
          expect(world(mesh).x).toBe(2 + dx);
          expect(world(child)).toEqual(new Vector3(-1 + dx, 3, 0));
          expect(mesh.matrixWorld.elements[0]).toBe(2);
        },
      }),
    ).toBe(true);
    expect(mesh.position).toEqual(before);
    expect(world(mesh).x).toBe(2 + dx);
    expect(
      readTimelineBadgePresentation(scene, "text_label:label", true)[0],
    ).toBe(time < 3);
    expect(readViewportPickPresentation(scene)?.isCurrent()).toBe(true);
  }

  expect(submit(2, { source: animated })).toBe(true);
  const contact = owner.captureHit(mesh);
  expect(contact?.()).toBe(true);
  expect(contact?.toAssembled?.([10, 0, 0])).toEqual([2, 0, 0]);
  let checks = 0;
  expect(submit(4, { source: animated, canDraw: () => ++checks === 1 })).toBe(
    false,
  );
  expect(world(mesh).x).toBe(10);
  expect(submit(4, { source: undefined })).toBe(true);
  expect(contact?.()).toBe(false);
  expect(world(mesh).x).toBe(2);
  expect(mesh.matrixWorldAutoUpdate).toBe(true);
  expect(
    readTimelineBadgePresentation(scene, "text_label:label", true)[0],
  ).toBe(true);
});

it("keeps a paused contact writable through pointer changes but retires a replaced assembled basis", () => {
  const { mesh, owner, submit } = fixture();
  viewportTimelineContactBases.set(
    mesh,
    new Matrix4().makeTranslation(2, 0, 0),
  );
  mesh.userData.sceneSurfacePickable = true;
  expect(submit(2)).toBe(true);
  const hit = owner.captureHit(mesh)!;
  expect(hit()).toBe(true);
  mesh.userData.sceneSurfacePickable = false;
  expect(hit()).toBe(false);
  expect(hit.retainsContact()).toBe(true);
  expect(hit.toAssembled?.([2, 0, 0])).toEqual([2, 0, 0]);
  viewportTimelineContactBases.set(
    mesh,
    new Matrix4().makeTranslation(3, 0, 0),
  );
  expect(hit.retainsContact()).toBe(false);
});

it("renews an expired native preparation on a different Drop offset at equal visibility", () => {
  const { owner, ready, submit, mesh } = fixture();
  viewportTimelineContactBases.set(
    mesh,
    new Matrix4().makeTranslation(2, 0, 0),
  );
  const sourceWithEffects: ViewportTimelineSource = {
    ...source,
    objects: source.objects.map((object) => ({
      ...object,
      mesh: object.id === "mesh",
    })),
    tracks: [],
    fadeTracks: [
      {
        kind: "fade_in",
        target: { kind: "group", id: "parent" },
        start_seconds: 1,
        duration_seconds: 4,
      },
    ],
    dropTracks: [
      {
        kind: "drop_in",
        target: { kind: "group", id: "parent" },
        start_seconds: 1,
        duration_seconds: 4,
        direction: [0, 1, 0],
        distance_metres: 8,
      },
    ],
  };
  const now = vi.spyOn(performance, "now").mockReturnValue(0);
  try {
    const seek = (time: number) => submit(time, { source: sourceWithEffects });
    expect(seek(0)).toBe(true);
    ready.mockReturnValue(false);
    expect(seek(3)).toBe(false);
    now.mockReturnValue(4001);
    expect(seek(3)).toBe(false);
    expect(ready).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      false,
      false,
      true,
    );
    expect(seek(4)).toBe(false);
    expect(ready).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      false,
      true,
      true,
    );
    expect(owner.readPresented()?.elapsedSeconds).toBe(0);
    ready.mockReturnValue(true);
    expect(seek(4)).toBe(true);
    expect(seek(2)).toBe(true);
    const point = new Vector3().setFromMatrixPosition(mesh.matrixWorld);
    expect(owner.captureHit(mesh)?.toAssembled?.(point.toArray())).toEqual([
      2, 0, 0,
    ]);
  } finally {
    now.mockRestore();
  }
});

it("combines fade, group drop and nested subgroup spread at the same exact second", () => {
  const { mesh, child, scene, owner, submit } = fixture();
  mesh.position.set(-1, 0, 0);
  viewportTimelineContactBases.set(
    mesh,
    new Matrix4().makeTranslation(-1, 0, 0),
  );
  child.position.set(1, 0, 0);
  child.visible = true;
  const material = new MeshBasicMaterial({ opacity: 0.8 });
  const geometry = new BoxGeometry();
  const body = new Mesh(geometry, material);
  mesh.add(body);
  const target = { kind: "group", id: "parent" } as const;
  const animated: ViewportTimelineSource = {
    revision: 31,
    tracks: [],
    objects: [
      { id: "parent", parent_id: null, group: true, visible: true },
      { id: "sub", parent_id: "parent", group: true, visible: true },
      { id: "mesh", parent_id: "parent", mesh: true, visible: true },
      { id: "child", parent_id: "sub", mesh: true, visible: true },
    ],
    fadeTracks: [
      { kind: "fade_in", target, start_seconds: 0, duration_seconds: 2 },
    ],
    dropTracks: [
      {
        kind: "drop_in",
        target,
        start_seconds: 0,
        duration_seconds: 2,
        distance_metres: 4,
      },
    ],
    explodeTracks: [
      {
        kind: "explode",
        target,
        keys: [
          { id: "begin", time_seconds: 0, spread_metres: 0 },
          { id: "spread", time_seconds: 2, spread_metres: 4 },
          { id: "end", time_seconds: 4, spread_metres: 0 },
        ],
      },
    ],
    radialDirections: new Map([
      [
        "parent",
        new Map([
          ["mesh", [-1, 0, 0] as const],
          ["child", [1, 0, 0] as const],
        ]),
      ],
    ]),
  };
  const seek = (time: number, x: number, y: number, opacity: number) => {
    const draw = vi.fn(() => {
      expect(mesh.matrixWorld.elements.slice(12, 15)).toEqual([-x, y, 0]);
      expect(child.matrixWorld.elements.slice(12, 15)).toEqual([x, y, 0]);
      if (opacity) expect(body.material.opacity).toBe(opacity);
      else expect(mesh.visible).toBe(false);
    });
    expect(submit(time, { draw, source: animated })).toBe(true);
    expect(draw).toHaveBeenCalledOnce();
    expect(body.material).toBe(material);
    expect(readViewportPickPresentation(scene)?.isCurrent()).toBe(true);
    expect(owner.readPresented()?.elapsedSeconds).toBe(time);
  };
  seek(0, 1, 4, 0);
  seek(1, 3, 2, 0.4);
  const oldHit = owner.captureHit(mesh);
  expect(oldHit?.()).toBe(true);
  expect(oldHit?.toAssembled?.([-3, 2, 0])).toEqual([-1, 0, 0]);
  seek(2, 5, 0, 0.8);
  expect(oldHit?.()).toBe(false);
  seek(4, 1, 0, 0.8);
  seek(1, 3, 2, 0.4);
  expect(mesh.position.toArray()).toEqual([-1, 0, 0]);
  expect(child.position.toArray()).toEqual([1, 0, 0]);
  owner.reset();
  material.dispose();
  geometry.dispose();
});

it("uses the same annotation opacity for the badge and its native geometry", () => {
  const { scene, owner, submit } = fixture();
  const labelId = "distance_measurement:measure";
  const line = new Group();
  const badge = vi.fn();
  const opacityMaterial = new MeshBasicMaterial({ opacity: 0.8 });
  scene.add(line);
  viewportTimelineVisibilityDependents.set(line, {
    id: labelId,
    authoredVisible: true,
    opacityMaterial,
    badge,
  });
  const target = { kind: "distance_measurement", id: "measure" } as const;
  const annotated: ViewportTimelineSource = {
    ...source,
    objects: [{ id: labelId, parent_id: null, visible: true }],
    tracks: [],
    durationSeconds: 6,
    annotationFades: [
      { kind: "fade_in", target, start_seconds: 0, duration_seconds: 2 },
      { kind: "fade_out", target, start_seconds: 4, duration_seconds: 2 },
    ],
  };
  for (const [seconds, opacity] of [
    [0, 0],
    [1, 0.5],
    [2, 1],
    [5, 0.5],
    [6, 0],
    [1, 0.5],
  ]) {
    const draw = vi.fn(() => {
      expect(line.visible).toBe(opacity !== 0);
      expect(opacityMaterial.opacity).toBeCloseTo(0.8 * opacity);
    });
    expect(submit(seconds, { source: annotated, draw })).toBe(true);
    expect(draw).toHaveBeenCalledOnce();
    expect(badge).toHaveBeenLastCalledWith(opacity !== 0, opacity);
    expect(opacityMaterial.opacity).toBe(0.8);
  }
  owner.reset();
  expect(badge).toHaveBeenLastCalledWith(true, 1);
  opacityMaterial.dispose();
});
