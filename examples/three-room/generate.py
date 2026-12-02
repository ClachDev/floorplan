"""Writes this directory's measurements.json from a centreline model, so every reading agrees with
the model exactly: `python3 examples/three-room/generate.py examples/three-room/measurements.json`."""
import json, sys

T = {"wall_outer": 0.30, "wall_inner": 0.10, "wall_spine": 0.15}
# centrelines: outer walls at x=0, x=7, y=0, y=6; the partition at x=4 down to the spine at y=4
o, i, s = T["wall_outer"] / 2, T["wall_inner"] / 2, T["wall_spine"] / 2
box = {
    "lounge": (0 + o, 4 - i, 0 + o, 4 - s),
    "study": (4 + i, 7 - o, 0 + o, 4 - s),
    "passage": (0 + o, 7 - o, 4 + s, 6 - o),
}
shift = (o, o)
prefix = {"lounge": "lg", "study": "sd", "passage": "ps"}
corner, rooms, faces = {}, {}, {}
names = {"lounge": "Lounge", "study": "Study", "passage": "Passage"}
area = {"lounge": "lounge", "study": "study", "passage": None}
thick = {
    "lounge": {"n": "wall_outer", "e": "wall_inner", "s": "wall_spine", "w": "wall_outer"},
    "study": {"n": "wall_outer", "e": "wall_outer", "s": "wall_spine", "w": "wall_inner"},
    "passage": {"n": "wall_spine", "e": "wall_outer", "s": "wall_outer", "w": "wall_outer"},
}
for r, (x0, x1, y0, y1) in box.items():
    p = prefix[r]
    c = {"nw": (x0, y0), "ne": (x1, y0), "se": (x1, y1), "sw": (x0, y1)}
    ids = []
    for k, (x, y) in c.items():
        corner[f"{p}_{k}"] = (round(x - shift[0], 6), round(y - shift[1], 6))
        ids.append(f"{p}_{k}")
    rooms[r] = {"name": names[r], "floor": "ground", "kind": "indoor", "area_id": area[r], "corners": ids}
    for side, (a, b) in {"n": ("nw", "ne"), "e": ("ne", "se"), "s": ("se", "sw"), "w": ("sw", "nw")}.items():
        t = thick[r][side]
        kind = "exterior" if t == "wall_outer" else "interior"
        faces[f"{p}_{side}"] = {"from": f"{p}_{a}", "to": f"{p}_{b}", "room": r, "thickness": t, "kind": kind}

nudge = [(0.03, -0.02), (-0.02, 0.025), (0.015, 0.03), (-0.03, -0.01)]
sketch = {k: [round(v[0] + nudge[n % 4][0], 3), round(v[1] + nudge[n % 4][1], 3)] for n, (k, v) in enumerate(corner.items())}

def length(f):
    a, b = corner[faces[f]["from"]], corner[faces[f]["to"]]
    return round(abs(a[0] - b[0]) + abs(a[1] - b[1]), 4)

constraints = []
for f in faces:
    kind = "horizontal" if f[-1] in "ns" else "vertical"
    constraints.append({"kind": kind, "face": f, "basis": "observed", "source": "site"})
for pair, t in [(["lg_e", "sd_w"], "wall_inner"), (["lg_s", "ps_n"], "wall_spine"), (["sd_s", "ps_n"], "wall_spine")]:
    constraints.append({"kind": "parallel_offset", "faces": pair, "thickness": t, "basis": "observed", "source": "site"})
for pair in [["lg_n", "sd_n"], ["lg_w", "ps_w"], ["sd_e", "ps_e"]]:
    constraints.append({"kind": "collinear", "faces": pair, "basis": "observed", "source": "site"})

m = {
    "units": "m",
    "settings": {"complete_sigma": 0.05, "sigma": {"direction": 0.002, "offset": 0.005, "tape": 0.01}},
    "sources": {
        "tape": {"kind": "tape", "date": "2026-12-02", "note": "synthetic readings, exact to the model"},
        "site": {"kind": "site", "note": "square walls, seen on site"},
    },
    "parameters": {
        "wall_outer": {"prior": T["wall_outer"], "sigma": 0.005, "source": "tape", "note": "taped at the window reveal"},
        "wall_inner": {"prior": T["wall_inner"], "sigma": 0.005, "source": "tape", "note": "taped at the lounge/study doorway"},
        "wall_spine": {"prior": T["wall_spine"], "sigma": 0.005, "source": "tape", "note": "taped at the lounge door reveal"},
        "room_height": {"prior": 2.5, "sigma": 0.005, "source": "tape"},
    },
    "floors": {"ground": {"name": "Ground floor", "elevation": 0, "height": "room_height", "origin": {"corner": "lg_nw"}}},
    "sketch": sketch,
    "rooms": rooms,
    "faces": faces,
    "constraints": constraints,
    "dimensions": [{"kind": "length", "face": f, "value": length(f), "sigma": 0.01, "source": "tape"} for f in faces],
    "openings": [
        {"id": "lounge.window", "face": "lg_n", "from": "lg_nw", "kind": "window",
         "offset": {"value": 1.0, "source": "tape"}, "width": {"value": 1.5, "source": "tape"},
         "height": {"value": 1.2, "source": "tape"}, "sill": {"value": 0.9, "source": "tape"}},
        {"id": "lounge.door", "face": "ps_n", "from": "ps_nw", "kind": "door",
         "offset": {"value": 1.2, "source": "tape"}, "width": {"value": 0.8, "source": "tape"},
         "height": {"value": 2.0, "source": "tape"}, "swing": {"value": "in", "source": "site"}},
    ],
}
json.dump(m, open(sys.argv[1], "w"), indent=2)
open(sys.argv[1], "a").write("\n")
