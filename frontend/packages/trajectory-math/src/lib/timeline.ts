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

/** A React-free timeline owner. Working requests and admitted samples remain separate. */
export class Timeline<Source extends FrameSource = TimelinePresentationSource> {
  private prepared?: TimelinePresentedFrame;
  private preparedSource?: Source;
  private presented?: TimelinePresentedFrame;

  constructor(
    private readonly evaluators: TimelinePresentationEvaluators<Source> = {},
  ) {}

  seek(source: Source, elapsedSeconds: number): TimelinePresentedFrame {
    if (
      this.prepared &&
      source === this.preparedSource &&
      this.prepared.elapsedSeconds === elapsedSeconds
    )
      return this.prepared;
    this.prepared = undefined;
    const { visible, opacityFactor, worldOffset, radialSpreadMetres } =
      this.evaluators;
    this.prepared = Object.freeze({
      revision: source.revision,
      elapsedSeconds,
      ...composeTimelinePresentation([
        ...(visible?.(source, elapsedSeconds) ?? []),
        ...(opacityFactor?.(source, elapsedSeconds) ?? []),
        ...(worldOffset?.(source, elapsedSeconds) ?? []),
        ...(radialSpreadMetres?.(source, elapsedSeconds) ?? []),
      ]),
    });
    this.preparedSource = source;
    return this.prepared;
  }

  prepare(source: Source, elapsedSeconds: number) {
    return this.seek(source, elapsedSeconds);
  }

  publishPresented(frame: TimelinePresentedFrame) {
    if (!this.prepared || frame !== this.prepared) return false;
    this.presented = frame;
    return true;
  }

  readPresented = () => this.presented;
}
