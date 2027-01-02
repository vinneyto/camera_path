import type { TimelinePresentationSource } from "@camera-path/types/timeline-presentation";
import { Timeline, type TimelinePresentationEvaluators } from "./timeline";

export type { TimelinePresentationEvaluators } from "./timeline";

/** Compatibility entry point; create one owner per viewport. */
export function createTimelineFrameRuntime<
  Source extends Pick<TimelinePresentationSource, "revision"> =
    TimelinePresentationSource,
>(evaluators: TimelinePresentationEvaluators<Source> = {}) {
  return new Timeline(evaluators);
}
