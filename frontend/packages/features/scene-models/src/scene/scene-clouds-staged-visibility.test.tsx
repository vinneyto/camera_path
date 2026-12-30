// @vitest-environment happy-dom
import { act, cleanup, render, screen } from "@testing-library/react";
import { ViewportTimelineFrame } from "@camera-path/scene-runtime/viewport/viewport-timeline-frame";
import { viewportTimelinePlacements } from "@camera-path/scene-runtime/viewport/viewport-timeline-placements";
import { createEditorStore } from "@camera-path/store/editor-store";
import type { SceneObject } from "@camera-path/types/api";
import { useEffect } from "react";
import { Group, PerspectiveCamera, Scene } from "three";
import { afterEach, expect, it, vi } from "vitest";
import type { CloudSceneObjectProps } from "./cloud-scene-object";
import { SceneClouds } from "./scene-clouds";

const loads = vi.hoisted(() => vi.fn());
const receipts = new Map<string, CloudSceneObjectProps>();
vi.mock("./cloud-scene-object", () => ({ CloudSceneObject: LoaderProbe }));
vi.mock("./cloud-loading-ring", () => ({ CloudLoadingRing: () => null }));
vi.mock("@camera-path/scene-runtime/surface/ui/scene-surface-provider", () => ({
  useSceneModelSources: () => undefined,
}));

function LoaderProbe({
  cloud,
  effectiveVisible,
  hoverable,
  raycastable,
  ...callbacks
}: CloudSceneObjectProps) {
  const { id, download_url } = cloud;
  useEffect(() => {
    receipts.set(id, {
      cloud,
      effectiveVisible,
      hoverable,
      raycastable,
      ...callbacks,
    });
    return () => {
      receipts.delete(id);
    };
  });
  useEffect(() => {
    loads(id, download_url);
  }, [download_url, id]);
  return (
    <div data-testid={id}>
      {String(effectiveVisible)}:{String(hoverable)}:{String(raycastable)}
    </div>
  );
}

afterEach(() => {
  cleanup();
  receipts.clear();
  loads.mockClear();
});

const base = {
  project_id: "project",
  name: "Fixture",
  parent_id: null,
  sort_order: 0,
  library_asset_id: "asset",
  library_asset_file_id: "file",
  position: [0, 0, 0],
  quaternion: [0, 0, 0, 1],
  scale: [1, 1, 1],
  visible: true,
  format: "ply",
  download_url: "/held.ply",
} satisfies Omit<SceneObject, "id">;

const surface: Parameters<NonNullable<CloudSceneObjectProps["onReady"]>>[0] = {
  bounds: { center: [0, 0, 0], min: [-1, -1, -1], max: [1, 1, 1], radius: 1 },
};

