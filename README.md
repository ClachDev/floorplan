# Floor plan

A home's floor plan, solved from measurements rather than drawn. Walls are centrelines between
nodes, each with a thickness parameter; a room's corners are where the room-side faces of its walls
meet. Tape, lidar occupancy maps and scanned plans each hold the plan at their own sigma, and
weighted least squares finds the nodes, thicknesses and image transforms that break them least.
Design: `~/Projects/floormap/DESIGN.md`.

The repository holds no home's data. Each home is a directory with its own `measurements.json`;
`examples/` holds two.

## Layout

| Path | Holds |
|---|---|
| `measurements.schema.json` | the format's reference (JSON Schema 2020-12) |
| `examples/tenement-flat/` | the author's flat: tape, a lidar map, a scanned plan, an angle parameter and a balcony; the survey is incomplete |
| `examples/three-room/` | a synthetic three-room home written by `generate.py`: tape only; the survey is complete |
| `crates/solver` | the solver library: format, solve, plan, `check()` |
| `crates/cli` | the `floorplan` binary |
| `crates/solver-wasm`, `packages/solver-wasm` | WebAssembly bindings `solve` and `check`, and their pnpm package |
| `render.py` | draws `plan.html` from a home's `measurements.json` and `plan.json`; needs numpy |
| `packages/editor` | `<floorplan-editor>`, a Lit web component that edits `measurements.json` and solves it live |
| `app` | the survey editor page and its dev server |

## `measurements.json`

Read `measurements.schema.json` for every key. In short:

- `origin` names the node held at plan (0, 0). x runs right on the plan, y up; angles run
  anticlockwise from x.
- `floors.<id>` holds `nodes` (sketch positions; the solve starts from them and holds each at 1 m),
  `walls` (two nodes, a thickness parameter or `kind: virtual`, `beyond` on a side no room borders),
  `rooms` (their nodes in order, either direction) and `openings`.
- `constraints`: `horizontal`, `vertical`, `angle` (a parameter plus `plus_deg`), `collinear` (two
  walls on one centreline) and `flush` (two faces in one plane). `candidates` are stored, not
  applied.
- `dimensions`: a taped distance between two corners, each `{room, node}`.
- `sources`: where values come from. `plan_image` and `occupancy_map` sources carry an `image`,
  a `transform` (pixel `[column, row]` to plan: offset + scale · R(rotation) · (column, −row)),
  `picks` (a corner or node at a pixel) and `segments` (a stretch of a face between two pixels).
- A value is `{value, sigma, source}`; sigma defaults to the source's.
- One floor only. Unknown keys and nulls are errors, named by their path.

## Commands

```
cargo install --path crates/cli     # or: cargo run --release -p floorplan-cli --
floorplan solve home/measurements.json            # writes home/plan.json; exits 1 on a failed fit
floorplan solve home/measurements.json -o x.json  # writes x.json instead
floorplan check home/measurements.json            # failing items and the next readings; exits 1 if incomplete
floorplan check home/measurements.json --json     # the same report as JSON
python3 render.py home/measurements.json          # draws home/plan.html from home/plan.json
```

- `plan.json` repeats the ids of `measurements.json` with solved values `{value, sigma, evidence}`:
  nodes, the rooms each wall borders, each room's `inner` polygon, `area` and `sides`, opening
  fields, image transforms and each dimension's `residual` (solved less taped).
- A solve fails its fit above 3 cost per degree of freedom, or when a room's corners run the other
  way from its sketch.
- `floorplan check` solves with `plan_image` picks and segments off. It classes every room side,
  parameter and opening field as measured, derived, assumed or missing at `complete_sigma`, then
  suggests corner-to-corner readings greedily. It lists constraints sourced only from a plan image
  or the sketch, the `candidates`, and closed wall loops no room names.

## Survey editor

```
pnpm install
pnpm build                       # the wasm solver, then type checks and the page
pnpm dev <home directory> [--host]
```

`pnpm dev` edits the home directory's `measurements.json` and stores images in its `references/`.
A relative path is taken from the repository root. A directory without `measurements.json` opens
blank; the first rectangle or wall creates the home, with its origin at the first node and assumed
thickness and height parameters. Saves are atomic, the first save never overwrites a file, and each
is validated against `measurements.schema.json` first. Unsaved edits stay in the browser, per home,
until a save succeeds.

![The editor on the tenement flat](docs/screenshots/editor-1440x900.png)

- Draw: Wall draws node to node; Rectangle draws four walls. A wall that ends on another splits it
  and holds the halves collinear. Snaps go node, midpoint, intersection, perpendicular, on a wall,
  angle, occupancy-map segment, grid. With Sketch constraints on, a snap that has a constraint kind
  adds it with the `sketch` source; such glyphs are round and orange.
- Drag a node to see the plan solve with it held at the pointer. On release a free node stays
  where it was dropped and a constrained one springs back. Dragging creates no constraint.
- Click inside a closed loop of walls to name it as a room, with its kind and HA area.
- Select two corners, or a face from inside its room, and type the taped length in centimetres.
  New readings go under the day's tape source.
- Select walls or faces and apply H, V, ∠, ≡ (collinear) or ∥ (flush), as a constraint or a
  candidate, under the chosen source. A duplicate is refused.
- Door and Window place an opening on the clicked wall, from its nearer corner; each field is a
  reading or a parameter.
- Images adds a plan image or an occupancy map, scales it from two points, and takes picks and
  segments.
- Faces are black at or under `complete_sigma`, blue above, and red when a reading on them is off
  by more than 3σ. Unmeasured sides show as `(length ±sigma)`.
- Readings lists `check()`'s next readings. On a phone the page is that list and the plan: tap a
  reading, read the tape, type the value.

![The editor on a phone](docs/screenshots/editor-390x844.png)

```
pnpm test                        # editor and app unit tests, and the wasm smoke test
pnpm e2e                         # Playwright on a copy of every example and on a blank home
```

## WebAssembly

`packages/solver-wasm` exports `solve(measurementsJson)`, `solvePinned(measurementsJson, pinsJson)`
and `check(measurementsJson)`, each returning JSON text. A pin holds a node at a point, at a sigma,
for one solve. Building needs `wasm-pack` and pnpm.

```
pnpm install
pnpm build      # wasm-pack build --target web into packages/solver-wasm/pkg
pnpm test       # Node smoke test: wasm output against the native CLI on every example, to 1e-9
```

In a browser, call `await init()` before `solve`; in Node, `initSync({module: bytes})`.

## Tests

```
cargo test --release
cargo run --release --example bench -- examples/tenement-flat/measurements.json   # solve time
```

- `ground_truth.rs`: synthetic homes (rectangles, a T-junction, an angled wall, flush walls of two
  thicknesses, an outdoor room on virtual walls, openings). Exact readings recover nodes and
  thicknesses to 1e-6 m; noisy readings put every node within 3 sigma.
- `format.rs`: the schema and the parser reject unknown keys, nulls, bad ids and repeated
  constraints; the parser rejects what the schema cannot express.
- `examples.rs`: every example matches the schema, fits, writes the plan's keys and checks.
- `check.rs`: classification, suggestions, plan-image picks off, candidates and unnamed loops.
- `no_names.rs`: no source file under `crates/`, `render.py`, `packages/editor/src` or `app`
  names an id from any example.

## Licence

Licensed under either of the [Apache License 2.0](LICENSE-APACHE) or the
[MIT licence](LICENSE-MIT), at your option.

Unless you state otherwise, any contribution you submit for inclusion in this work is dual
licensed as above, without additional terms or conditions.
