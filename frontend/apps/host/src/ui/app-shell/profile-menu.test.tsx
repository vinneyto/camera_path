// @vitest-environment happy-dom
import { SlotProvider } from "@camera-path/slots";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ProfileMenu } from "./profile-menu";

function openSettings(wide: boolean) {
  vi.stubGlobal("matchMedia", () => ({
    matches: wide,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  const save = vi.fn();
  render(
    <SlotProvider
      features={[
        {
          profile: { account: [() => <input aria-label="Key draft" />] },
          settings: {
            appearance: [() => <input aria-label="Accent" type="color" />],
            graphics: [() => <input aria-label="Renderer" type="checkbox" />],
            editor: [
              () => <input aria-label="Grid" type="checkbox" onChange={save} />,
            ],
          },
        },
      ]}
    >
      <ProfileMenu showLabel />
    </SlotProvider>,
  );
  const trigger = screen.getByRole("button", { name: "Profile & settings" });
  trigger.focus();
  fireEvent.click(trigger);
  return { trigger, save, dialog: screen.getByRole("dialog") };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("exposes one named section at a time without resetting account state or saving preferences", () => {
  const { dialog, save } = openSettings(true);
  const tabs = within(dialog).getAllByRole("tab");
  expect(tabs.map((tab) => tab.textContent)).toEqual([
    "Profile",
    "Appearance",
    "Graphics",
    "Editor",
  ]);
  const draft = within(dialog).getByRole("textbox", { name: "Key draft" });
  fireEvent.change(draft, { target: { value: "draft" } });
  const controls = ["Key draft", "Accent", "Renderer", "Grid"];
  for (const [index, tab] of tabs.entries()) {
    fireEvent.click(tab);
    const panel = within(dialog).getByRole("tabpanel", {
      name: tab.textContent ?? "",
    });
    expect(within(dialog).getAllByRole("tabpanel")).toEqual([panel]);
    expect(tab.getAttribute("aria-controls")).toBe(panel.id);
    expect(panel.getAttribute("aria-labelledby")).toBe(tab.id);
    expect(tabs.map((item) => item.tabIndex)).toEqual(
      tabs.map((item) => (item === tab ? 0 : -1)),
    );
    expect(panel.querySelectorAll("input")).toHaveLength(1);
    expect(within(panel).getByLabelText(controls[index])).toBeTruthy();
  }
  expect(save).not.toHaveBeenCalled();
  fireEvent.click(within(dialog).getByRole("checkbox", { name: "Grid" }));
  expect(save).toHaveBeenCalledOnce();
  fireEvent.click(tabs[0]);
  expect(within(dialog).getByRole("textbox", { name: "Key draft" })).toBe(
    draft,
  );
  expect((draft as HTMLInputElement).value).toBe("draft");
});

it.each([
  [true, "vertical", "ArrowDown", "ArrowUp", "ArrowRight"],
  [false, "horizontal", "ArrowRight", "ArrowLeft", "ArrowDown"],
] as const)(
  "keeps keyboard selection and modal focus in sync (wide: %s)",
  async (wide, orientation, forward, backward, unused) => {
    const { dialog, trigger } = openSettings(wide);
    const list = within(dialog).getByRole("tablist");
    const tabs = within(list).getAllByRole("tab");
    expect(list.getAttribute("aria-orientation")).toBe(orientation);
    tabs[0].focus();
    for (const [key, index] of [
      [backward, 3],
      [unused, 3],
      [forward, 0],
      ["End", 3],
      ["Home", 0],
      [forward, 1],
    ] as const) {
      fireEvent.keyDown(document.activeElement!, { key });
      expect(document.activeElement).toBe(tabs[index]);
      expect(within(list).getByRole("tab", { selected: true })).toBe(
        tabs[index],
      );
    }
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    fireEvent.click(trigger);
    expect(screen.getByRole("tab", { selected: true }).textContent).toBe(
      "Profile",
    );
  },
);
