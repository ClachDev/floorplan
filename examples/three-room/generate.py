"""Writes this directory's measurements.json from known nodes and wall thicknesses, so every
reading agrees with the model exactly:

    python3 examples/three-room/generate.py examples/three-room/measurements.json

A lounge and a study side by side, a passage along their south side. The partition between lounge
and study ends on the spine wall, which splits there into two walls held collinear."""
import json, math, sys

T = {"outer_wall": 0.30, "inner_wall": 0.10, "spine_wall": 0.15}
NODES = {
    "corner_nw": (0.0, 0.0), "top_mid": (4.0, 0.0), "corner_ne": (7.0, 0.0),
    "spine_e": (7.0, -4.0), "corner_se": (7.0, -6.0), "corner_sw": (0.0, -6.0),
    "spine_w": (0.0, -4.0), "spine_mid": (4.0, -4.0),
}
WALLS = {
    "lounge_north": ("corner_nw", "top_mid", "outer_wall"),
    "study_north": ("top_mid", "corner_ne", "outer_wall"),
    "study_east": ("corner_ne", "spine_e", "outer_wall"),
    "passage_east": ("spine_e", "corner_se", "outer_wall"),
    "passage_south": ("corner_se", "corner_sw", "outer_wall"),
    "passage_west": ("corner_sw", "spine_w", "outer_wall"),
    "lounge_west": ("spine_w", "corner_nw", "outer_wall"),
    "lounge_study": ("top_mid", "spine_mid", "inner_wall"),
    "lounge_passage": ("spine_w", "spine_mid", "spine_wall"),
    "study_passage": ("spine_mid", "spine_e", "spine_wall"),
}
ROOMS = {
    "lounge": ("Lounge", ["corner_nw", "top_mid", "spine_mid", "spine_w"]),
    "study": ("Study", ["top_mid", "corner_ne", "spine_e", "spine_mid"]),
    "passage": ("Passage", ["spine_w", "spine_mid", "spine_e", "corner_se", "corner_sw"]),
}


def wall_between(a, b):
    return next(w for w, (p, q, _) in WALLS.items() if {p, q} == {a, b})


def area2(points):
    return sum(p[0] * q[1] - q[0] * p[1] for p, q in zip(points, points[1:] + points[:1]))


def corner(room, node):
    """Where the room-side faces of the room's two walls at the node meet; the node projected onto
    the faces where the walls are in line."""
    loop = ROOMS[room][1]
    turn = 1 if area2([NODES[n] for n in loop]) > 0 else -1
    k = loop.index(node)
    normals = []
    for a, b in [(loop[k - 1], node), (node, loop[(k + 1) % len(loop)])]:
        (x0, y0), (x1, y1) = NODES[a], NODES[b]
        length = math.hypot(x1 - x0, y1 - y0)
        normal = (-(y1 - y0) / length * turn, (x1 - x0) / length * turn)
        normals.append((normal, T[WALLS[wall_between(a, b)][2]] / 2))
    ((ax, ay), ha), ((bx, by), hb) = normals
    x, y = NODES[node]
    det = ax * by - ay * bx
    if abs(det) < 1e-12:
        return (x + ax * ha, y + ay * ha)
    return (x + (ha * by - hb * ay) / det, y + (hb * ax - ha * bx) / det)


def tape(room, a, b):
    (x0, y0), (x1, y1) = corner(room, a), corner(room, b)
    return {"from": {"room": room, "node": a}, "to": {"room": room, "node": b},
            "value": round(math.hypot(x1 - x0, y1 - y0), 6), "source": "tape"}


nudge = [(0.03, -0.02), (-0.02, 0.025), (0.015, 0.03), (-0.03, -0.01)]
nodes = {n: {"at": [0, 0] if n == "corner_nw" else [round(x + nudge[i % 4][0], 3), round(y + nudge[i % 4][1], 3)]}
         for i, (n, (x, y)) in enumerate(NODES.items())}
