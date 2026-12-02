# Floor plan

The flat's floor plan, solved from measurements rather than drawn. Every corner is an unknown.
Tape, a lidar map and the 2020 home-report plan each hold it at their own sigma, and weighted
least squares finds the corners and wall thicknesses that break them least. Design:
`~/Projects/floormap/DESIGN.md`.

## Layout

| Path | Holds |
|---|---|
| `data/measurements.json` | every solver input |
| `data/plan_2020_markup.jpg`, `data/lidar/` | the reference images the measurements cite |
| `crates/solver` | the solver library: model, solve, `check()` |
| `crates/cli` | the `floorplan` binary |
| `crates/solver-wasm` | WebAssembly bindings: `solve` and `check` |
| `packages/solver-wasm` | the WebAssembly package, built by the pnpm workspace |
| `render.py` | draws `out/plan.html` from `out/plan.json` |
| `lidar_lines.py` | fits straight wall segments to the lidar map |
| `scripts/survey_coverage.py` | checks that the old phone survey is all in `measurements.json` |

## `data/measurements.json`

`units` is `"m"`, the only unit. The plan frame has x east and y south; each floor's origin corner
sits at (0, 0). Every `source` names an entry in `sources` or a reference.

| Key | Holds |
|---|---|
| `settings` | `complete_sigma` (the check threshold), default sigmas |
| `sources` | where readings come from, each with a `kind` (`tape`, `site`, `assumed`, `unknown`, `sketch`), `date`, `note` |
| `parameters` | values the solver estimates: wall thicknesses, the slant `alpha`, `ceiling`, `door_height`; each with `prior`, `sigma`, `source`, `note` |
| `floors` | per floor: `name`, `elevation` (m), `height` (a parameter), `origin` corner |
| `sketch` | an initial position per corner; the solver starts from it |
| `rooms` | name, `floor`, `kind` (`indoor` or `outdoor`), Home Assistant `area_id`, corners clockwise on the plan |
| `faces` | inner faces: corners, room, thickness parameter (`null` for no wall), `kind` (what lies beyond: `exterior`, `party`, `stair`, `interior`, `open`) |
| `constraints` | `horizontal`, `vertical`, `angle`, `parallel_offset`, `collinear`, `point_on_face` |
| `dimensions` | taped readings: `length` of a face, `distance` from a face, `between` two corners |
| `openings` | windows and doors: face, corner, offset, width, height, sill, swing |
| `references` | the 2020 plan (`plan_image`) and the August lidar map (`occupancy_map`) |
| `unresolved` | survey fields whose meaning is unclear, kept raw |

- A field the format does not define is an error, named by its path.
- The solve handles one floor; a second floor is rejected until it handles more.

- A room lists its corners clockwise on the plan, which tells each face which side is inside.
  The solver rejects a room whose sketch corners run anticlockwise.
- A constraint's `basis` sets how it applies:
  - `observed`: at the default sigma (2 mm direction, 5 mm offset).
  - `assumed`: at its own `sigma`, with a `note`.
  - `candidate`: stored, not applied.
- The solver applies only listed constraints. Faces that share one wall thickness name one
  parameter.
- A parameter that a constraint uses is estimated, with a prior residual when it has `prior` and
  `sigma`. `fixed: true` holds it at the prior; an unused parameter stays at its prior.
- Every length is an inside measure. A room's corners sit on its inner faces, so one point on a
  wall's centreline is two or more room corners a wall thickness apart.
- A `distance` runs from a face's line to a corner, or to the midpoint of another face. It fits as
  one reading.
- A `between` reading is the straight distance between two corners, such as a room diagonal.
- A plan image supplies the scaled length of every face with both corners picked and no taped
  length. Its picks are in `frame`: the image turned clockwise by `rotate_deg`, then resized to
  `width` x `height`. It needs one scale anchor per axis.
- Occupancy-map segments are in map metres: x is the pixel column times `resolution`, y the row
  times `resolution`.
