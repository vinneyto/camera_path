"use client";

import type { SceneSurfaceHit } from "../surface";
import type { Vec3 } from "@camera-path/types/project";
import {
  createContext,
  useContext,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from "react";

export type MobilePointSelection =
  | { kind: "surface"; modelId: string; hit: SceneSurfaceHit }
  | { kind: "comment"; id: string; position: Vec3 };

interface MobilePointState {
  placing: boolean;
  setPlacing: Dispatch<SetStateAction<boolean>>;
  selection: MobilePointSelection | null;
  setSelection: Dispatch<SetStateAction<MobilePointSelection | null>>;
  sheetTop: number | null;
  setSheetTop: Dispatch<SetStateAction<number | null>>;
}

const Context = createContext<MobilePointState | null>(null);

export function MobilePointProvider({ children }: { children: ReactNode }) {
  const [placing, setPlacing] = useState(false);
  const [selection, setSelection] = useState<MobilePointSelection | null>(null);
  const [sheetTop, setSheetTop] = useState<number | null>(null);
  return (
    <Context.Provider
      value={{
        placing,
        setPlacing,
        selection,
        setSelection,
        sheetTop,
        setSheetTop,
      }}
    >
      {children}
    </Context.Provider>
  );
}

export function useMobilePoint() {
  return useContext(Context);
}
