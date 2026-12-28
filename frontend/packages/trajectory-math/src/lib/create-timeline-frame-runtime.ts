import type {
  TimelinePresentationProperties,
  TimelinePresentationSample,
  TimelinePresentationSource,
  TimelinePresentedFrame,
} from "@camera-path/types/timeline-presentation";
import { composeTimelinePresentation } from "./compose-timeline-presentation";

type FrameSource = Pick<TimelinePresentationSource, "revision">;

/** Each effect evaluates only its property against the exact displayed source. */
export type TimelinePresentationEvaluators<
  Source extends FrameSource = TimelinePresentationSource,
> = {
  readonly [Property in keyof TimelinePresentationProperties]?: (
    source: Source,
    elapsedSeconds: number,
  ) =>
    | readonly Extract<TimelinePresentationSample, { property: Property }>[]
    | undefined;
};

/** Create one owner per viewport. Only successful native presentation advances picking. */
export function createTimelineFrameRuntime<
  Source extends FrameSource = TimelinePresentationSource,
>({
  visible,
  opacityFactor,
  worldOffset,
  radialSpreadMetres,
}: TimelinePresentationEvaluators<Source> = {}) {
  let prepared: TimelinePresentedFrame | undefined;
  let preparedSource: Source | undefined;
  let presented: TimelinePresentedFrame | undefined;
  return {
    prepare(source: Source, elapsedSeconds: number): TimelinePresentedFrame {
      if (
        prepared &&
        source === preparedSource &&
        prepared.elapsedSeconds === elapsedSeconds
      )
        return prepared;
      prepared = undefined; // A rejected replacement cannot make an older pending frame current.
      prepared = Object.freeze({
        revision: source.revision,
        elapsedSeconds,
        ...composeTimelinePresentation([
          ...(visible?.(source, elapsedSeconds) ?? []),
          ...(opacityFactor?.(source, elapsedSeconds) ?? []),
          ...(worldOffset?.(source, elapsedSeconds) ?? []),
          ...(radialSpreadMetres?.(source, elapsedSeconds) ?? []),
        ]),
      });
      preparedSource = source;
      return prepared;
    },
    publishPresented(frame: TimelinePresentedFrame) {
      if (!prepared || frame !== prepared) return false;
      presented = frame;
      return true;
    },
    readPresented: () => presented,
  };
}
