// @vitest-environment happy-dom
import { forgetProjectRevision } from "@camera-path/api/client/orval-fetch";
import { RENDER_PIPELINE_DECORATION_LAYER } from "@camera-path/render-pipeline";
import { featureSlots } from "@host/composition/feature-slots";
import { Slot, SlotProvider, type FeatureSlots } from "@camera-path/slots";
import { ResourceScopeProvider } from "@camera-path/store";
import type { DistanceMeasurement } from "@camera-path/types/api";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { StrictMode, type PropsWithChildren } from "react";
import { Raycaster, Scene, Vector3 } from "three";
import { Line2 } from "three/addons/lines/Line2.js";
import { afterEach, expect, it, vi } from "vitest";

const viewport = vi.hoisted(() => ({
  scene: null as Scene | null,
  gl: {},
  invalidate: vi.fn(),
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

const projectId = "measurement-project";
const otherId = "other-project";
const path = (id: string) => `/api/v1/projects/${id}/distance-measurements`;
// Deliberately different from the geometry's length and midpoint: this tests
// the server data binding independently of the server's geometry tests.
const saved: DistanceMeasurement = {
  id: "measurement-1",
  project_id: projectId,
  start: [0, 0, 0],
  end: [3, 0, 4],
  distance_m: 12.3456789012345,
  midpoint: [2, 3, 7],
  tint: "#ce3377",
};

function mount(client: QueryClient, id = projectId) {
  const features: readonly FeatureSlots[] = featureSlots;
  const distanceScene = features
    .flatMap((feature) => feature.project?.scene ?? [])
    .filter(({ name }) => name === "DistanceMeasurementsScene");
  return (
    <StrictMode>
      <QueryClientProvider client={client}>
        <ResourceScopeProvider projectId={id}>
          <SlotProvider features={[{ project: { scene: distanceScene } }]}>
            <Slot name="project.scene" />
            <Slot name="project.toolbar" />
            <Slot name="project.sceneOverlay" />
          </SlotProvider>
        </ResourceScopeProvider>
      </QueryClientProvider>
    </StrictMode>
  );
}

function segment() {
  expect(viewport.scene?.children).toHaveLength(1);
  const [line] = viewport.scene!.children;
  expect(line).toBeInstanceOf(Line2);
  return line as Line2;
}

function endpoints(line: Line2) {
  return ["instanceStart", "instanceEnd"].map((name) => {
    const attribute = line.geometry.getAttribute(name);
    expect(attribute.count).toBe(1);
    return new Vector3().fromBufferAttribute(attribute, 0).toArray();
  });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  forgetProjectRevision(projectId);
  forgetProjectRevision(otherId);
});

it("renders the server value, server anchor and exact endpoints with no editing or raycast target", async () => {
  viewport.scene = new Scene();
  const fetch = vi
    .fn()
    .mockImplementation(() => Promise.resolve(Response.json([saved])));
  vi.stubGlobal("fetch", fetch);
  const client = new QueryClient();
  const { container } = render(mount(client));
  const label = await screen.findByText("12.3456789012345 m");
  expect(
    label.closest("[data-world-position]")?.getAttribute("data-world-position"),
  ).toBe("2,3,7");
  expect(label.style.borderColor).toBe("#ce3377");
  expect(
    container.querySelector(
      'button,input,select,textarea,[tabindex],[role="button"],a[href]',
    ),
  ).toBeNull();
  const line = segment();
  expect(endpoints(line)).toEqual([saved.start, saved.end]);
  expect(line.material.color.getHexString()).toBe("ce3377");
  expect(line.material.linewidth).toBe(3);
  expect(line.material.worldUnits).toBe(false);
  expect(line.material.depthTest).toBe(true);
  expect(line.material.depthWrite).toBe(false);
  const point = new Vector3(1.5, 0, 2);
  const ray = new Raycaster(
    point.clone().add(new Vector3(0, 2, 0)),
    new Vector3(0, -1, 0),
  );
  ray.layers.set(RENDER_PIPELINE_DECORATION_LAYER);
  expect(ray.layers.test(line.layers)).toBe(true);
  expect(ray.intersectObject(line)).toEqual([]);
  expect(
    fetch.mock.calls
      // StrictMode cancels the first subscription and mounts it again.
      .filter(([, options]) => !options.signal.aborted)
      .map(([url, options]) => [url, options.method]),
  ).toEqual([[path(projectId), "GET"]]);
  client.clear();
});

it("updates geometry and tint and removes the annotation on refresh or project switch", async () => {
  viewport.scene = new Scene();
  let snapshot = [saved];
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) =>
      Promise.resolve(Response.json(url === path(projectId) ? snapshot : [])),
    ),
  );
  const client = new QueryClient();
  const view = render(mount(client));
  await screen.findByText("12.3456789012345 m");
  const original = segment();
  const geometryDisposed = vi.fn();
  const materialDisposed = vi.fn();
  original.geometry.addEventListener("dispose", geometryDisposed);
  original.material.addEventListener("dispose", materialDisposed);

  const moved: DistanceMeasurement = {
    ...saved,
    end: [6, 0, 8],
    midpoint: [4, 5, 6],
    distance_m: 9.25,
  };
  snapshot = [moved];
  await act(() =>
    client.invalidateQueries({ queryKey: [path(projectId)], exact: true }),
  );
  const label = await screen.findByText("9.25 m");
  expect(
    label.closest("[data-world-position]")?.getAttribute("data-world-position"),
  ).toBe("4,5,6");
  expect(endpoints(segment())).toEqual([moved.start, moved.end]);
  expect(geometryDisposed).toHaveBeenCalledTimes(1);
  expect(materialDisposed).toHaveBeenCalledTimes(1);

  snapshot = [{ ...moved, tint: "#a0b1c2" }];
  await act(() =>
    client.invalidateQueries({ queryKey: [path(projectId)], exact: true }),
  );
  await waitFor(() => expect(label.style.borderColor).toBe("#a0b1c2"));
  expect(label.textContent).toBe("9.25 m");
  expect(segment().material.color.getHexString()).toBe("a0b1c2");

  view.rerender(mount(client, otherId));
  expect(screen.queryByText("9.25 m")).toBeNull();
  expect(viewport.scene.children).toEqual([]);
  await waitFor(() =>
    expect(client.getQueryData([path(otherId)])).toBeDefined(),
  );
  view.rerender(mount(client));
  await screen.findByText("9.25 m");

  snapshot = [];
  await act(() =>
    client.invalidateQueries({ queryKey: [path(projectId)], exact: true }),
  );
  await waitFor(() => expect(screen.queryByText("9.25 m")).toBeNull());
  expect(viewport.scene.children).toEqual([]);
  client.clear();
});
