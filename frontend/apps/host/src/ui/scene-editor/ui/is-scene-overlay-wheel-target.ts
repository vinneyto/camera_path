const SCENE_OVERLAY =
  "[data-scene-text-label], [data-measurement-label], [data-scene-marker]";
const WHEEL_CONTROL =
  'input, textarea, select, dialog, [role="dialog"], [role="menu"], [role="listbox"], [role="combobox"], [role="slider"], [role="spinbutton"], [role="textbox"]';

export function isSceneOverlayWheelTarget(target: Element, root: HTMLElement) {
  const overlay = target.closest(SCENE_OVERLAY);
  if (!overlay || overlay === root || !root.contains(overlay)) return false;

  // Check the whole portal branch (including SVG descendants and scrollports
  // nested in a badge). A scrollport keeps ownership even at its limits.
  for (
    let node: Element | null = target;
    node && node !== root;
    node = node.parentElement
  ) {
    if (
      node.matches(WHEEL_CONTROL) ||
      (node instanceof HTMLElement && node.isContentEditable)
    )
      return false;
    const overflow = getComputedStyle(node).overflowY;
    if (
      overflow === "scroll" ||
      ((overflow === "auto" || overflow === "overlay") &&
        node.scrollHeight > node.clientHeight)
    )
      return false;
  }
  return true;
}