it("does not grant After comment provenance to a timeline-displaced preview part", () => {
  const group: SceneObject = { ...base, id: "parent", group: true };
  const part: SceneObject = { ...base, id: "preview", parent_id: group.id };
  const scene = new Scene();
  const nativePart = new Group();
  scene.add(nativePart);
  viewportTimelinePlacements.set(nativePart, part.id);
  const owner = new ViewportTimelineFrame(scene, {
    container: null,
    dispose: vi.fn(),
    invalidate: vi.fn(),
    createCloud: vi.fn(),
    createHighlightVolume: vi.fn(),
  });
  const camera = new PerspectiveCamera();
  const previewSurface = { proposalId: "draft", revision: 1 };
  const presentation = {};
  const previewHit = {
    presentation,
    placementId: part.id,
    surface: previewSurface,
  };
  const onSurfacePointerDown = vi.fn();
  render(
    <SceneClouds
      clouds={[group, part]}
      preview={null}
      placed={null}
      interactive
      surfaceEvents={{ onSurfacePointerDown }}
      resourceKeyForCloud={() => undefined}
      onReady={vi.fn()}
      onLoading={vi.fn()}
      onError={vi.fn()}
      timelineVisibility={owner}
      canonicalGeometry={() => false}
      occludeCommentPlacement
      previewCommentSurfaces={new Map([[part.id, previewSurface]])}
      previewCommentHit={() => previewHit}
    />,
  );
  const source = {
    objects: [group, part],
    revision: 3,
    tracks: [],
    explodeTracks: [
      {
        kind: "explode" as const,
        target: { kind: "group" as const, id: group.id },
        keys: [
          { id: "assembled", time_seconds: 0, spread_metres: 0 },
          { id: "spread", time_seconds: 1, spread_metres: 2 },
        ],
      },
    ],
    radialDirections: new Map([
      [group.id, new Map([[part.id, [1, 0, 0] as const]])],
    ]),
  };
  const click = (seconds: number, x: number) => {
    expect(
      owner.submit({
        source,
        elapsedSeconds: seconds,
        camera,
        draw: () => expect(nativePart.matrixWorld.elements[12]).toBe(x),
        canDraw: () => true,
        capture: false,
      }),
    ).toBe(true);
    const handler = receipts.get(part.id)!.onSurfacePointerDown!;
    const event = {
      object: nativePart,
      nativeEvent: { isPrimary: true, button: 0, type: "pointerdown" },
      stopPropagation: vi.fn(),
    };
    handler(
      { position: [x, 0, 0], normal: [0, 1, 0] },
      event as unknown as Parameters<typeof handler>[1],
    );
    return event.stopPropagation;
  };
  try {
    expect(click(0, 0)).not.toHaveBeenCalled();
    expect(onSurfacePointerDown.mock.calls[0][0]).toMatchObject({
      commentPreview: previewHit,
      position: [0, 0, 0],
    });
    onSurfacePointerDown.mockClear();
    expect(click(1, 2)).toHaveBeenCalledOnce();
    expect(onSurfacePointerDown).not.toHaveBeenCalled();
    expect(click(0, 0)).not.toHaveBeenCalled();
    expect(onSurfacePointerDown).toHaveBeenCalledOnce();
  } finally {
    owner.reset();
  }
});

it("keeps a hidden late failure out of the shared retry and reconsiders only the current required attempt", () => {
  const held: SceneObject = { ...base, id: "held" };
  const blue: SceneObject = {
    ...base,
    id: "blue",
    library_asset_file_id: "blue-file",
  };
  const red: SceneObject = {
    ...base,
    id: "red",
    visible: false,
    library_asset_file_id: "red-file",
    download_url: "/red-r0.ply",
  };
  const stamp = {};
  const r0 = {};
  const r1 = {};
  let liveRetry = r0;
  let paired = true;
  let show = false;
  let automaticAvailable = true;
  const automatic = vi.fn();
  const publishFailure = vi.fn<(id: string, error: Error) => void>((id) => {
    if (automaticAvailable) {
      automaticAvailable = false;
      automatic(id);
    }
  });
  const props = {
    preview: null,
    placed: null,
    interactive: true,
    surfaceEvents: {},
    resourceKeyForCloud: () => undefined,
    onReady: vi.fn(),
    onLoading: vi.fn(),
    onError: vi.fn(),
  };
  const view = (retry: object, candidate = [blue, red]) => (
    <SceneClouds
      {...props}
      clouds={[held]}
      preparing={{
        ...props,
        clouds: candidate,
        boundsSource: stamp,
        retry,
        effectiveVisibility: paired
          ? new Map([
              [blue.id, true],
              [red.id, show],
            ])
          : undefined,
        ...{
          canReport: () => retry === liveRetry,
          canRecover: (id: string) =>
            paired && (id === blue.id || (id === red.id && show)),
        },
        onError: publishFailure,
      }}
    />
  );
  const { rerender } = render(view(r0));
  expect(receipts.has(red.id)).toBe(false);
  expect(receipts.has(blue.id)).toBe(true);
  show = true;
  rerender(view(r0));
  const heldRed = receipts.get(red.id)!;
  show = false; // Live seek wins even before React commits it.
  act(() => heldRed.onError?.(new Error("R0 became hidden")));
  expect(publishFailure).not.toHaveBeenCalled();
  rerender(view(r0));
  act(() => receipts.get(red.id)?.onReady?.(surface));
  expect(publishFailure).not.toHaveBeenCalled();
  const renewed = { ...red, download_url: "/red-renewed.ply" };
  rerender(view(r0, [blue, renewed]));
  act(() =>
    receipts
      .get(red.id)
      ?.onError?.(new Error("renewed lease failed while hidden")),
  );
  expect(publishFailure).not.toHaveBeenCalled();

  paired = false;
  const blueError = new Error("required B failed while evidence was unpaired");
  act(() => receipts.get(blue.id)?.onError?.(blueError));
  expect(publishFailure).not.toHaveBeenCalled();
  rerender(view(r0, [blue, renewed]));
  paired = true;
  rerender(view(r0, [blue, renewed]));
  expect(automatic).toHaveBeenCalledExactlyOnceWith(blue.id);
  expect(publishFailure).toHaveBeenCalledExactlyOnceWith(blue.id, blueError);

  liveRetry = r1;
  rerender(view(r1, [blue, renewed]));
  act(() => heldRed.onError?.(new Error("retired R0")));
  const redError = new Error("R1 failed while hidden");
  const redR1 = receipts.get(red.id)!;
  act(() => redR1.onError?.(redError));
  expect(publishFailure).toHaveBeenCalledTimes(1);
  show = true;
  rerender(view(r1, [blue, renewed]));
  expect(publishFailure.mock.calls).toEqual([
    [blue.id, blueError],
    [red.id, redError],
  ]);
  act(() => redR1.onError?.(redError));
  rerender(view(r1, [blue, renewed]));
  expect(publishFailure).toHaveBeenCalledTimes(2);

  const replaced = {
    ...red,
    library_asset_file_id: "replacement",
    download_url: "/replacement.ply",
  };
  rerender(view(r1, [blue, replaced]));
  act(() => redR1.onError?.(new Error("replaced file")));
  const beforeRemoval = receipts.get(red.id)!;
  rerender(view(r1, [blue]));
  act(() => beforeRemoval.onError?.(new Error("removed file")));
  expect(publishFailure).toHaveBeenCalledTimes(2);
});

