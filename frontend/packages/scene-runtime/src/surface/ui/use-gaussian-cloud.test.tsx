// @vitest-environment happy-dom

import { act, render, renderHook } from "@testing-library/react";
import { StrictMode, type PropsWithChildren } from "react";
import { Object3D } from "three";
import { describe, expect, it, vi } from "vitest";

import type {
  GaussianCloudInstance,
  GaussianCloudOptions,
  GaussianRenderingBackend,
} from "@camera-path/scene-runtime/surface/model/gaussian-rendering-backend";
import { SceneModelSourceCache } from "@camera-path/scene-runtime/surface/model/scene-model-source-cache";
import { SceneSurfaceProvider } from "@camera-path/scene-runtime/surface/ui/scene-surface-provider";
import { useGaussianCloud } from "@camera-path/scene-runtime/surface/ui/use-gaussian-cloud";

const source = { kind: "url", url: "/cloud.ply" } as const;

function createInstance(): GaussianCloudInstance {
  return {
    bounds: null,
    dispose: vi.fn(),
    getHit: vi.fn(),
    setInteractionState: vi.fn(),
    object: new Object3D(),
  };
}

function createWrapper(backend: GaussianRenderingBackend) {
  return function Wrapper({ children }: PropsWithChildren) {
    return (
      <StrictMode>
        <SceneSurfaceProvider backend={backend}>
          {children}
        </SceneSurfaceProvider>
      </StrictMode>
    );
  };
}

