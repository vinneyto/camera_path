// @vitest-environment happy-dom
import type {
  CameraProgressTrack,
  SecondsDepthOfFieldTrack,
  SecondsOrientationTrack,
} from "@camera-path/types/api";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { SecondsKeySave } from "../model/use-seconds-key-draft";
import { CameraProgressEditor } from "./camera-progress-editor";
import { SecondsFocusEditor } from "./seconds-focus-editor";
import { SecondsOrientationEditor } from "./seconds-orientation-editor";

vi.mock("@camera-path/api/resources", () => ({ useScenePoints: () => ({}) }));
afterEach(cleanup);

const variants = {
  focus: {
    time: "Focus time (s)",
    field: "Focus range",
    value: "0.5",
    source: "3 s · bokeh 6",
    sibling: "8 s · bokeh 20",
    save: "Save depth of field key",
  },
  orientation: {
    time: "Orientation time (s)",
    field: "Yaw (°)",
    value: "34",
    source: "3 s · 10° yaw",
    sibling: "8 s · 20° yaw",
    save: "Save orientation key",
  },
  progress: {
    time: "Time (s)",
    field: "Progress (0–1)",
    value: "0.5",
    source: "3 s · 0.3",
    sibling: "8 s · 0.8",
    save: "Save progress key",
  },
} as const;

type Variant = keyof typeof variants;
type Track =
  CameraProgressTrack | SecondsDepthOfFieldTrack | SecondsOrientationTrack;

function mountEditor(variant: Variant) {
  const labels = variants[variant];
  const writes: { track: Track; revision: number | undefined }[] = [];
  const change = (track: Track | "legacy" | null, save?: SecondsKeySave) => {
    if (!track || track === "legacy") throw new Error("Expected a key save");
    writes.push({ track, revision: save?.revision });
  };
  const editor = (revision: number, ids: string[], bokeh: number) => {
    const keys = ids.map((id) => ({
      id,
      time_seconds: id === "sibling" ? 8 : id === "thirty" ? 30 : 3,
    }));
    const shared = {
      revision,
      duration: 40,
      onSeek: () => {},
      onChange: change,
    };
    switch (variant) {
      case "focus":
        return (
          <SecondsFocusEditor
            {...shared}
            track={{
              kind: "depth_of_field",
              keys: keys.map((key) => ({
                ...key,
                focus: { kind: "center_weighted_9" },
                focus_range_scale: 0.25,
                bokeh_scale:
                  key.id === "sibling" ? 20 : key.id === "thirty" ? 30 : bokeh,
              })),
            }}
          />
        );
      case "orientation":
        return (
          <SecondsOrientationEditor
            {...shared}
            track={{
              kind: "camera_orientation",
              keys: keys.map((key) => ({
                ...key,
                orientation: {
                  yaw_deg: key.id === "sibling" ? 20 : 10,
                  pitch_deg: 13,
                  roll_deg: 2,
                },
                interpolation_to_next: "hold",
              })),
            }}
          />
        );
      case "progress":
        return (
          <CameraProgressEditor
            {...shared}
            track={{
              kind: "camera_progress",
              enabled: false,
              keys: keys.map((key) => ({
                ...key,
                progress: key.id === "sibling" ? 0.8 : 0.3,
                interpolation_to_next: "hold",
              })),
            }}
          />
        );
    }
  };
  const view = render(editor(7, ["original", "sibling", "thirty"], 6));
  const input = () =>
    screen.getByRole<HTMLInputElement>("spinbutton", {
      name: labels.time,
    });
  const field = () =>
    screen.getByRole<HTMLInputElement>("spinbutton", {
      name: labels.field,
    });
  const button = (name: string) =>
    screen.getByRole<HTMLButtonElement>("button", { name });
  const time = (value: string) =>
    fireEvent.change(input(), { target: { value } });
  return {
    writes,
    input,
    field,
    button,
    time,
    labels,
    refresh: (ids: string[], bokeh = 6) => view.rerender(editor(8, ids, bokeh)),
    edit: () => fireEvent.change(field(), { target: { value: labels.value } }),
    submit: () => fireEvent.submit(button(labels.save).form!),
  };
}