walls = {}
for w, (a, b, t) in WALLS.items():
    walls[w] = {"nodes": [a, b], "thickness": t}
    if sum(wall_between(p, q) == w for _, loop in ROOMS.values() for p, q in zip(loop, loop[1:] + loop[:1])) == 1:
        walls[w]["beyond"] = "outside"

site = lambda kind, **k: {"kind": kind, **k, "source": "site"}
constraints = [
    site("horizontal", wall="lounge_north"), site("collinear", walls=["lounge_north", "study_north"]),
    site("vertical", wall="study_east"), site("collinear", walls=["study_east", "passage_east"]),
    site("horizontal", wall="passage_south"),
    site("vertical", wall="lounge_west"), site("collinear", walls=["lounge_west", "passage_west"]),
    site("vertical", wall="lounge_study"),
    site("horizontal", wall="lounge_passage"), site("collinear", walls=["lounge_passage", "study_passage"]),
]
dimensions = {
    "lounge_n": tape("lounge", "corner_nw", "top_mid"),
    "lounge_e": tape("lounge", "top_mid", "spine_mid"),
    "lounge_s": tape("lounge", "spine_mid", "spine_w"),
    "lounge_w": tape("lounge", "spine_w", "corner_nw"),
    "study_n": tape("study", "top_mid", "corner_ne"),
    "study_e": tape("study", "corner_ne", "spine_e"),
    "study_s": tape("study", "spine_e", "spine_mid"),
    "study_w": tape("study", "spine_mid", "top_mid"),
    "passage_n": tape("passage", "spine_w", "spine_e"),
    "passage_e": tape("passage", "spine_e", "corner_se"),
    "passage_s": tape("passage", "corner_se", "corner_sw"),
    "passage_w": tape("passage", "corner_sw", "spine_w"),
}
taped = lambda v: {"value": v, "source": "tape"}
m = {
    "name": "Three-room home",
    "origin": "corner_nw",
    "settings": {"complete_sigma": 0.05, "constraint_sigma": 0.002},
    "sources": {
        "tape": {"kind": "tape", "date": "2026-12-02", "sigma": 0.01, "note": "synthetic readings, exact to the model"},
        "site": {"kind": "site", "note": "square walls, seen on site"},
    },
    "parameters": {
        "outer_wall": {"value": T["outer_wall"], "sigma": 0.005, "source": "tape", "note": "taped at the window reveal"},
        "inner_wall": {"value": T["inner_wall"], "sigma": 0.005, "source": "tape", "note": "taped at the lounge/study doorway"},
        "spine_wall": {"value": T["spine_wall"], "sigma": 0.005, "source": "tape", "note": "taped at the lounge door reveal"},
        "storey_height": {"value": 2.5, "sigma": 0.005, "source": "tape"},
    },
    "floors": {"ground": {
        "name": "Ground floor", "elevation": 0, "height": "storey_height",
        "nodes": nodes,
        "walls": walls,
        "rooms": {r: {"name": name, "kind": "indoor", **({"area_id": r} if r != "passage" else {}), "nodes": loop}
                  for r, (name, loop) in ROOMS.items()},
        "openings": {
            "lounge_window": {
                "wall": "lounge_north", "kind": "window", "from": {"room": "lounge", "node": "corner_nw"},
                "offset": taped(1.0), "width": taped(1.5), "height": taped(1.2), "sill": taped(0.9)},
            "lounge_door": {
                "wall": "lounge_passage", "kind": "door", "from": {"room": "lounge", "node": "spine_w"},
                "offset": taped(1.2), "width": taped(0.8), "height": taped(2.0),
                "leaves": 1, "motion": "hinged", "into": "lounge", "hinge": "spine_w"},
        },
    }},
    "constraints": constraints,
    "dimensions": dimensions,
}
with open(sys.argv[1], "w") as f:
    json.dump(m, f, indent=2)
    f.write("\n")
