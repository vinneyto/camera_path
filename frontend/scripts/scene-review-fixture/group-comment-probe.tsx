import { useLayoutEffect } from "react";
import { useThree } from "@react-three/fiber";
import { Object3D, Raycaster, Vector2, Vector3 } from "three";
import { useEditorActions } from "@camera-path/actions";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { useSceneModels } from "@camera-path/api/resources";
import { useSceneServices } from "@camera-path/scene-runtime/viewport/scene-services-provider";
import { useEditorStoreApi } from "@camera-path/store/store-provider";
import type { Vec3 } from "@camera-path/types/project";

export function GroupCommentProbe() {
  const { scene, camera, gl, setDpr } = useThree();
  const store = useEditorStoreApi();
  const { canEdit } = useAuth();
  const { renderedSurfaceBounds, surfaceBounds, reviewAfter, renderObjects } =
    useSceneServices();
  const { isCommentPreviewHitCurrent } = useEditorActions();
  const canonical = useSceneModels().data;
  useLayoutEffect(() => {
    // Keep the native SwiftShader pipeline affordable without reducing the
    // CSS viewport or changing pointer coordinates, composition, or the renderer.
    if (new URLSearchParams(location.search).get("renderer") === "webgpu")
      setDpr(0.65);
  }, [setDpr]);
  useLayoutEffect(() => {
    function sceneGeometry() {
      const placements = new Map<string, Object3D>();
      const meshes = new Map<Object3D, string>();
      scene.updateMatrixWorld(true);
      camera.updateWorldMatrix(true, false);
      scene.traverseVisible((object) => {
        const id = object.userData.sceneObjectID;
        if (typeof id === "string" && object.type === "Group")
          placements.set(id, object);
        if (object.type !== "Mesh") return;
        for (let parent = object.parent; parent; parent = parent.parent) {
          if (typeof parent.userData.sceneObjectID === "string") {
            meshes.set(object, parent.userData.sceneObjectID);
            break;
          }
        }
      });
      return { placements, meshes };
    }
    function cssPoint(point: Vector3) {
      const rect = gl.domElement.getBoundingClientRect();
      const ndc = point.clone().project(camera);
      return {
        x: rect.left + ((ndc.x + 1) * rect.width) / 2,
        y: rect.top + ((1 - ndc.y) * rect.height) / 2,
      };
    }
    Object.assign(window, {
      groupComments: {
        state() {
          const state = store.getState();
          const { placements } = sceneGeometry();
          return {
            path: state.sceneInteraction.groupPath,
            selected: state.sceneInteraction.selectedTarget,
            draft: state.desktopCommentDraft && {
              hit: state.desktopCommentDraft.hit,
              current: state.desktopCommentDraft.placementCurrent?.(),
              previewCurrent: state.desktopCommentDraft.hit.preview
                ? isCommentPreviewHitCurrent(
                    state.desktopCommentDraft.hit.preview,
                  )
                : undefined,
            },
            bounds: renderedSurfaceBounds ?? surfaceBounds,
            matrices: Object.fromEntries(
              [...placements].map(([id, object]) => [
                id,
                object.matrixWorld.toArray(),
              ]),
            ),
            revision: canonical?.headers.get("ETag"),
            preview: !!reviewAfter,
            canEdit,
          };
        },
        resource(id: string) {
          return {
            downloadUrl: renderObjects?.find((row) => row.id === id)
              ?.download_url,
            owner: sceneGeometry().placements.get(id)?.uuid,
          };
        },
        project(point: Vec3) {
          camera.updateWorldMatrix(true, false);
          return cssPoint(new Vector3(...point));
        },
        contact(id: string, local: Vec3) {
          const { placements, meshes } = sceneGeometry();
          const placement = placements.get(id);
          if (!placement) return null;
          const world = placement.localToWorld(new Vector3(...local));
          const screen = cssPoint(world);
          const x = Math.round(screen.x);
          const y = Math.round(screen.y);
          const rect = gl.domElement.getBoundingClientRect();
          const ray = new Raycaster();
          ray.layers.enableAll();
          ray.setFromCamera(
            new Vector2(
              (2 * (x - rect.left)) / rect.width - 1,
              1 - (2 * (y - rect.top)) / rect.height,
            ),
            camera,
          );
          const hits = ray.intersectObjects([...meshes.keys()], false);
          const hit = hits[0];
          return {
            x,
            y,
            onCanvas: document.elementFromPoint(x, y) === gl.domElement,
            ids: [...new Set(hits.map(({ object }) => meshes.get(object)))],
            displayPoint: hit?.point.toArray(),
            localHit:
              hit && placement.worldToLocal(hit.point.clone()).toArray(),
            canonicalRaycastTarget:
              hit?.object.userData.sceneSurfacePickable === true,
          };
        },
      },
    });
  }, [
    store,
    gl,
    camera,
    scene,
    canonical,
    renderedSurfaceBounds,
    surfaceBounds,
    reviewAfter,
    renderObjects,
    isCommentPreviewHitCurrent,
    canEdit,
  ]);
  return null;
}
