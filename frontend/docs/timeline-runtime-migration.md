# Timeline runtime migration (#561)

## Stage 1: remove unnecessary React subscriptions

The editor store remains the single requested cursor. Desktop input continues to
accumulate accepted wheel deltas against the live store, even within one React
commit. The touch scroll position remains a subscribed UI value only on mobile.
Playing-only components subscribe to one boolean rather than the changing slice.
The transport loop synchronizes a new authored clock with the latest store cursor
through an action; it no longer subscribes to every elapsed-time write.

The orbit camera helper reads the same pose sampled by the early viewport frame
provider and no longer samples a second camera pose from a React prop. It retains
the existing priority and does not take ownership of the draw.

The React-free `Trajectory` class wraps the existing compiled curve and distance
table. It supports absolute distance or normalized progress and caller-owned
buffers. The `Timeline` class is the existing viewport presentation evaluator
with an explicit seek method. Admission remains separate from evaluation, and
retained presented samples remain immutable.

The selector regression renders desktop, mobile and playing-only consumers,
then makes twelve time-only writes. Desktop and playing-only each render once;
mobile renders for each new thumb position. This is a mechanism test, not a
production frame-time benchmark.

## Remaining scope before closing #561

- Move the transport clock into the viewport frame lifecycle without introducing
  an additional clock. Preserve demand-mode/paused seeks and no-viewport playback.
- Bind editable typed tracks and keys by stable target IDs (including camera and
  multiple properties), and move remaining per-time scene effects to native
  consumers without changing authoring schema or interpolation.
- Profile and safely reduce repeated draw, pick and layout work, preserving
  presented snapshot authority across geometry changes and rejected/held frames.
- Capture multiple warmed production Chrome traces (play, wheel, drag scrub),
  quantify frame and callback distributions, wheel-to-present latency, commits,
  mounts, draw/pick/layout costs, and compare to baseline on identical fixtures.
- Verify mounted WebGL/Spark and WebGPU before declaring parity or claiming a
  speedup. No trace results or GPU measurements are implied by this stage.
