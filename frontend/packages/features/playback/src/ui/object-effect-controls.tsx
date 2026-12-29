"use client";

import { Editable } from "@camera-path/ui-kit/editable-provider";
import { ObjectEffectEditor } from "./object-effect-editor";

export function ObjectEffectControls() {
  return (
    <Editable>
      <ObjectEffectEditor />
    </Editable>
  );
}
