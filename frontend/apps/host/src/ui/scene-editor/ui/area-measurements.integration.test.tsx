// @vitest-environment happy-dom
import { featureSlots } from "@host/composition/feature-slots";
import {
  RENDER_PIPELINE_AREA_MEASUREMENT_LAYER,
  RENDER_PIPELINE_DECORATION_LAYER,
  type RenderPipelineContextValue,
} from "@camera-path/render-pipeline";
import { Slot, SlotProvider, type FeatureSlots } from "@camera-path/slots";
import { ResourceScopeProvider } from "@camera-path/store";
import type { AreaMeasurement } from "@camera-path/types/api";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { StrictMode, type PropsWithChildren } from "react";
import {
  DoubleSide,
  LineSegments,
  Mesh,
  Raycaster,
  Scene,
  Vector3,
  type BufferGeometry,
  type LineBasicMaterial,
  type MeshBasicMaterial,
} from "three";
import { float } from "three/tsl";
import { afterEach, expect, it, vi } from "vitest";

const viewport = vi.hoisted(() => ({
  scene: null as Scene | null,
  invalidate: vi.fn(),
  pipeline: null as Pick<
    RenderPipelineContextValue,
    "enableAreaMeasurements" | "getOpaqueViewDepth"
  > | null,
}));
vi.mock("@camera-path/render-pipeline", async (original) => ({
  ...(await original<typeof import("@camera-path/render-pipeline")>()),
  useOptionalRenderPipeline: () => viewport.pipeline,
}));
vi.mock("@react-three/fiber", async (original) => ({
  ...(await original<typeof import("@react-three/fiber")>()),
  useThree: (select: (state: typeof viewport) => unknown) => select(viewport),
}));
vi.mock("@react-three/drei", async (original) => ({
  ...(await original<typeof import("@react-three/drei")>()),
  Html: ({ children, position }: PropsWithChildren<{ position: number[] }>) => (
    <div data-world-position={position.join(",")}>{children}</div>
  ),
}));

const projectId = "area-project";
const otherId = "other-project";
const listKey = (id: string) => [`/api/v1/projects/${id}/area-measurements`];
// Non-default triangulation and a deliberately unrelated scalar/anchor prove
// that the browser consumes rather than calculates these three fields.
const saved: AreaMeasurement = {
  id: "area-1",
  project_id: projectId,
  vertices: [
    [0, 0, 0],
    [3, 0, 0],
    [3, 0, 4],
    [0, 0, 4],
  ],
  triangles: [
    [1, 2, 3],
    [3, 0, 1],
  ],
  area_m2: 12.3456789012345,
  anchor: [1, 0, 3],
  tint: "#ce3377",
};

function mount(client: QueryClient, id = projectId) {
  const features: readonly FeatureSlots[] = featureSlots;
  const measurements = features.filter((feature) =>
    feature.project?.scene?.some(
      ({ name }) => name === "DistanceMeasurementsScene",
    ),
  );
  return (
    <StrictMode>
      <QueryClientProvider client={client}>
        <ResourceScopeProvider projectId={id}>
          <SlotProvider features={measurements}>
            <Slot name="project.scene" />
            <Slot name="project.toolbar" />
            <Slot name="project.sceneOverlay" />
          </SlotProvider>
        </ResourceScopeProvider>
      </QueryClientProvider>
    </StrictMode>
  );
}

afterEach(() => {
  cleanup();
  viewport.pipeline = null;
  vi.unstubAllGlobals();
});

it("draws only server triangles and the closed ring as tinted, non-pickable decoration", async () => {
  const scene = new Scene();
  viewport.scene = scene;
  const fetch = vi.fn(async (url: string) =>
    Response.json(url === listKey(projectId)[0] ? [saved] : []),
  );
  vi.stubGlobal("fetch", fetch);
  const client = new QueryClient();
  const { container } = render(mount(client));
  try {
    const label = await screen.findByText("12.3456789012345 m²");
    expect(
      label
        .closest("[data-world-position]")
        ?.getAttribute("data-world-position"),
    ).toBe("1,0,3");
    expect(label.style.borderColor).toBe("#ce3377");
    expect(label.classList.contains("pointer-events-none")).toBe(true);
    expect(
      container.querySelector(
        'button,input,select,textarea,[tabindex],[role="button"],a[href]',
      ),
    ).toBeNull();
    const fill = scene.children.find(
      (object) => object instanceof Mesh,
    ) as Mesh<BufferGeometry, MeshBasicMaterial>;
    const outline = scene.children.find(
      (object) => object instanceof LineSegments,
    ) as LineSegments<BufferGeometry, LineBasicMaterial>;
    expect(scene.children).toHaveLength(2);
    expect(Array.from(fill.geometry.getAttribute("position").array)).toEqual(
      saved.vertices.flat(),
    );
    expect(Array.from(fill.geometry.index!.array)).toEqual(
      saved.triangles.flat(),
    );
    expect(Array.from(outline.geometry.getAttribute("position").array)).toEqual(
      saved.vertices.flat(),
    );
    expect(Array.from(outline.geometry.index!.array)).toEqual([
      0, 1, 1, 2, 2, 3, 3, 0,
    ]);
    expect(fill.material.side).toBe(DoubleSide);
    expect(fill.material.opacity).toBeGreaterThan(0);
    expect(fill.material.opacity).toBeLessThan(outline.material.opacity);
    expect(outline.material.opacity).toBeLessThan(1);
    const ray = new Raycaster(new Vector3(1, 2, 3), new Vector3(0, -1, 0));
    for (const object of [fill, outline]) {
      expect(object.material.color.getHexString()).toBe("ce3377");
      expect(object.material.transparent).toBe(true);
      expect(object.material.depthWrite).toBe(false);
      expect(ray.layers.test(object.layers)).toBe(false);
      ray.layers.enable(RENDER_PIPELINE_DECORATION_LAYER);
      expect(ray.intersectObject(object)).toEqual([]);
      ray.layers.disable(RENDER_PIPELINE_DECORATION_LAYER);
    }
    expect(fetch).toHaveBeenCalledWith(
      listKey(projectId)[0],
      expect.objectContaining({ method: "GET" }),
    );
  } finally {
    client.clear();
  }
});

