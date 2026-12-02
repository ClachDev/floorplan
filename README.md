# Floor plan

A home's floor plan, solved from measurements rather than drawn. Every corner is an unknown.
Tape, lidar occupancy maps and scanned plans each hold it at their own sigma, and weighted least
squares finds the corners and wall thicknesses that break them least. Design:
`~/Projects/floormap/DESIGN.md`.

The repository holds no home's data. Each home is a directory with its own `measurements.json`;
`examples/` holds two.

## Layout

| Path | Holds |
|---|---|
| `examples/tenement-flat/` | the author's flat: tape, a lidar map, a scanned plan, an angle parameter and a balcony; the survey is incomplete |
| `examples/three-room/` | a synthetic three-room home: tape only, no angle, one door and one window; the survey is complete |
| `crates/solver` | the solver library: model, solve, `check()` |
| `crates/cli` | the `floorplan` binary |
| `crates/solver-wasm` | WebAssembly bindings: `solve` and `check` |
| `packages/solver-wasm` | the WebAssembly package, built by the pnpm workspace |
| `render.py` | draws `plan.html` from a home's `measurements.json` and `plan.json` |
| `examples/tenement-flat/scripts/` | the flat's own tools: `lidar_lines.py` fits wall segments to its lidar map; `survey_coverage.py` checks that its old phone survey is all in `measurements.json` |
| `packages/editor` | `<floorplan-editor>`, the survey editor as a Lit web component |
| `app/` | the standalone editor page and its dev server, which reads and writes one `measurements.json` |
| `docs/screenshots/` | the editor at 1440×900 and 390×844, written by the end-to-end tests |

## `measurements.json`

`units` is `"m"`, the only unit. The plan frame has x east and y south; each floor's origin corner
sits at (0, 0). Every `source` names an entry in `sources` or a reference.

| Key | Holds |
|---|---|
| `settings` | `complete_sigma` (the check threshold), default sigmas |
| `sources` | where readings come from, each with a `kind` (`tape`, `site`, `assumed`, `unknown`, `sketch`), `date`, `note` |
| `parameters` | values the solver estimates, by name: wall thicknesses, angles (`"unit": "deg"`), floor heights, opening sizes; each with `prior`, `sigma`, `source`, `date`, `note` |
| `floors` | per floor: `name`, `elevation` (m), `height` (a parameter), `origin` corner |
| `sketch` | an initial position per corner; the solver starts from it, and holds there at 1 m any corner the evidence leaves loose |
| `rooms` | name, `floor`, `kind` (`indoor` or `outdoor`), Home Assistant `area_id`, corners clockwise on the plan |
| `faces` | inner faces: corners, room, thickness parameter (`null` for no wall), `kind` (what lies beyond: `exterior`, `party`, `stair`, `interior`, `open`) |
| `constraints` | `horizontal`, `vertical`, `angle`, `parallel_offset`, `collinear`, `point_on_face` |
| `dimensions` | taped readings: `length` of a face, `distance` from a face, `between` two corners; each may carry the `date` it was taken |
| `openings` | windows and doors: face, corner, offset, width, height, sill, swing; a field may carry a `date` |
| `references` | scanned plans (`plan_image`) and lidar maps (`occupancy_map`); image paths are relative to the `measurements.json` |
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
  `width` x `height`. It needs one scale anchor per axis, or one `axis: "both"` anchor. An anchor
  spans two picked corners (`from`, `to`) or two frame points (`points`), `m` metres apart.
- Occupancy-map segments are in map metres: x is the pixel column times `resolution`, y the row
  times `resolution`.
- An outdoor room, such as a balcony, has only `open` faces with no thickness. Constraints place
  it: `parallel_offset` from each wall it lies against, at that wall's thickness. `point_on_face`
  takes an `offset_scale`; 0.5 puts a corner on a wall's centreline.

## Adding a reading

Add the value with `"source": "tape"`, then run `floorplan check`.

