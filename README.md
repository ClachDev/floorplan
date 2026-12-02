# Floor plan

A floor plan of the flat solved from measurements rather than drawn.

- `solver.py` holds the model: room corners as unknowns, walls as edges with a
  direction class (level, square, on the shared slant, or square to it), taped
  lengths, wall thicknesses between paired faces, lidar wall lines, and lengths
  scaled off the 2020 home-report plan as weak priors. Levenberg-Marquardt in
  numpy; prints residuals and the posterior uncertainty of every edge, writes
  `out/plan.json`.
- `render.py` draws `out/plan.html`: the plan at wall thickness, an overlay on
  the lidar map, and tables of walls, areas and external masonry.
- `lidar_lines.py` fits straight segments to `data/lidar/map_raw.png`; the
  segments used are listed in `solver.LIDAR`.
- `data/survey.json` is the tape survey as saved from the phone form.
- `data/plan_2020_markup.jpg` is the home-report plan marked up with the
  right angles and the shared slant.

```
python3 solver.py && python3 render.py
```

Needs numpy and ImageMagick's `convert`.

## Licence

Licensed under either of the [Apache License 2.0](LICENSE-APACHE) or the
[MIT licence](LICENSE-MIT), at your option.

Unless you state otherwise, any contribution you submit for inclusion in this work is dual
licensed as above, without additional terms or conditions.
