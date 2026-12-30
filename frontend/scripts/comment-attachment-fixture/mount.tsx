import "../../src/app/globals.css";
import { createRoot } from "react-dom/client";
import { Canvas } from "@react-three/fiber";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useEditorActions } from "@camera-path/actions";
import { AuthProvider } from "@camera-path/api/identity/auth-provider";
import { DesktopCommentOverlay } from "@camera-path/feature-anchors/desktop/desktop-comment-overlay";
import { MobilePointOverlay } from "@camera-path/feature-anchors/mobile/mobile-point-overlay";
import { createRenderPipelineEvents } from "@camera-path/render-pipeline";
import { SceneSelect } from "@camera-path/scene-runtime/interaction/scene-select";
import { useMobileScene } from "@camera-path/scene-runtime/viewport/use-mobile-scene";
import { ViewportProvider } from "@camera-path/scene-runtime/viewport/viewport-provider";
import { useSceneContextMenu } from "@camera-path/scene-runtime/viewport/use-scene-context-menu";
import {
  useDesktopCommentSelection,
  useMobilePointSelection,
} from "@camera-path/store";
import { ContextMenu, ContextMenuProvider } from "@camera-path/ui-kit";
import { ProjectProviders } from "@host/providers/project-providers";
import { ProjectCommentRoute } from "@host/ui/project-workspace/ui/project-comment-route";
import { SceneInputSurface } from "@host/ui/scene-editor/ui/scene-input-surface";

const projectId = "attachment-fixture";
const pin = "pin-a";
const client = new QueryClient({
  defaultOptions: { queries: { staleTime: Infinity, retry: false } },
});

// The empty scene uses the real native Canvas picker and the same selectObject
// action as SceneSelectEffect. No fixture event dismisses the thread.
function EmptySceneSelection() {
  const { selectObject } = useEditorActions();
  return <SceneSelect enabled onSelect={(id) => selectObject({ id })} />;
}

function FixtureViewport() {
  const mobile = useMobileScene();
  const { selectSceneTarget, selectMobilePoint } = useEditorActions();
  const desktopSelection = useDesktopCommentSelection();
  const mobileSelection = useMobilePointSelection();
  const selected = mobile ? mobileSelection : desktopSelection;
  const sceneMenu = useSceneContextMenu({
    items: [{ id: "fixture", label: "Fixture context action" }],
    onSelect: () => {},
  });
  return (
    <div className="group/viewport relative h-screen w-screen">
      <SceneInputSurface>
        <Canvas events={createRenderPipelineEvents} frameloop="demand" dpr={1}>
          <EmptySceneSelection />
        </Canvas>
      </SceneInputSurface>
      {/* A static marker location replaces only world projection. It uses the
          real marker's action and reports canonical selection from the store. */}
      <div className="absolute top-8 right-8 z-1000 flex gap-4">
        <button
          type="button"
          id={`desktop-comment-pin-${pin}`}
          aria-expanded={selected?.kind === "comment" && selected.id === pin}
          onClick={() =>
            mobile
              ? selectMobilePoint({ kind: "comment", id: pin })
              : selectSceneTarget({ target: { kind: "comment", id: pin } })
          }
        >
          Open fixture pin
        </button>
        <button
          type="button"
          onClick={() => sceneMenu.openAt({ x: 40, y: 80 })}
        >
          Open scene context menu
        </button>
        <ContextMenu
          label="Unrelated dropdown"
          modal
          trigger={<button type="button">Unrelated dropdown</button>}
          items={[{ id: "unrelated", label: "Unrelated action" }]}
          onSelect={() => {}}
        />
      </div>
      {mobile ? <MobilePointOverlay /> : <DesktopCommentOverlay />}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <QueryClientProvider client={client}>
    <AuthProvider>
      <ProjectProviders projectId={projectId}>
        <ProjectCommentRoute projectId={projectId} />
        <ContextMenuProvider>
          <ViewportProvider>
            <FixtureViewport />
          </ViewportProvider>
        </ContextMenuProvider>
      </ProjectProviders>
    </AuthProvider>
  </QueryClientProvider>,
);