- A face length goes in `dimensions`:
  `{"kind": "length", "face": "sd_e", "value": 3.775, "sigma": 0.01, "source": "tape"}`.
- A wall thickness taped at a reveal replaces the parameter's prior:
  `"wall_inner": {"prior": 0.1, "sigma": 0.005, "source": "tape"}`.
- An opening field takes a value: `"offset": {"value": 0.31, "source": "tape"}`.

The survey editor's reading list writes these same entries, with a `date`.

## Commands

```
cargo install --path crates/cli     # or: cargo run --release -p floorplan-cli --
floorplan solve home/measurements.json            # writes home/plan.json, prints residuals and parameters; exits 1 on a failed fit
floorplan solve home/measurements.json -o x.json  # writes x.json instead
floorplan check home/measurements.json            # lists failing items and the next readings; exits 1 if incomplete
floorplan check home/measurements.json --json     # the same report as JSON
python3 render.py home/measurements.json          # draws home/plan.html from home/plan.json (--plan, -o to change)
```

### `plan.json` (v0)

| Key | Holds |
|---|---|
| `units`, `frame` | metres; x plan east, y plan south; `north_deg` null until the bearing is surveyed |
| `floors[]` | `id`, `elevation`, `height` (the value of the floor's height parameter), and the floor's `nodes`, `walls`, `rooms`, `openings` and `outdoor` |
| `faces` | per face: room, `kind`, thickness, `dir` (`horizontal`, `vertical`, `free`, or `angle` with `angle` naming the parameter, such as `theta` or `theta+90`), `taped`, solved `length`, `sigma`, `residual` (solved less taped), `source` and `evidence` |
| `solve` | `parameters`: every parameter by name, with `unit`, `value`, `sigma`, `estimated`; `references`: each occupancy map's fitted transform by id (`phi_deg`, `t`, `scale`: plan = scale R(phi) map + t); `residuals`: every taped dimension, solved less taped; and the `fit` |

No key in `plan.json` is named after a particular parameter, reference, room or face.

The floor's walls form a centreline graph:
1. Each face's line moves outwards by half its solved thickness.
2. Neighbouring lines of a room meet at its centreline corners.
3. Corners within 2 cm merge into one node (`n01`, `n02`, ...).
4. A node within 2 cm of another room's centreline edge splits that edge (a T-junction).

- Each edge between two nodes is one wall: `a`, `b`, `thickness`, `kind` and the `faces` either
  side. Its id joins the face ids with `__` (`lg_e__sd_w` in `examples/three-room`); a wall with
  one face keeps the face's id. Where one set of faces carries several walls, the longest keeps the plain id and the
  others take `_2`, `_3`.
- A room corner where its face runs straight on at another thickness steps along the centreline
  of the face it sits on (`point_on_face`), or else half the thicker wall from the corner.
- A face with no thickness that lies on another room's walled face (`collinear`, as a cupboard's
  open front) takes that wall's centreline.
- `rooms[]` keeps `name`, `area_id`, its ring of `nodes` (T-junction nodes included, so each pair
  is a wall), the `inner` floor polygon and its `area`.
- `openings[]` places each opening on its centreline wall: `wall`, the `from` node at the end
  nearer the opening's own corner, `offset` along the wall, then `width`, `height`, `sill`, `kind`,
  `swing` (relative to the room of `face`) and a `source` per field (`param:<name>` for a field
  read from a parameter).
- `outdoor[]` holds each outdoor room's `points` and `area`.

`floorplan solve` prints each face's evidence, with `-` for a face that only relations to other
faces fix.

Every solve reports its fit in `plan.json` under `solve.fit`. The cost is the sum of squared residuals
in sigmas; a solve that matches its evidence scores about 1 per degree of freedom. The sketch
hold on loose corners and the editor's drag pins are not evidence; the fit leaves them out.
- A solve fails its fit when the cost exceeds 3 per degree of freedom, or when a room's solved
  corners run anticlockwise (the room has folded over its own walls).
