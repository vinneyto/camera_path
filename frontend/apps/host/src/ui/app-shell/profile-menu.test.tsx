// @vitest-environment happy-dom
import { SlotProvider } from "@camera-path/slots";
import { Modal } from "@camera-path/ui-kit";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { ProfileMenu } from "./profile-menu";

function openSettings(
  wide: boolean,
  Account = () => <input aria-label="Key draft" />,
) {
  const media = new EventTarget();
  const query = Object.assign(media, {
    matches: wide,
  });
  vi.stubGlobal("matchMedia", () => query);
  const resize = (matches: boolean) =>
    act(() => {
      query.matches = matches;
      query.dispatchEvent(Object.assign(new Event("change"), { matches }));
    });
  const save = vi.fn();
  render(
    <SlotProvider
      features={[
        {
          profile: { account: [Account] },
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
  return { trigger, save, resize, dialog: screen.getByRole("dialog") };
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

it("keeps desktop keyboard selection and modal focus in sync", async () => {
  const { dialog, trigger } = openSettings(true);
  const list = within(dialog).getByRole("tablist");
  const tabs = within(list).getAllByRole("tab");
  expect(list.getAttribute("aria-orientation")).toBe("vertical");
  tabs[0].focus();
  for (const [key, index] of [
    ["ArrowUp", 3],
    ["ArrowRight", 3],
    ["ArrowDown", 0],
    ["End", 3],
    ["Home", 0],
    ["ArrowDown", 1],
  ] as const) {
    fireEvent.keyDown(document.activeElement!, { key });
    expect(document.activeElement).toBe(tabs[index]);
    expect(within(list).getByRole("tab", { selected: true })).toBe(tabs[index]);
  }
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  await waitFor(() => expect(document.activeElement).toBe(trigger));
  fireEvent.click(trigger);
  expect(screen.getByRole("tab", { selected: true }).textContent).toBe(
    "Profile",
  );
});

it("drills into one mobile section, restores row focus on Back, and resets on reopen", async () => {
  const { dialog, trigger, save } = openSettings(false);
  const menu = within(dialog);
  expect(menu.queryByRole("tablist")).toBeNull();
  const getRow = (name: string) => menu.getByRole("button", { name });
  expect(
    menu.getAllByRole("button").map((button) => button.textContent),
  ).toEqual(["", "Profile", "Appearance", "Graphics", "Editor"]);
  expect(menu.queryByRole("textbox")).toBeNull();
  fireEvent.click(getRow("Profile"));
  const back = menu.getByRole("button", { name: "Back to settings sections" });
  const header = menu.getByRole("heading", {
    name: "Profile & settings",
  }).parentElement!;
  expect(header.contains(back)).toBe(true);
  expect(header.firstElementChild?.contains(back)).toBe(true);
  expect(
    menu.getAllByRole("button", { name: "Back to settings sections" }),
  ).toEqual([back]);
  expect(document.activeElement).toBe(back);
  expect(menu.queryByRole("button", { name: "Editor" })).toBeNull();
  expect(menu.getByRole("heading", { name: "Profile" })).toBeTruthy();
  const draft = menu.getByRole<HTMLInputElement>("textbox", {
    name: "Key draft",
  });
  fireEvent.change(draft, { target: { value: "draft" } });
  fireEvent.click(back);
  expect(document.activeElement).toBe(getRow("Profile"));
  expect(menu.queryByRole("textbox")).toBeNull();
  fireEvent.click(getRow("Editor"));
  expect(menu.getByRole("checkbox", { name: "Grid" })).toBeTruthy();
  expect(
    document.querySelectorAll('input[aria-label="Key draft"]'),
  ).toHaveLength(1);
  fireEvent.click(
    menu.getByRole("button", { name: "Back to settings sections" }),
  );
  expect(document.activeElement).toBe(getRow("Editor"));
  fireEvent.click(getRow("Profile"));
  expect(menu.getByRole("textbox", { name: "Key draft" })).toBe(draft);
  expect(draft.value).toBe("draft");
  expect(save).not.toHaveBeenCalled();
  fireEvent.click(menu.getByRole("button", { name: "Close dialog" }));
  await waitFor(() => expect(document.activeElement).toBe(trigger));
  fireEvent.click(trigger);
  expect(screen.getByRole("button", { name: "Profile" })).toBeTruthy();
  expect(screen.queryByRole("textbox")).toBeNull();
});

it("moves focus between mobile and desktop navigation without losing the open detail or draft", () => {
  const { dialog, resize } = openSettings(false);
  const menu = within(dialog);
  fireEvent.click(menu.getByRole("button", { name: "Profile" }));
  const draft = menu.getByRole<HTMLInputElement>("textbox", {
    name: "Key draft",
  });
  fireEvent.change(draft, { target: { value: "across layouts" } });
  resize(true);
  expect(document.activeElement).toBe(
    menu.getByRole("tab", { name: "Profile", selected: true }),
  );
  expect(menu.getByRole("textbox", { name: "Key draft" })).toBe(draft);
  resize(false);
  const back = menu.getByRole("button", { name: "Back to settings sections" });
  expect(document.activeElement).toBe(back);
  expect(draft.value).toBe("across layouts");
  fireEvent.click(back);
  resize(true);
  draft.focus();
  resize(false);
  expect(document.activeElement).toBe(
    menu.getByRole("button", { name: "Profile" }),
  );
  expect(menu.queryByRole("textbox")).toBeNull();
});

it("keeps the active panel's portaled dialog focused on resize and its opener visible on dismissal", async () => {
  const { dialog, resize } = openSettings(true, function Account() {
    const [open, setOpen] = useState(false);
    return (
      <Modal
        open={open}
        onOpenChange={setOpen}
        title="Editor sign in"
        trigger={<button type="button">Sign in</button>}
      >
        <input aria-label="Email" />
      </Modal>
    );
  });
  const signIn = within(dialog).getByRole("button", { name: "Sign in" });
  signIn.focus();
  fireEvent.click(signIn);
  const nested = screen.getByRole("dialog", { name: "Editor sign in" });
  expect(dialog.contains(nested)).toBe(false);
  const email = within(nested).getByRole("textbox", { name: "Email" });
  email.focus();
  resize(false);
  expect(document.activeElement).toBe(email);

  fireEvent.keyDown(email, { key: "Escape" });
  expect(screen.queryByRole("dialog", { name: "Editor sign in" })).toBeNull();
  expect(within(dialog).queryByRole("button", { name: "Sign in" })).toBe(
    signIn,
  );
  await waitFor(() => expect(document.activeElement).toBe(signIn));
});
