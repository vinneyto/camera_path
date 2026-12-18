"use client";
import { listSceneObjects } from "@camera-path/api/client/generated/client";
import { ViewportProvider } from "@camera-path/scene-runtime/viewport/viewport-provider";
import type { SceneObject } from "@camera-path/types/api";
import { useTheme } from "@camera-path/ui-kit/theme/theme-provider";
import { Canvas } from "@react-three/fiber";
import { useEffect, useState } from "react";
import { configureWebGlViewport } from "../scene-editor/ui/configure-webgl-viewport";
import { ViewerContents } from "./viewer-contents";
import { ViewerErrorBoundary } from "./viewer-error-boundary";
import type { AgentViewerApi } from "./agent-viewer-api";
import { ViewerSession } from "./viewer-session";

export function AgentViewer({
  projectId,
  renderer,
}: {
  projectId: string;
  renderer: string | string[];
}) {
  const [session] = useState(() => new ViewerSession());
  const [objects, setObjects] = useState<SceneObject[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const dark = useTheme().theme === "dark";
  useEffect(() => {
    const abort = new AbortController();
    const api: AgentViewerApi = Object.freeze({
      getStatus: session.getStatus,
      setCamera: session.setCamera,
      setViewport: session.setViewport,
      ready: session.ready,
      waitForFrame: session.waitForFrame,
      capture: session.capture,
    });
    window.scene = api;
    const fail = (error: unknown) => {
      if (abort.signal.aborted) return;
      session.fail(error);
      setError(session.getStatus().error);
    };
    if (renderer !== "webgl") {
      fail(
        new Error("Unsupported renderer; this viewer supports WebGL/Spark."),
      );
    } else {
      void listSceneObjects(projectId, { signal: abort.signal })
        .then((response) => {
          if (abort.signal.aborted) return;
          const etag = response.headers.get("ETag");
          const match = etag?.match(/^"(\d+)"$/);
          if (
            response.status !== 200 ||
            !match ||
            !Number.isSafeInteger(Number(match[1]))
          )
            throw new Error("Scene response has no valid project revision.");
          session.setRevision(Number(match[1]));
          setObjects(response.data);
        })
        .catch(fail);
    }
    return () => {
      abort.abort();
      if (window.scene === api) delete window.scene;
    };
  }, [session, projectId, renderer]);

  return (
    <main className="relative h-dvh w-screen overflow-hidden" data-agent-viewer>
      {error && <p role="alert">{error}</p>}
      {objects && !error && (
        <ViewerErrorBoundary session={session}>
          <ViewportProvider>
            <Canvas
              frameloop="never"
              onCreated={configureWebGlViewport}
              gl={{ antialias: false, preserveDrawingBuffer: true }}
              dpr={1}
              shadows="percentage"
            >
              <ViewerContents objects={objects} dark={dark} session={session} />
            </Canvas>
          </ViewportProvider>
        </ViewerErrorBoundary>
      )}
    </main>
  );
}