it("routes provisional displayed receipts only through the exact retry generation and restores ordinary reporting after handoff", () => {
  const red: SceneObject = { ...base, id: "red" };
  const hidden: SceneObject = { ...base, id: "hidden", visible: false };
  const successor = { objects: [red, hidden] };
  const r0 = {};
  const r1 = {};
  const store = createEditorStore();
  const handoff = {
    held: { objects: [] },
    heldTrajectory: null,
    successor,
    base: { objects: [], etag: '"7"' },
  };
  store.setState({ sceneApplyHandoff: { ...handoff, assetRetry: r0 } });
  const displayed = { onReady: vi.fn(), onLoading: vi.fn(), onError: vi.fn() };
  const staged = { onReady: vi.fn(), onLoading: vi.fn(), onError: vi.fn() };
  const props = {
    ...displayed,
    clouds: successor.objects,
    preview: null,
    placed: null,
    interactive: true,
    surfaceEvents: {},
    resourceKeyForCloud: () => undefined,
  };
  const view = (retry: object) => (
    <SceneClouds
      {...props}
      boundsSource={successor}
      preparing={{
        ...props,
        ...staged,
        boundsSource: successor,
        retry,
        canReport: () => {
          const live = store.getState().sceneApplyHandoff;
          return live?.successor === successor && live.assetRetry === retry;
        },
        canRecover: () => true,
      }}
    />
  );
  const { rerender } = render(view(r0));
  const old = receipts.get(red.id)!;
  const error = new Error("failed");
  store.setState({ sceneApplyHandoff: { ...handoff, assetRetry: r1 } });
  act(() => {
    old.onReady?.(surface);
    old.onLoading?.();
    old.onError?.(error);
  });
  for (const listener of [
    ...Object.values(displayed),
    ...Object.values(staged),
  ])
    expect(listener).not.toHaveBeenCalled();

  rerender(view(r1));
  const live = receipts.get(red.id)!;
  const excluded = receipts.get(hidden.id)!;
  act(() => {
    excluded.onReady?.(surface);
    excluded.onLoading?.();
    excluded.onError?.(error);
  });
  for (const listener of Object.values(staged))
    expect(listener).not.toHaveBeenCalled();
  act(() => live.onReady?.(surface));
  expect(staged.onReady).toHaveBeenCalledExactlyOnceWith(red.id, surface);
  act(() => live.onLoading?.());
  expect(staged.onLoading).toHaveBeenCalledExactlyOnceWith(red.id);
  act(() => live.onError?.(error));
  expect(staged.onError).toHaveBeenCalledExactlyOnceWith(red.id, error);
  expect(staged.onLoading).toHaveBeenCalledTimes(2); // One load and one failure invalidation.
  for (const listener of Object.values(displayed))
    expect(listener).not.toHaveBeenCalled();

  store.setState({ sceneApplyHandoff: null });
  rerender(<SceneClouds {...props} boundsSource={successor} />);
  const published = receipts.get(red.id)!;
  act(() => {
    published.onReady?.(surface);
    published.onLoading?.();
    published.onError?.(error);
  });
  expect(displayed.onReady).toHaveBeenCalledExactlyOnceWith(red.id, surface);
  expect(displayed.onLoading).toHaveBeenCalledExactlyOnceWith(red.id);
  expect(displayed.onError).toHaveBeenCalledExactlyOnceWith(red.id, error);
  expect(staged.onReady).toHaveBeenCalledTimes(1);
});

