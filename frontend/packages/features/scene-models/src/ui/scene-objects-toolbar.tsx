"use client";

import { useAuth } from "@camera-path/api/identity/auth-provider";
import { useMobileScene } from "@camera-path/scene-runtime/viewport/use-mobile-scene";
import { useId } from "react";
import { DesktopSceneObjectsCard } from "./desktop-scene-objects-card";
import { SceneObjectsPanel } from "./scene-objects-panel";

export function SceneObjectsToolbar() {
  const mobile = useMobileScene();
  const { canEdit } = useAuth();
  const menuName = useId();
  if (mobile) return <SceneObjectsPanel />;
  return (
    <>
      <DesktopSceneObjectsCard menuName={menuName} />
      {canEdit && <SceneObjectsPanel settings menuName={menuName} />}
    </>
  );
}
