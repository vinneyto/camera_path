import { createElement, type ComponentProps } from "react";

// The standalone Vite fixture has no Next router. Preserve native links.
export default function FixtureLink(props: ComponentProps<"a">) {
  return createElement("a", props);
}