it("enrolls a keyed Show only on the staged graph and reuses the same loader at takeover", () => {
  const held: SceneObject = { ...base, id: "held" };
  const group: SceneObject = {
    ...base,
    id: "parent",
    group: true,
    visible: false,
  };
  const red: SceneObject = {
    ...base,
    id: "red",
    parent_id: group.id,
    download_url: "/red.ply",
  };
  const sibling: SceneObject = {
    ...base,
    id: "sibling",
    parent_id: group.id,
    visible: false,
    download_url: "/sibling.ply",
  };
  const scope = {};
  const props = {
    preview: null,
    placed: null,
    resourceKeyForCloud: () => undefined,
    interactive: true,
    surfaceEvents: {},
    onReady: vi.fn(),
    onLoading: vi.fn(),
    onError: vi.fn(),
  };
  const sample = (show: boolean) =>
    new Map([
      [held.id, true],
      [group.id, show],
      [red.id, show],
      [sibling.id, false],
    ]);
  const staged = (
    show: boolean,
    clouds = [held, group, red, sibling],
    stamp = scope,
  ) => ({
    ...props,
    clouds,
    boundsSource: stamp,
    effectiveVisibility: sample(show),
  });
  const { rerender } = render(
    <SceneClouds {...props} clouds={[held]} preparing={staged(false)} />,
  );
  expect(loads.mock.calls).toEqual([["held", "/held.ply"]]);
  expect(screen.getByTestId("held").textContent).toBe("true:true:true");

  rerender(<SceneClouds {...props} clouds={[held]} preparing={staged(true)} />);
  expect(loads.mock.calls).toEqual([
    ["held", "/held.ply"],
    ["red", "/red.ply"],
  ]);
  expect(screen.getByTestId("red").textContent).toBe("false:false:false");
  expect(screen.getByTestId("held").textContent).toBe("true:true:true");
  expect(screen.queryByTestId("sibling")).toBeNull();
  // Losing the paired compiled read is not a new staged asset generation.
  // Do not unmount the loaded owner and leave a stale receipt behind.
  rerender(
    <SceneClouds
      {...props}
      clouds={[held]}
      preparing={{ ...staged(true), effectiveVisibility: undefined }}
    />,
  );
  expect(screen.getByTestId("red").textContent).toBe("false:false:false");

  rerender(
    <SceneClouds {...props} clouds={[held]} preparing={staged(false)} />,
  );
  rerender(<SceneClouds {...props} clouds={[held]} preparing={staged(true)} />);
  expect(loads.mock.calls).toHaveLength(2);

  const replaced = {
    ...red,
    library_asset_file_id: "new-file",
    download_url: "/new-red.ply",
  };
  rerender(
    <SceneClouds
      {...props}
      clouds={[held]}
      preparing={staged(true, [held, group, replaced, sibling], {})}
    />,
  );
  expect(loads.mock.calls.at(-1)).toEqual(["red", "/new-red.ply"]);
  expect(screen.getAllByTestId("red")).toHaveLength(1);
  rerender(<SceneClouds {...props} clouds={[held, group, replaced]} />);
  expect(loads.mock.calls).toHaveLength(3);
  expect(screen.getAllByTestId("red")).toHaveLength(1);
  rerender(
    <SceneClouds
      {...props}
      clouds={[held]}
      preparing={staged(true, [held, group, sibling], {})}
    />,
  );
  expect(screen.queryByTestId("red")).toBeNull();
  expect(screen.queryByTestId("sibling")).toBeNull();
});