- A wrong reading, or a sketch far from the true plan, causes either failure.
- `floorplan solve` still writes `plan.json`. It prints the folded rooms and the worst evidence on
  stderr and exits 1.

`floorplan check` solves without the plan image's lengths. It classifies every face length,
parameter and opening field as measured, derived, assumed or missing at `complete_sigma`. It then
picks readings greedily, each with up to three alternatives. A survey whose full solve fails its
fit is incomplete. `render.py` needs numpy.

## WebAssembly

`packages/solver-wasm` exports `solve(measurementsJson)`, `check(measurementsJson)` and
`solvePinned(measurementsJson, pinsJson)`, all returning JSON text. A pin,
`{"corner": "<id>", "at": [x, y], "sigma": 0.0001}`, holds a corner at a point. Building needs `wasm-pack` (`cargo install wasm-pack`) and pnpm.

```
pnpm install
pnpm build      # wasm-pack into packages/solver-wasm/pkg, then type-checks and builds the editor and app
pnpm test       # the wasm smoke test against the native CLI on every example, to 1e-9, and the editor and app unit tests
```

In a browser, call `await init()` before `solve`; in Node, `initSync({module: bytes})`.

## Survey editor

```
pnpm dev ~/home/measurements.json          # http://localhost:5173, editing that file
pnpm dev ~/home/measurements.json --host   # the same, served to a phone on the LAN
```

The path is required; a relative one is taken from the repository root. A file that does not
exist yet opens as a blank survey. Drawing the first room creates the file with a floor, its
origin at the room's first corner, and assumed wall-thickness and ceiling-height parameters to
replace with readings.

The dev server serves `GET` and `PUT /api/measurements`. A `PUT` must send the `ETag` it last
read as `If-Match`, or `If-None-Match: *` to create the file; a stale one gets 409, and the page
offers to keep its own edits or take the file's. Writes go to a temporary file, then rename over
the original. Uploaded images go beside the measurements file, and reference paths are relative
to its directory. Edits that cannot reach the server wait in `localStorage`, kept per file, and
retry every 3 s.

- Under 700 px wide the page is the survey view: the next-reading list from `check()` and the
  plan. Tap a reading, type centimetres, press Enter; the item drops out once re-checked.
- On a desktop the toolbar adds rooms (click corners; close on the first or press Enter), splits
  faces and places openings. H, V, ∠, ∥, ≡ and =t constrain the selected faces at the basis and
  source set in the popover beside them. Click a constraint's glyph to edit or delete it.
- Dragging a corner pins it at the cursor and re-solves each frame. On release the sketch takes
  the drop point: a free corner stays, a constrained one springs back.
- Snapping takes the first target within 8 px (20 px on touch): corners, midpoints, face
  intersections, perpendicular foot, a face or its extension, angle (0°, 90°, each angle
  parameter), occupancy-map segments, grid. Alt or No snap turns it off. While drawing, each snap
  adds its constraint with `source: sketch` unless Auto-constrain is off; `check()` lists these as
  unverified.
- The grid is off, a plan grid whose spacing follows the zoom, or a grid aligned to a selected
  face. The status bar shows the spacing.
- Typed lengths are stored in metres as `source: tape`, dated when typed.
- Ctrl+Z undoes, Ctrl+Shift+Z or Ctrl+Y redoes, Esc cancels a drawing, Delete removes the
  selection.
- References: upload a plan image, click two points and type their distance to scale it, then
  pick its corners. With an occupancy map and a face selected, click two points to add a segment
  for that face.

The component takes `measurements` and fires `measurements-change` with the new document after
each edit. It does no network I/O; the host saves.

## Tests

```
cargo test --release
cargo run --release --example bench -- examples/tenement-flat/measurements.json   # solve time
```

