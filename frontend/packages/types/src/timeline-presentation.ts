import type { VisibilityTarget } from "./api";
import type { Interpolation } from "./project";

/** A saved placement identity, never an asset/file ID or a transient preview ID. */
export type TimelinePlacementTarget = Readonly<{
  kind: "placement";
  id: string;
}>;
/** A saved group identity; only groups can receive radial spread. */
export type TimelineGroupTarget = Readonly<{ kind: "group"; id: string }>;

export interface TimelinePresentationProperties {
  visible: boolean;
  opacityFactor: number;
  /** World-space displacement in metres, independent of radial spread. */
  worldOffset: readonly [number, number, number];
  /** World metres of radial displacement from assembled state, not the manual Explode multiplier. */
  radialSpreadMetres: number;
}

type Property = keyof TimelinePresentationProperties;
type Target<P extends Property> = P extends "radialSpreadMetres"
  ? TimelineGroupTarget
  : P extends "visible"
    ? Readonly<VisibilityTarget>
    : TimelinePlacementTarget | TimelineGroupTarget;

type PresentationChannel<P extends Property, Body> = Readonly<{
  target: Target<P>;
  property: P;
}> &
  Body;

/** Keyed presentation channels. Interval effects supply their typed inputs separately. */
export type TimelinePresentationTrack = {
  [P in Property]: PresentationChannel<
    P,
    Readonly<{
      enabled: boolean;
      keys: readonly Readonly<{
        id: string;
        time_seconds: number;
        value: TimelinePresentationProperties[P];
        interpolation_to_next?: Interpolation;
      }>[];
    }>
  >;
}[Property];

export type TimelinePresentationSample = {
  [P in Property]: PresentationChannel<
    P,
    Readonly<{ value: TimelinePresentationProperties[P] }>
  >;
}[Property];

export interface TimelinePresentationFrame {
  readonly placements: ReadonlyMap<
    string,
    Readonly<
      Partial<Omit<TimelinePresentationProperties, "radialSpreadMetres">>
    >
  >;
  readonly groups: ReadonlyMap<
    string,
    Readonly<Partial<TimelinePresentationProperties>>
  >;
}

/** An immutable snapshot of the exact displayed side. Two sides can share a revision but not a source identity. */
export interface TimelinePresentationSource {
  readonly revision: number;
  readonly tracks: readonly TimelinePresentationTrack[];
}

/** The same transient snapshot submitted by rendering and read by picking. */
export interface TimelinePresentedFrame extends TimelinePresentationFrame {
  readonly revision: number;
  readonly elapsedSeconds: number;
}
