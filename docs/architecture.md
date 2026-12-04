# Notenotes architecture

This is the architectural map for contributors. Read the repository-wide
[`AGENTS.md`](../AGENTS.md) before a meaningful code change.

## Design boundaries

Notenotes is a local-first, browser-only music sketchpad built with vanilla ES
modules. The framework choice keeps the runtime small and makes ownership of DOM,
audio, and persistence work explicit. Audio stability comes from scheduling
against the Web Audio clock; it does not depend on the absence of a UI framework.

The main source areas are:

- `src/engine/` — timing, playback, recording, theory, and reusable audio logic.
- `src/instruments/` — playable surfaces and live sound generators.
- `src/modes/` — Create, Canvas, and Inspect orchestration.
- `src/ui/` — reusable interface components and popovers.
- `src/data/` — IndexedDB persistence, migrations, history, and backups.
- `src/export/` — MIDI, WAV, ABC, and sheet-music export paths.
- `src/stage/` — live performance visualizations.
- `src/main.js` — application bootstrap and cross-mode wiring.

UI classes usually own an element, render their own markup, and expose callbacks.
Modes connect those components to the shared project and services. Keep pure math
and scheduling out of DOM handlers when a small engine helper can express it.

## Project state and persistence

The serializable `project` object is the shared source of truth for settings,
snippets, tracks, milestones, and related workspace state. Components receive the
current project through explicit setters or constructor wiring. Mutations that
should persist must schedule the normal debounced save through `ProjectStore`;
do not invent a second store or write directly to IndexedDB from a feature.

Large audio payloads have their own durable asset path and are reconnected to
their lightweight project metadata when loaded. Backups, migrations, undo/history,
and new-project defaults all need to agree when the state shape changes.

Canvas clips link to reusable library snippets. `ProjectSnippets` restores that
shared identity after JSON, history, and backup round trips. When an older saved
clip differs from its library entry, normalization preserves its content as a
separate library snippet instead of discarding either edit.

`ProjectStore` retains dirty state after a failed save and emits save-state
changes for the transport's status and retry action. Undo commands capture their
target snippet; the shared undo listener persists both undo and redo operations.

## Audio and visual clocks

`Transport` uses a short look-ahead loop but schedules actual sound against
`AudioContext.currentTime`. Playback code should schedule a little ahead and must
not use animation frames or timer callback arrival as an audio clock. Audio clips
and optional sample packs are prepared before transport starts; a late asset load
must not begin halfway through its scheduled event.

The scheduler advances an integer tick cursor and derives timestamps from tempo
anchors. Tempo changes begin after the already-scheduled horizon so they do not
reinterpret elapsed playback or duplicate ticks.

`InstrumentRegistry` is the shared source of instrument identity for Create,
recorded snippets, Canvas, Inspect, live playback, and WAV export. Track volume and
pan belong to the track bus, downstream of an instrument patch's own output level.

Visual playheads and meters use `requestAnimationFrame` and read current transport
state. They may redraw late without moving already-scheduled audio. Preserve this
separation when adding a visualization or playback mode.

## Input and output parity

Create-mode keyboard, Web MIDI, and gamepad events enter through
`PerformanceInputRouter`; the active surface decides what a press means. Pointer
input stays with the owning instrument. Once an event becomes a note or drum hit,
its pitch, timing, and velocity should survive recording, playback, Stage, and the
relevant export formats.

Live synthesis and offline WAV rendering share the instrument voice graph.
`WebAudioSynth` and `SketchKit` build voices against a BaseAudioContext.
Playback supplies an AudioContext; WAV export supplies an OfflineAudioContext
and encodes the rendered buffer. Recorded audio clips are mixed as PCM, and
the WAV file still runs the master glue and peak safety stage after the voices.

## Testing changes

Put pure behavior under `tests/unit/`, keep the quick application contract in the
smoke suite, and use [`manual-qa.md`](manual-qa.md) for browser, audio-device,
touch, PWA, and platform checks that cannot be made trustworthy in Node.
`tests/browser/` exercises real capture, editing, undo, storage, imports, audio
stop, and MIDI downloads at desktop and mobile sizes using Playwright.

Before a PR, run:

```bash
npm test
npm run build
npm run test:browser
```

Update [`README.md`](../README.md) for durable user-visible behavior. Update
`AGENTS.md` only when a repository-wide engineering rule changes; focused
implementation details belong in code and tests.
