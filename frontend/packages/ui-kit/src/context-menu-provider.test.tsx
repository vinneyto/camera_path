// @vitest-environment happy-dom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { useLayoutEffect } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { ContextMenu } from "./context-menu";
import {
  ContextMenuProvider,
  useContextMenuManager,
} from "./context-menu-provider";
import { useContextMenu } from "./use-context-menu";

afterEach(cleanup);

function SceneMenu({ onSelect }: { onSelect: (id: string) => void }) {
  const menu = useContextMenu({
    items: [
      { id: "anchor", label: "Anchor", icon: <span>icon</span>, hotkey: "A" },
    ],
    onSelect,
  });
  return (
    <button onClick={() => menu.openAt({ x: 90, y: 120 })}>
      Scene trigger
    </button>
  );
}

function MenuProbe({
  readManager,
}: {
  readManager?: (value: ReturnType<typeof useContextMenuManager>) => void;
}) {
  const manager = useContextMenuManager();
  useLayoutEffect(() => readManager?.(manager), [manager, readManager]);
  return null;
}

function ReplacementFixture({
  scene,
  ui,
  route,
  readManager,
  showScene = true,
}: {
  scene: (id: string) => void;
  ui: (id: string) => void;
  route?: string;
  readManager?: (value: ReturnType<typeof useContextMenuManager>) => void;
  showScene?: boolean;
}) {
  return (
    <ContextMenuProvider routeKey={route}>
      <MenuProbe readManager={readManager} />
      {showScene && <SceneMenu onSelect={scene} />}
      <ContextMenu
        label="Action menu"
        trigger={<button>Actions</button>}
        items={[
          { id: "disabled", label: "Unavailable", disabled: true },
          { id: "remove", label: "Remove", destructive: true },
        ]}
        onSelect={ui}
      />
    </ContextMenuProvider>
  );
}

it("replaces a point request with an anchored request and back without reviving the old callback", async () => {
  const scene = vi.fn();
  const ui = vi.fn();
  let manager!: NonNullable<ReturnType<typeof useContextMenuManager>>;
  render(
    <ReplacementFixture
      scene={scene}
      ui={ui}
      readManager={(value) => {
        if (value) manager = value;
      }}
    />,
  );
  const sceneTrigger = screen.getByRole("button", { name: "Scene trigger" });
  const actions = screen.getByRole("button", { name: "Actions" });
  fireEvent.click(sceneTrigger);
  const old = manager.read()!;
  const sceneMenu = await screen.findByRole("menu", { name: "Context menu" });
  expect(within(sceneMenu).getByText("A")).toBeTruthy();
  expect(within(sceneMenu).getByText("icon")).toBeTruthy();
  fireEvent.keyDown(sceneMenu, { key: "a" });
  expect(scene).not.toHaveBeenCalled();

  fireEvent.click(actions);
  const replacement = await screen.findByRole("menu", { name: "Action menu" });
  expect(screen.getAllByRole("menu")).toEqual([replacement]);
  expect(manager.read()?.placement.anchor).toBe(actions);
  manager.select(old.id, "anchor");
  manager.dismiss(old.id, true);
  expect(scene).not.toHaveBeenCalled();
  fireEvent.click(
    within(replacement).getByRole("menuitem", { name: "Unavailable" }),
  );
  expect(ui).not.toHaveBeenCalled();

  const replaced = manager.read()!;
  fireEvent.click(sceneTrigger);
  const current = await screen.findByRole("menu", { name: "Context menu" });
  expect(screen.getAllByRole("menu")).toEqual([current]);
  expect(manager.read()?.position).toEqual({ x: 90, y: 120 });
  manager.select(replaced.id, "remove");
  const latest = manager.read()!;
  fireEvent.click(within(current).getByRole("menuitem", { name: "Anchor A" }));
  manager.select(latest.id, "anchor");
  expect(scene).toHaveBeenCalledExactlyOnceWith("anchor");
  expect(ui).not.toHaveBeenCalled();

  fireEvent.click(actions);
  fireEvent.click(await screen.findByRole("menuitem", { name: "Remove" }));
  expect(ui).toHaveBeenCalledExactlyOnceWith("remove");
});

it("restores keyboard focus and retires requests on owner unmount and route changes", async () => {
  const scene = vi.fn();
  const ui = vi.fn();
  const props = { scene, ui };
  const page = render(<ReplacementFixture {...props} route="/projects/1" />);
  const trigger = screen.getByRole("button", { name: "Actions" });
  trigger.focus();
  fireEvent.keyDown(trigger, { key: "Enter" });
  const item = await screen.findByRole("menuitem", { name: "Remove" });
  fireEvent.keyDown(item, { key: "Escape" });
  await waitFor(() => {
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  fireEvent.click(screen.getByRole("button", { name: "Scene trigger" }));
  await screen.findByRole("menuitem", { name: "Anchor A" });
  page.rerender(
    <ReplacementFixture {...props} route="/projects/1" showScene={false} />,
  );
  expect(screen.queryByRole("menu")).toBeNull();

  fireEvent.click(trigger);
  await screen.findByRole("menuitem", { name: "Remove" });
  page.rerender(
    <ReplacementFixture {...props} route="/library" showScene={false} />,
  );
  expect(screen.queryByRole("menu")).toBeNull();
  expect(scene).not.toHaveBeenCalled();
  expect(ui).not.toHaveBeenCalled();
});
