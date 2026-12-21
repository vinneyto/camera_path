"use client";
import { useOptionalEditorStoreApi } from "@camera-path/store/store-provider";
import { useEffectEvent, useLayoutEffect } from "react";

export function useOnSceneWriteRetirement(retire: () => void) {
  const store = useOptionalEditorStoreApi();
  const onRetire = useEffectEvent(retire);
  useLayoutEffect(
    () =>
      store?.subscribe((state, previous) => {
        if (state.sceneWriteEpoch !== previous.sceneWriteEpoch) onRetire();
      }),
    [store],
  );
}
