import type {
  TimelinePresentationSource,
  TimelinePresentedFrame,
} from "@camera-path/types/timeline-presentation";
import { sampleTimelinePresentation } from "./sample-timeline-presentation";

/** Create one owner per viewport. Only successful native presentation advances picking. */
export function createTimelineFrameRuntime() {
  let prepared: TimelinePresentedFrame | undefined;
  let preparedSource: TimelinePresentationSource | undefined;
  let presented: TimelinePresentedFrame | undefined;
  return {
    prepare(
      source: TimelinePresentationSource,
      elapsedSeconds: number,
    ): TimelinePresentedFrame {
      if (
        prepared &&
        source === preparedSource &&
        prepared.elapsedSeconds === elapsedSeconds
      )
        return prepared;
      prepared = Object.freeze({
        revision: source.revision,
        elapsedSeconds,
        ...sampleTimelinePresentation(source.tracks, elapsedSeconds),
      });
      preparedSource = source;
      return prepared;
    },
    publishPresented(frame: TimelinePresentedFrame) {
      if (frame !== prepared) return false;
      presented = frame;
      return true;
    },
    readPresented: () => presented,
  };
}