it("keeps a translated unit square intact in world space", async () => {
  const scene = new Scene();
  viewport.scene = scene;
  const x = 2 ** 24;
  const translated: AreaMeasurement = {
    ...saved,
    vertices: [
      [x, x, 0],
      [x + 1, x, 0],
      [x + 1, x + 1, 0],
      [x, x + 1, 0],
    ],
    area_m2: 1,
    anchor: [x + 0.5, x + 0.5, 0],
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) =>
      Response.json(url === listKey(projectId)[0] ? [translated] : []),
    ),
  );
  const client = new QueryClient();
  render(mount(client));
  try {
    await screen.findByText("1 m²");
    expect(scene.children).toHaveLength(2);
    for (const object of scene.children) {
      if (!(object instanceof Mesh || object instanceof LineSegments)) {
        throw new Error("Expected area fill and outline");
      }
      const positions = object.geometry.getAttribute("position");
      const worldVertices = Array.from({ length: positions.count }, (_, i) =>
        object
          .localToWorld(new Vector3().fromBufferAttribute(positions, i))
          .toArray(),
      );
      expect(worldVertices).toEqual(translated.vertices);
    }
  } finally {
    client.clear();
  }
});

it("keeps the WebGPU area pass active only while its non-pickable areas are mounted", async () => {
  const scene = new Scene();
  viewport.scene = scene;
  let active = 0;
  viewport.pipeline = {
    enableAreaMeasurements: () => {
      active++;
      return () => {
        active--;
      };
    },
    getOpaqueViewDepth: () => float(100),
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) =>
      Response.json(
        url === listKey(projectId)[0]
          ? [saved, { ...saved, id: "area-2" }]
          : [],
      ),
    ),
  );
  const client = new QueryClient();
  try {
    const view = render(mount(client));
    await screen.findAllByText("12.3456789012345 m²");
    expect(active).toBe(2);
    expect(scene.children).toHaveLength(4);
    const layer = 1 << RENDER_PIPELINE_AREA_MEASUREMENT_LAYER;
    expect(scene.children.every((object) => object.layers.mask === layer)).toBe(
      true,
    );
    view.unmount();
    expect(active).toBe(0);
    expect(scene.children).toEqual([]);
  } finally {
    client.clear();
  }
});

it("refreshes the saved area within its project and disposes removed decoration", async () => {
  const scene = new Scene();
  viewport.scene = scene;
  let list = [saved];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) =>
      Response.json(url === listKey(projectId)[0] ? list : []),
    ),
  );
  const client = new QueryClient();
  const view = render(mount(client));
  try {
    await screen.findByText("12.3456789012345 m²");
    const fill = scene.children.find(
      (object) => object instanceof Mesh,
    ) as Mesh;
    const disposed = vi.fn();
    fill.geometry.addEventListener("dispose", disposed);
    list = [
      {
        ...saved,
        area_m2: 19.999999999999996,
        vertices: [
          [0, 0, 0],
          [5, 0, 0],
          [5, 0, 4],
          [0, 0, 4],
        ],
        anchor: [2, 0, 3],
      },
    ];
    await act(() =>
      client.invalidateQueries({ queryKey: listKey(projectId), exact: true }),
    );
    const label = await screen.findByText("20 m²");
    expect(disposed).toHaveBeenCalledOnce();
    list = [{ ...list[0], tint: null }];
    await act(() =>
      client.invalidateQueries({ queryKey: listKey(projectId), exact: true }),
    );
    await waitFor(() => expect(label.style.borderColor).toBe("#38bdf8"));
    expect(label.textContent).toBe("20 m²");
    view.rerender(mount(client, otherId));
    expect(screen.queryByText("20 m²")).toBeNull();
    expect(scene.children).toEqual([]);
    view.rerender(mount(client));
    await screen.findByText("20 m²");
    list = [];
    await act(() =>
      client.invalidateQueries({ queryKey: listKey(projectId), exact: true }),
    );
    await waitFor(() => expect(scene.children).toEqual([]));
    expect(screen.queryByText("20 m²")).toBeNull();
  } finally {
    client.clear();
  }
});
