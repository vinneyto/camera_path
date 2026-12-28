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
  worldOffset: readonly [number, number, number];
  /** Dimensionless offset from assembled state: 0 is neutral. */
  radialSpread: number;
}

type Property = keyof TimelinePresentationProperties;
type Target<P extends Property> = P extends "radialSpread"
  ? TimelineGroupTarget
  : TimelinePlacementTarget | TimelineGroupTarget;

type PresentationChannel<P extends Property, Body> = Readonly<{
  target: Target<P>;
  property: P;
}> &
  Body;

/** Extension contract only. This revision accepts no object-effect writers. */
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
    Readonly<Partial<Omit<TimelinePresentationProperties, "radialSpread">>>
  >;
  readonly groups: ReadonlyMap<
    string,
    Readonly<Partial<TimelinePresentationProperties>>
  >;
}