- An outdoor room, such as the balcony, has only `open` faces with no thickness. Constraints place
  it: `parallel_offset` from each wall it lies against, at that wall's thickness. `point_on_face`
  takes an `offset_scale`; 0.5 puts a corner on a wall's centreline.

## Adding a reading

Add the value with `"source": "tape"`, then run `floorplan check`.

- A face length goes in `dimensions`:
  `{"kind": "length", "face": "W_n", "value": 1.672, "sigma": 0.01, "source": "tape"}`.
- A wall thickness taped at a reveal replaces the parameter's prior:
  `"t_hall": {"prior": 0.262, "sigma": 0.01, "source": "tape"}`.
- An opening field takes a value: `"offset": {"value": 0.31, "source": "tape"}`.

## Commands

```
cargo install --path crates/cli     # or: cargo run --release -p floorplan-cli --
floorplan solve                      # writes out/plan.json, prints residuals and parameters; exits 1 on a failed fit
floorplan check                      # lists failing items and the next readings; exits 1 if incomplete
floorplan check --json               # the same report as JSON
python3 render.py                    # draws out/plan.html from out/plan.json
```

`plan.json` keeps indoor rooms under `rooms` and outdoor rooms under `outdoor`. Each edge lists
its `evidence`: the source kind of a length reading, `occupancy_map`, `plan_image`. `floorplan
solve` prints it, with `-` for a face that only relations to other faces fix.

Every solve reports its fit in `plan.json` under `fit`. The cost is the sum of squared residuals
in sigmas; a solve that matches its evidence scores about 1 per degree of freedom.
- A solve fails its fit when the cost exceeds 3 per degree of freedom, or when a room's solved
  corners run anticlockwise (the room has folded over its own walls).
- A wrong reading, or a sketch far from the true plan, causes either failure.
- `floorplan solve` still writes `plan.json`. It prints the folded rooms and the worst evidence on
  stderr and exits 1.

`floorplan check` solves without the plan image's lengths. It classifies every face length,
parameter and opening field as measured, derived, assumed or missing at `complete_sigma`. It then
picks readings greedily, each with up to three alternatives. A survey whose full solve fails its
fit is incomplete. `render.py` needs numpy;
`lidar_lines.py` needs ImageMagick's `convert`.

## WebAssembly

`packages/solver-wasm` exports `solve(measurementsJson)` and `check(measurementsJson)`, both
returning JSON text. Building needs `wasm-pack` (`cargo install wasm-pack`) and pnpm.

```
pnpm install
pnpm build      # wasm-pack build --target web into packages/solver-wasm/pkg
pnpm test       # Node smoke test: wasm output against the native CLI, to 1e-9
```

In a browser, call `await init()` before `solve`; in Node, `initSync({module: bytes})`.

## Tests

```
cargo test --release
cargo run --release --example bench     # solve time
```

- `tests/parity.rs` pins the original model (`tests/fixtures/parity/`) to the `plan.json` that
  `solver.py` wrote: vertices and alpha within 1e-6 m, edge sigmas within 1e-4.
- `tests/check.rs` runs `check()` on a synthetic two-room plan.
- `tests/validate.rs` changes one field of the parity model at a time: undefined ids, unknown
  fields, sources, floors, outdoor faces and scale anchors are rejected.
- `tests/fit.rs` mirrors and turns rooms in the parity model's sketch: a mirrored room is rejected,
  a turned room folds and fails the fit.
- `tests/ground_truth.rs` builds a three-room plan from wall centrelines and thicknesses and
  measures its inner faces. Exact readings recover every corner, thickness and the slant to 1e-6,
  starting from a sketch on the centrelines. Over 400 noisy surveys, every face length and
  parameter errs by a mean within 0.25 sigma and spreads 0.85 to 1.15 of the reported sigma.

## Licence

Licensed under either of the [Apache License 2.0](LICENSE-APACHE) or the
[MIT licence](LICENSE-MIT), at your option.

Unless you state otherwise, any contribution you submit for inclusion in this work is dual
licensed as above, without additional terms or conditions.