- `tests/parity.rs` pins the original model (`tests/fixtures/parity/`) to the `plan.json` that
  `solver.py` wrote: vertices and alpha within 1e-6 m, edge sigmas within 1e-4.
- `tests/check.rs` runs `check()` on a synthetic two-room plan.
- `tests/validate.rs` changes one field of the parity model at a time: undefined ids, unknown
  fields, sources, floors, outdoor faces and scale anchors are rejected.
- `tests/fit.rs` mirrors and turns rooms in the parity model's sketch: a mirrored room is rejected,
  a turned room folds and fails the fit.
- `tests/pin.rs` holds a dragged corner with a pin, and splits a face to check that the new
  corner stays at its sketch rather than running along the face.
- `tests/ground_truth.rs` builds a three-room plan from wall centrelines and thicknesses and
  measures its inner faces. Exact readings recover every corner, thickness and the slant to 1e-6,
  starting from a sketch on the centrelines. Over 400 noisy surveys, every face length and
  parameter errs by a mean within 0.25 sigma and spreads 0.85 to 1.15 of the reported sigma.
  Exact readings also give the true centreline graph: every node and wall, the T-junction on
  the corridor wall and the stub where room B's west face steps.
- `tests/examples.rs` solves and checks every directory under `examples/`: each fits, and
  `plan.json` names every parameter and occupancy map under `solve`. The synthetic example's
  survey is complete.
- `tests/graph.rs` builds the graph of every floor of every example: every wall pair is one shared
  wall, no two nodes lie within 2 cm, every T-junction is split, every room edge is a wall, room
  areas equal the inner polygons, and openings keep their place along the wall. The flat's named
  junctions and its 14 wall pairs are pinned.
- `tests/no_names.rs` fails when a source file under a path in its `SCANNED` list (`crates/`,
  `render.py`, `packages/editor/src/`, `app/`) names a corner, face, room, parameter or reference
  id from any example. `tests/`, `test/`, fixture and build-output directories are exempt;
  `app/e2e/` is not.
- `crates/cli/tests/examples.rs` runs `floorplan solve`, `floorplan check` and `render.py` on every
  example, and checks that `solve` needs a path and writes `plan.json` beside it by default.

```
pnpm test                # Vitest: editor commands, snapping, store and dev-server API
pnpm e2e                 # Playwright against vite, on temporary copies of examples/
```

- `packages/editor/test/commands.test.ts` adds, removes and undoes dimensions, constraints,
  openings, rooms and references on every example, solving after each edit. It takes ids from
  each document, never by name.
- `packages/editor/test/snap.test.ts` hits each snap target, the priority order and angle snap at
  a parameter's angle, and checks the constraints a drawing infers with Auto-constrain on and off.
- `packages/editor/test/maps.test.ts` adds two occupancy maps to each example, each seeing the
  walls through a different similarity, and checks the solve fits each map its own transform.
- `app/test/` covers saving: If-Match, 409 on a stale hash, atomic writes, the offline retry and
  the localStorage draft.
- `app/e2e/editor.spec.ts`, on `examples/tenement-flat`, drags a free corner and a taped one, draws
  a room with angle snap,
  enters a reading from the list, reloads, scales a plan image and picks a corner on it, then runs
  `floorplan check` on the saved file. It writes `docs/screenshots/`. Run
  `npx playwright install chromium` in `app/` once first.
- `app/e2e/new-survey.spec.ts` opens a path with no file, draws the first room, checks the file it
  creates with `floorplan check`, reloads, and enters a reading on a phone.
- `app/e2e/maps.spec.ts`, on `examples/three-room`, adds two occupancy maps and checks that each
  underlay and its segments are drawn through that map's own fitted transform.

## Licence

Licensed under either of the [Apache License 2.0](LICENSE-APACHE) or the
[MIT licence](LICENSE-MIT), at your option.

Unless you state otherwise, any contribution you submit for inclusion in this work is dual
licensed as above, without additional terms or conditions.
