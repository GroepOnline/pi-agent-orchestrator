# Motion system

How the TUI moves: one clock, named tokens, time-based phase, and sub-cell
fidelity. This document is the human-readable companion to `src/ui/motion.ts`.

The motion _profile_ catalogue (which glyph pack an agent family gets) lives in
[Motion profiles](./motion-profiles.md). This page covers the engine under it.

## Why this exists

The dashboard used to animate by counting ticks: `spinnerFrame++` on every
timer callback, `frame % 3 === 0` to decide whether to repaint, and a hand-rolled
`setInterval` per surface. That made motion speed depend on repaint cadence
(a 750 ms idle poll animated 7.5 times slower than a 100 ms turbo poll), let
three widgets keep three timers, and made a slow frame _skip_ animation
entirely. The motion layer replaces all of that with five guarantees.

| Guarantee              | Mechanism                                                                                                                                                                          |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **One clock**          | `getMotionClock()` owns the process's only animation timer. Components lease a cadence and release it on dispose.                                                                  |
| **Time-based phase**   | `frameIndexAt(anchor, now, frameMs)` derives the glyph from the wall clock, so a late repaint lands on the current glyph — it skips intermediate frames instead of replaying them. |
| **Named tokens**       | `MOTION` holds every cadence, duration, budget and amplitude. Renderers pick a token, never a number.                                                                              |
| **Sub-cell fidelity**  | Meters and progress bars fill in eighth blocks (`▏▎▍▌▋▊▉█`) instead of stepping one whole cell.                                                                                    |
| **Idle costs nothing** | With no live leases the clock clears its timer. A static fleet produces zero motion frames.                                                                                        |

## The clock

```ts
import { getMotionClock, MOTION } from "./motion.js";

const release = getMotionClock().lease(
  "my-surface", // stable key: re-leasing updates, never stacks
  MOTION.cadence.active, // millisecond period
  ({ now }) => repaint(now),
  { isAlive: () => !this.closed }
);

// later
release();
```

`MotionClock` keeps exactly one timer armed for the soonest due lease. On each
frame it:

1. drops leases whose `isAlive()` turned false (dispose without release);
2. invokes every lease whose period expired, with the shared frame `now`;
3. re-arms one timer for the next earliest due lease — or clears it when the
   last lease went away.

A consumer that throws is logged (`motion:frame-failed`) and dropped; the rest
of the fleet keeps animating. `AdaptiveTick` and `SpinnerEngine` are thin leases
over this clock, so the dashboard, the compact widget, the AGENT TOP strip and
the foreground spinner share a single timer.

## Cadence policy

`resolveCadence(role, { agentCount, hasActive, idleMs })` is the only place a
dashboard/widget refresh cadence is chosen:

| Condition      | Dashboard                                               | Widget                          |
| -------------- | ------------------------------------------------------- | ------------------------------- |
| 100+ agents    | `cadence.turbo` (100 ms)                                | —                               |
| 50–99 agents   | `cadence.highLoad` (150 ms)                             | —                               |
| work in flight | `cadence.active` (200 ms)                               | `cadence.widgetActive` (160 ms) |
| at rest        | `idleMs` from settings, default `cadence.idle` (750 ms) | `cadence.widgetIdle` (1000 ms)  |

Motion-only repaints are further paced by `FramePacer` with
`MOTION.budget.dashboardPaint` / `widgetPaint` (160 ms), so a 100 ms poll does not
become a 10 fps full redraw.

Glyph frames are sampled at that same paint period rather than at the 80 ms
glyph cadence. Sampling faster than the paint would advance several glyph steps
per visible frame, and any style whose length divides those steps would appear
frozen; sampling per paint guarantees exactly one glyph of movement per repaint.
At 160 ms that is faster than the dashboard's own 200 ms baseline and level with
the compact widget's old 160 ms cadence.

## Phase and easing

| Helper                                       | Use                                                  |
| -------------------------------------------- | ---------------------------------------------------- |
| `phaseAt(elapsed, period)`                   | Continuous `[0, 1)` phase for a repeating animation. |
| `frameIndexAt(anchor, now, frameMs, count?)` | Glyph index; `count` wraps into the sequence.        |
| `easeSine` / `easeCubic` / `easeExpo`        | Standard ease-in-out curves, clamped to `[0, 1]`.    |
| `spring(t, { frequency, damping })`          | Damped step response; overshoots, then settles.      |
| `pulseLevel` / `breatheTone`                 | Ambient breath level and its discrete tone.          |
| `settleLevel(elapsed)`                       | 0 at completion → 1 once a finished row has cooled.  |
| `flashLevel(elapsed, lifetime, fade)`        | 1 while fresh → 0 at the end of a status flash.      |
| `FramePacer.due(now)`                        | At most one motion repaint per period.               |

The math and phase helpers are pure; `FramePacer` is deterministic from its
recorded paint history. None use `Math.random()`, so tests pin time-dependent
behavior by passing timestamps.

## Where motion is consumed

- **Spinner glyphs** — `getAgentSpinnerFrame(id, frame, role, agentType)`; the
  frame comes from `frameIndexAt`, the style from the motion profile.
- **Finished rows** — `settleLevel` drives the success → dim crossover, so a
  completing agent blooms and cools instead of snapping.
- **Activity gutter** — `breatheTone` over the running card's `┊` gutter, at the
  same phase as the spinner.
- **Status messages** — `flashLevel` fades the footer flash; the fade repaints on
  a short-lived clock lease that releases itself when the message expires.
- **Meters** — `subCellFill` / `renderProgressBar` fill in
  eighth blocks at a fixed width, so progress reads as continuous and never
  resizes the row.

## Composition rules

- A running agent's card reserves its turn-budget row for the whole run, so the
  card does not grow a line (and shove its neighbours down) when a turn budget
  becomes known.
- Meters, stats columns and badges keep fixed widths; only glyphs change between
  frames.
- Reduced motion (`reduced`) freezes the semantic frame; `none` removes glyphs
  while keeping labels, counts and status text.

## Testing motion

`test/motion-clock.test.ts` drives a virtual clock (injected `now` and timer) and
asserts a single timer for many leases, cadence adaptation, dead-lease reaping,
and monotone frame advance under jitter. `test/motion-easing.test.ts` covers the
curve laws. `test/motion-continuity.test.ts` renders real dashboard and widget
frames at fixed timestamps and asserts bounded per-frame deltas, fixed geometry,
determinism for a given instant, and **zero** visual frames when everything is
finished.