describe("useGaussianCloud", () => {
  it("loads both placements when a renewed URL joins a held expired GET", async () => {
    const expired = Promise.withResolvers<Response>();
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockReturnValueOnce(expired.promise)
      .mockImplementation(async () => new Response(Uint8Array.of(42)));
    vi.stubGlobal("fetch", fetch);
    const modelSources = new SceneModelSourceCache();
    const createCloud = vi.fn(async () => createInstance());
    const backend: GaussianRenderingBackend = {
      container: null,
      createCloud,
      createHighlightVolume: vi.fn(),
      dispose: vi.fn(),
      invalidate: vi.fn(),
    };
    function Wrapper({ children }: PropsWithChildren) {
      return (
        <SceneSurfaceProvider backend={backend} modelSources={modelSources}>
          {children}
        </SceneSurfaceProvider>
      );
    }
    const observations: Record<
      string,
      ReturnType<typeof useGaussianCloud>
    > = {};
    const sources = {
      first: { kind: "url", url: "/lease-a", format: "ply" },
      second: { kind: "url", url: "/lease-b", format: "ply" },
    } as const;
    function Placement({ id }: { id: keyof typeof sources }) {
      observations[id] = useGaussianCloud({
        source: sources[id],
        resourceKey: id,
        fileKey: "immutable-file",
      });
      return null;
    }
    const first = <Placement key="first" id="first" />;
    const { rerender, unmount } = render(<>{first}</>, { wrapper: Wrapper });
    try {
      rerender(
        <>
          {first}
          <Placement key="second" id="second" />
        </>,
      );
      expect(fetch.mock.calls.map(([url]) => url)).toEqual(["/lease-a"]);
      await act(async () =>
        expired.resolve(new Response(null, { status: 403 })),
      );
      expect(observations.first[2]).toBeNull();
      expect(observations.second[2]).toBeNull();
      expect(observations.first[0]?.object).toBeInstanceOf(Object3D);
      expect(observations.second[0]?.object).toBeInstanceOf(Object3D);
      expect(observations.first[0]?.object).not.toBe(
        observations.second[0]?.object,
      );
      expect(createCloud).toHaveBeenCalledTimes(2);
      expect(fetch.mock.calls.map(([url]) => url)).toEqual([
        "/lease-a",
        "/lease-b",
      ]);
    } finally {
      unmount();
      modelSources.dispose();
      vi.unstubAllGlobals();
    }
  });

  it("shares the Strict Mode load without recreating", async () => {
    const instance = createInstance();
    const backend: GaussianRenderingBackend = {
      container: null,
      createCloud: vi.fn().mockResolvedValue(instance),
      createHighlightVolume: vi.fn(),
      dispose: vi.fn(),
      invalidate: vi.fn(),
    };
    const { result } = renderHook(() => useGaussianCloud({ source }), {
      wrapper: createWrapper(backend),
    });

    expect(result.current).toEqual([null, true, null, null]);
    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current).toEqual([instance, false, null, null]);
    expect(backend.createCloud).toHaveBeenCalledOnce();
    expect(backend.createCloud).toHaveBeenCalledWith(source, {
      name: undefined,
      worldMatrix: undefined,
      signal: expect.any(AbortSignal),
      onProgress: expect.any(Function),
    });
  });

  it("reuses an in-flight load during the Strict Mode effect probe", async () => {
    const instance = createInstance();
    let resolveCloud: ((instance: GaussianCloudInstance) => void) | undefined;
    const backend: GaussianRenderingBackend = {
      container: null,
      createCloud: vi.fn(
        () =>
          new Promise<GaussianCloudInstance>((resolve) => {
            resolveCloud = resolve;
          }),
      ),
      createHighlightVolume: vi.fn(),
      dispose: vi.fn(),
      invalidate: vi.fn(),
    };
    const { result, unmount } = renderHook(() => useGaussianCloud({ source }), {
      wrapper: createWrapper(backend),
    });

    expect(backend.createCloud).toHaveBeenCalledOnce();

    await act(async () => {
      resolveCloud?.(instance);
      await Promise.resolve();
    });

    expect(result.current).toEqual([instance, false, null, null]);
    expect(instance.dispose).not.toHaveBeenCalled();

    unmount();
    await act(async () => {
      await Promise.resolve();
    });

    expect(instance.dispose).toHaveBeenCalledOnce();
  });

  it("returns a load error", async () => {
    const error = new Error("failed");
    const backend: GaussianRenderingBackend = {
      container: null,
      createCloud: vi.fn().mockRejectedValue(error),
      createHighlightVolume: vi.fn(),
      dispose: vi.fn(),
      invalidate: vi.fn(),
    };
    const { result } = renderHook(() => useGaussianCloud({ source }), {
      wrapper: createWrapper(backend),
    });

    expect(result.current).toEqual([null, true, null, null]);
    await act(async () => {
      await Promise.resolve();
    });

    expect(result.current).toEqual([null, false, error, null]);
  });

  it("uses the latest progress callback without reacquiring and unsubscribes on removal", async () => {
    let options: GaussianCloudOptions | undefined;
    const backend: GaussianRenderingBackend = {
      container: null,
      createCloud: vi.fn((_source, loadOptions) => {
        options = loadOptions;
        return new Promise<GaussianCloudInstance>(() => {});
      }),
      createHighlightVolume: vi.fn(),
      dispose: vi.fn(),
      invalidate: vi.fn(),
    };
    const first = vi.fn(),
      next = vi.fn();
    const { rerender, unmount } = renderHook(
      ({ onProgress }) => useGaussianCloud({ source, onProgress }),
      { initialProps: { onProgress: first }, wrapper: createWrapper(backend) },
    );
    const progress = {
      phase: "download" as const,
      fraction: 0.5,
      loadedBytes: 5,
      totalBytes: 10,
    };
    act(() => options?.onProgress?.(progress));
    expect(first).toHaveBeenCalledOnce();
    rerender({ onProgress: next });
    act(() => options?.onProgress?.({ ...progress, loadedBytes: 6 }));
    expect(next).toHaveBeenCalledOnce();
    expect(first).toHaveBeenCalledOnce();
    expect(backend.createCloud).toHaveBeenCalledOnce();
    unmount();
    await act(async () => {
      await Promise.resolve();
    });
    options?.onProgress?.({ ...progress, loadedBytes: 7 });
    expect(next).toHaveBeenCalledOnce();
    expect(options?.signal?.aborted).toBe(true);
  });
});
