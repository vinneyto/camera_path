"use client";
import type { SceneObject } from "@camera-path/types/api";
import type {
  PublishedSceneApply,
  ScenePresentation,
  SceneReviewBase,
} from "@camera-path/store/editor-store";
import type { Anchor, Vec3 } from "@camera-path/types/project";
import { createContext, useContext, type ReactNode } from "react";
import type { GaussianRenderingBackend, SceneSurfaceReady } from "../surface";
import type { ReadPublicSceneAsset } from "../surface/model/scene-surface-types";
import type { ScenePanorama } from "./read-scene-panorama";
import type { ViewportTimelineFrame } from "./viewport-timeline-frame";
export type ObserveApplyRendererRetirement = (retire: () => void) => () => void;
export interface SceneServices {
  backend: GaussianRenderingBackend;
  renderObjects?: readonly SceneObject[];
  timelineLightIds?: ReadonlySet<string>;
  timelineVisibility?: Pick<
    ViewportTimelineFrame,
    "readPresented" | "captureHit"
  >;
  panorama?: ScenePanorama;
  reviewAfter?: ScenePresentation;
  capturePresentation?: ScenePresentation;
  publishedApply?: PublishedSceneApply & {
    canTransfer?: () => boolean;
    observeRetirement?: ObserveApplyRendererRetirement;
  };
  applyHandoff?: {
    heldBase?: SceneReviewBase;
    heldAnchorOverlay?: {
      items: readonly Anchor[];
      etag: string;
      draftAnchors?: ScenePresentation["draftAnchors"];
    };
    successorAnchors?: { items: readonly Anchor[]; etag: string };
    successor?: ScenePresentation;
    successorObjects?: readonly SceneObject[];
    /** Effective visibility for staging loaders only; never used to draw the held display. */
    successorVisibility?: ReadonlyMap<string, boolean>;
    canReportSuccessorModels?: () => boolean;
    canFinishPublishedModels?: () => boolean;
    observePublishedModelRetirement?: ObserveApplyRendererRetirement;
    canRecoverSuccessorModel?: (id: string) => boolean;
    successorPanorama?: ScenePanorama;
    assetRetry?: object;
  };
  renderedSurfaceBounds?: SceneServices["surfaceBounds"];
  publicAssetAuthorization?: (url: string) => AbortSignal | undefined;
  readPublicAsset?: ReadPublicSceneAsset;
  meshBoundsBeforeFrame?: boolean;
  reportPresentationBounds?: (
    presentation: ScenePresentation,
    id: string,
    bounds: SceneSurfaceReady["bounds"] | null,
    failure?: "error",
  ) => void;
  failReview?: (
    after: ScenePresentation,
    error: Error,
    object?: SceneObject,
  ) => void;
  reportPresentationPanorama?: (
    presentation: ScenePresentation,
    owner: string,
  ) => (() => void) | undefined;
  viewer?: {
    objects: SceneObject[];
    expectAssets: (ids: string[]) => void;
    assetReady: (id: string, bounds?: SceneSurfaceReady["bounds"]) => void;
    assetLoading: (id: string) => void;
    assetError: (id: string, error: Error) => void;
  };
  interactive: boolean;
  canEdit: boolean;
  dark: boolean;
  bottomInset: number;
  depthSupported: boolean;
  radius: number | null;
  surfaceBounds: Readonly<Record<string, SceneSurfaceReady["bounds"]>>;
  orbitTarget: Vec3;
  setOrbitTarget: (target: Vec3) => void;
  frame: (bounds: SceneSurfaceReady["bounds"]) => void;
  reportBounds: (
    id: string,
    bounds: SceneSurfaceReady["bounds"] | null,
  ) => void;
  requestDepth: (id: string, enabled: boolean) => void;
}
const Context = createContext<SceneServices | null>(null);
export function SceneServicesProvider({
  value,
  children,
}: {
  value: SceneServices;
  children: ReactNode;
}) {
  return <Context.Provider value={value}>{children}</Context.Provider>;
}
export function useSceneServices() {
  const value = useOptionalSceneServices();
  if (!value) throw Error("SceneServicesProvider is required");
  return value;
}
export function useOptionalSceneServices() {
  return useContext(Context);
}