it.each(["focus", "orientation", "progress"] as const)(
  "%s keeps the original key when Time visits an occupied destination",
  (variant) => {
    const form = mountEditor(variant);
    form.time("3");
    expect(form.button(form.labels.source).getAttribute("aria-pressed")).toBe(
      "true",
    );
    form.edit();
    form.time("8");
    const occupied = {
      original: form.button(form.labels.source).getAttribute("aria-pressed"),
      sibling: form.button(form.labels.sibling).getAttribute("aria-pressed"),
      disabled: form.button(form.labels.save).disabled,
    };
    form.submit();
    const occupiedWrites = form.writes.length;
    form.time("5");
    form.submit();
    console.info(
      JSON.stringify({
        variant,
        occupied,
        occupiedWrites,
        writes: form.writes,
      }),
    );
    expect(occupied).toEqual({
      original: "true",
      sibling: "false",
      disabled: true,
    });
    expect(occupiedWrites).toBe(0);
    expect(form.writes).toHaveLength(1);
    expect(form.writes[0].revision).toBe(7);
    expect(
      form.writes[0].track.keys.map(({ id, time_seconds }) => [
        id,
        time_seconds,
      ]),
    ).toEqual([
      ["original", 5],
      ["sibling", 8],
      ["thirty", 30],
    ]);
    expect(form.writes[0].track.keys[0]).toMatchObject(
      variant === "focus"
        ? { focus_range_scale: 0.5, bokeh_scale: 6 }
        : variant === "orientation"
          ? {
              orientation: { yaw_deg: 34, pitch_deg: 13, roll_deg: 2 },
              interpolation_to_next: "hold",
            }
          : { progress: 0.5, interpolation_to_next: "hold" },
    );
    if (variant === "progress")
      expect(form.writes[0].track).toHaveProperty("enabled", false);
  },
);

it.each([
  ["focus", ["sibling", "thirty"]],
  ["focus", ["replacement", "sibling", "thirty"]],
  ["orientation", ["sibling", "thirty"]],
  ["progress", ["replacement", "sibling", "thirty"]],
] as const)(
  "%s cannot rebase onto a sibling after losing the source (%j)",
  (variant, ids) => {
    const form = mountEditor(variant);
    form.time("3");
    form.edit();
    form.time("8");
    form.refresh([...ids]);
    const rebase = screen.queryByRole("button", {
      name: "Rebase draft",
    });
    if (rebase) fireEvent.click(rebase);
    form.submit();
    console.info(
      JSON.stringify({
        variant,
        ids,
        offeredRebase: Boolean(rebase),
        writes: form.writes,
      }),
    );
    expect(form.writes).toEqual([]);
    expect(rebase).toBeNull();
    expect(form.input().value).toBe("8");
    expect(form.field().value).toBe(form.labels.value);
    expect(screen.getByRole("status").textContent).toMatch(
      /removed or replaced/,
    );
  },
);

it("rebases only the original focus key and preserves newly saved untouched fields", () => {
  const form = mountEditor("focus");
  form.time("3");
  fireEvent.blur(form.input());
  form.edit();
  form.time("8");
  form.refresh(["original", "sibling", "thirty"], 12);
  fireEvent.click(form.button("Rebase draft"));
  form.submit();
  const occupiedWrites = form.writes.length;
  form.time("5");
  form.submit();
  expect(occupiedWrites).toBe(0);
  expect(form.writes).toEqual([
    {
      revision: 8,
      track: {
        kind: "depth_of_field",
        keys: [
          {
            id: "original",
            time_seconds: 5,
            focus: { kind: "center_weighted_9" },
            focus_range_scale: 0.5,
            bokeh_scale: 12,
          },
          {
            id: "sibling",
            time_seconds: 8,
            focus: { kind: "center_weighted_9" },
            focus_range_scale: 0.25,
            bokeh_scale: 20,
          },
          {
            id: "thirty",
            time_seconds: 30,
            focus: { kind: "center_weighted_9" },
            focus_range_scale: 0.25,
            bokeh_scale: 30,
          },
        ],
      },
    },
  ]);
});

it.each([false, true])(
  "treats a multi-digit time as one entry; selects an existing key only at the final full time (%s)",
  (existing) => {
    const form = mountEditor("focus");
    fireEvent.focus(form.input());
    form.time("3");
    form.time(existing ? "30" : "34");
    fireEvent.blur(form.input());
    form.edit();
    if (existing) form.time("35");
    fireEvent.click(form.button(form.labels.save));
    expect(form.writes).toHaveLength(1);
    const keys = form.writes[0].track.keys;
    expect(keys[0]).toMatchObject({
      id: "original",
      time_seconds: 3,
      bokeh_scale: 6,
      focus_range_scale: 0.25,
    });
    expect(keys.at(-1)).toMatchObject({
      ...(existing ? { id: "thirty", bokeh_scale: 30 } : { bokeh_scale: 6 }),
      time_seconds: existing ? 35 : 34,
      focus_range_scale: 0.5,
    });
    if (!existing)
      expect(keys.map(({ id }) => id).slice(0, -1)).toEqual([
        "original",
        "sibling",
        "thirty",
      ]);
  },
);

