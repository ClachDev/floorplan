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

## WebAssembly

`packages/solver-wasm` exports `solve(measurementsJson)` and `check(measurementsJson)`, both
returning JSON text. Building needs `wasm-pack` and pnpm.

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
- `no_names.rs`: no source file under `crates/` or `render.py` names an id from any example.

## Licence

Licensed under either of the [Apache License 2.0](LICENSE-APACHE) or the
[MIT licence](LICENSE-MIT), at your option.

Unless you state otherwise, any contribution you submit for inclusion in this work is dual
licensed as above, without additional terms or conditions.
