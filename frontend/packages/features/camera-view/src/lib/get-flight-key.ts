/** Use the physical key for keyup as well as keydown, even after layout modifiers change. */
export function getFlightKey(event: Pick<KeyboardEvent, "code" | "key">) {
  if (["KeyW", "KeyA", "KeyS", "KeyD"].includes(event.code))
    return event.code.slice(3).toLowerCase();
  return event.code ? "" : event.key.toLowerCase();
}