it("keeps explicit click selection and an intentional free move", () => {
  const form = mountEditor("focus");
  fireEvent.click(form.button(form.labels.source));
  expect(form.input().value).toBe("3");
  form.time("5");
  fireEvent.click(form.button(form.labels.save));
  expect(form.writes).toHaveLength(1);
  expect(form.writes[0].track.keys[0]).toMatchObject({
    id: "original",
    time_seconds: 5,
    bokeh_scale: 6,
  });
});

it.each(["survives", "deleted"] as const)(
  "rebases an unconfirmed 3 → 34 entry without binding the prefix key (%s)",
  (prefix) => {
    const form = mountEditor("focus");
    const retained =
      prefix === "survives"
        ? ["original", "sibling", "thirty"]
        : ["sibling", "thirty"];
    form.input().focus();
    form.time("3");
    expect(form.button(form.labels.source).getAttribute("aria-pressed")).toBe(
      "true",
    );
    form.refresh(retained, 12);
    expect(document.activeElement).toBe(form.input());
    expect(form.input().readOnly).toBe(true);
    form.submit();
    expect(form.writes).toEqual([]);

    const rebase = screen.queryByRole<HTMLButtonElement>("button", {
      name: "Rebase draft",
    });
    if (rebase) {
      // Focusing the pressed button blurs Time before its click runs.
      fireEvent.pointerDown(rebase);
      rebase.focus();
      expect(document.activeElement).toBe(rebase);
      fireEvent.pointerUp(rebase);
      fireEvent.click(rebase);
    }
    expect(form.writes).toEqual([]);
    const rebasedTime = form.input().value;
    form.input().focus();
    form.time("34");
    form.field().focus();
    form.edit();
    form.submit();
    console.info(
      JSON.stringify({
        prefix,
        offeredRebase: Boolean(rebase),
        rebasedTime,
        writes: form.writes,
      }),
    );

    expect(form.writes).toHaveLength(1);
    const [{ revision, track }] = form.writes;
    expect(revision).toBe(8);
    expect(track.keys.slice(0, -1)).toMatchObject(
      retained.map((id) => ({
        id,
        time_seconds: id === "original" ? 3 : id === "sibling" ? 8 : 30,
        bokeh_scale: id === "original" ? 12 : id === "sibling" ? 20 : 30,
        focus_range_scale: 0.25,
      })),
    );
    expect(track.keys.at(-1)).toMatchObject({
      time_seconds: 34,
      bokeh_scale: 6,
      focus_range_scale: 0.5,
    });
    expect(["original", "sibling", "thirty"]).not.toContain(
      track.keys.at(-1)?.id,
    );
    expect(rebase).not.toBeNull();
    expect(rebasedTime).toBe("3");
  },
);

it("keeps the confirmed 3s key through rebase when intentionally moving it to 34s", () => {
  const form = mountEditor("focus");
  form.input().focus();
  form.time("3");
  form.field().focus();
  form.refresh(["original", "sibling", "thirty"], 12);
  fireEvent.click(form.button("Rebase draft"));
  form.time("34");
  form.submit();
  expect(form.writes).toHaveLength(1);
  expect(form.writes[0].revision).toBe(8);
  expect(form.writes[0].track.keys.at(-1)).toMatchObject({
    id: "original",
    time_seconds: 34,
    bokeh_scale: 12,
  });
});

it.each(["blur", "submit"] as const)(
  "pins a Time-only selection on %s without requiring a second field edit",
  (confirmation) => {
    const form = mountEditor("focus");
    fireEvent.focus(form.input());
    form.time("3");
    if (confirmation === "blur") fireEvent.blur(form.input());
    else {
      // Enter is a valid native submit without blurring the Time field.
      form.submit();
      expect(form.writes).toHaveLength(1);
      form.writes.length = 0;
      // With no acknowledgment the same draft remains open.
    }
    form.time("8");
    form.submit();
    expect(form.writes).toEqual([]);
    expect(form.button(form.labels.source).getAttribute("aria-pressed")).toBe(
      "true",
    );
  },
);
