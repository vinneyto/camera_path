import "../../src/app/globals.css";
import { AuthProvider } from "@camera-path/api/identity/auth-provider";
import { useProjectUpdates } from "@camera-path/api/project/use-project-updates";
import { slots as cameraView } from "@camera-path/feature-camera-view";
import { slots as measurements } from "@camera-path/feature-measurements";
import { slots as grid } from "@camera-path/feature-scene-grid";
import { useViewportServices } from "@camera-path/scene-runtime/viewport/viewport-provider";
import { SlotProvider } from "@camera-path/slots";
import { createUserSettingsStore } from "@camera-path/store/user-settings-store";
import { UserSettingsStoreProvider } from "@camera-path/store/user-settings-store-provider";
import type { Vec3 } from "@camera-path/types/project";
import { ThemeProvider } from "@camera-path/ui-kit/theme/theme-provider";
import { ProjectProviders } from "@host/providers/project-providers";
import { SceneViewport } from "@host/ui/scene-editor/ui/scene-viewport";
import { useThree } from "@react-three/fiber";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useEffect } from "react";
import { createRoot } from "react-dom/client";
import { Vector3 } from "three";

const project = new URLSearchParams(location.search).get("project")!;
const client = new QueryClient({
  defaultOptions: { queries: { retry: false } },
});
const settings = createUserSettingsStore();

// A projection witness, not a replacement for the production orbit owner or badge.
function Probe() {
  const { camera, gl } = useThree();
  const { orbitCamera } = useViewportServices();
  useEffect(() => {
    Object.assign(window, {
      frameLabelFixture: () => {
        const port = orbitCamera.current;
        if (!port) return false;
        port.set(
          { ...port.get(), position: [0, 0, 9], target: [0, 0, 0] },
          () => orbitCamera.takeOwnership(),
        );
        return true;
      },
      readLabelCamera: () => orbitCamera.current?.get(),
      projectLabelPoint: (xyz: Vec3) => {
        const { left, top, width, height } =
          gl.domElement.getBoundingClientRect();
        const { x, y } = new Vector3(...xyz).project(camera);
        return [left + ((1 + x) * width) / 2, top + ((1 - y) * height) / 2];
      },
    });
  }, [camera, gl, orbitCamera]);
  return null;
}

function Workspace() {
  useProjectUpdates(project, true);
  return <SceneViewport bottomOverlayHeight={0} />;
}

createRoot(document.getElementById("fixture")!).render(
  <QueryClientProvider client={client}>
    <AuthProvider>
      <ThemeProvider>
        <UserSettingsStoreProvider store={settings}>
          <ProjectProviders projectId={project}>
            <SlotProvider
              features={[
                cameraView,
                grid,
                measurements,
                { project: { scene: [Probe] } },
              ]}
            >
              <Workspace />
            </SlotProvider>
          </ProjectProviders>
        </UserSettingsStoreProvider>
      </ThemeProvider>
    </AuthProvider>
  </QueryClientProvider>,
);
