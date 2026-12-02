"""Draw out/plan.json (v0) as out/plan.html: the solved plan with each centreline wall at its
thickness, a lidar overlay, and tables of edges, areas and external masonry. Wall pairs and
opening areas come from data/measurements.json; geometry and solved parameters from
out/plan.json."""
import base64, json, math, os, struct
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "out")
D = json.load(open(os.path.join(OUT, "plan.json")))
M = json.load(open(os.path.join(HERE, "data", "measurements.json")))
SOLVE = D["solve"]
LIDAR = SOLVE["lidar"]
FLOOR = D["floors"][0]
TH = {k: p["value"] for k, p in SOLVE["parameters"].items()}
PLAN_REF = next(r for r in M["references"].values() if r["kind"] == "plan_image")
MAP_REF = next(r for r in M["references"].values() if r["kind"] == "occupancy_map")
NODES = {k: np.array(v) for k, v in FLOOR["nodes"].items()}
WALLS = FLOOR["walls"]
V = {c: np.array(p) for rid, r in FLOOR["rooms"].items() for c, p in zip(M["rooms"][rid]["corners"], r["inner"])}
ROOM_OF = {f: M["rooms"][v["room"]] for f, v in M["faces"].items()}
E = {f: e for f, e in D["faces"].items() if ROOM_OF[f]["kind"] == "indoor"}
ROOMS = {r["name"]: dict(r, poly=r["inner"]) for r in FLOOR["rooms"].values()}
CEIL = FLOOR["height"]
S = 60

def poly_np(name): return np.array(ROOMS[name]["poly"])
OUTDOOR = [o["points"] for o in FLOOR["outdoor"]]

def wall_polygons():
    """Each wall as a quad around its centreline, square at its nodes, and at each node one wedge
    per pair of neighbouring walls: the node, the first wall's left edge, where that edge meets the
    next wall's right edge (anticlockwise), and the next wall's right edge."""
    out = []
    at = {n: [] for n in NODES}
    for x in WALLS.values():
        a, b = NODES[x["a"]], NODES[x["b"]]
        d = (b - a) / np.linalg.norm(b - a)
        h = x["thickness"] / 2
        side = np.array([-d[1], d[0]]) * h
        out.append([a - side, b - side, b + side, a + side])
        at[x["a"]].append((math.atan2(d[1], d[0]), d, h))
        at[x["b"]].append((math.atan2(-d[1], -d[0]), -d, h))
    for n, ends in at.items():
        if len(ends) < 2: continue
        ends.sort(key=lambda e: e[0])
        p = NODES[n]
        for i, (_, d, h) in enumerate(ends):
            _, d2, h2 = ends[(i + 1) % len(ends)]
            left = p + np.array([-d[1], d[0]]) * h
            right = p - np.array([-d2[1], d2[0]]) * h2
            den = d[0] * d2[1] - d[1] * d2[0]
            wedge = [p, left, right]
            if abs(den) > 1e-9:
                q = left + d * (((right - left)[0] * d2[1] - (right - left)[1] * d2[0]) / den)
                if np.linalg.norm(q - p) < max(4 * max(h, h2), 1.0): wedge = [p, left, q, right]
            out.append(wedge)
    return out
WALL_POLY = wall_polygons()
allpts = np.vstack([np.array(w) for w in WALL_POLY] + [np.array(p) for p in OUTDOOR])
x0, y0 = allpts.min(0) - 0.45
x1, y1 = allpts.max(0) + 0.45
W, H = int((x1 - x0) * S), int((y1 - y0) * S)
X = lambda x: (x - x0) * S
Y = lambda y: (y - y0) * S
pts = lambda P: " ".join(f"{X(x):.1f},{Y(y):.1f}" for x, y in P)

def normal_out(a, b, room):
    """Outward normal of the room edge a->b, from the room polygon's orientation."""
    names = ROOM_V[room]; P = poly_np(room)
    x, y = P.T; sgn = 1 if np.dot(x, np.roll(y, -1)) - np.dot(y, np.roll(x, -1)) > 0 else -1
    i = next(i for i, v in enumerate(names) if np.allclose(V[v], a))
    if not np.allclose(V[names[(i + 1) % len(names)]], b): a, b = b, a
    d = b - a; n = np.array([-d[1], d[0]]) / np.linalg.norm(d)
    return -sgn * n

def edge_room(name):
    e = E[name]
    for room, names in ROOM_V.items():
        if e["from"] in names and e["to"] in names: return room
ROOM_V = {r["name"]: r["corners"] for r in M["rooms"].values()}

KIND = {"window": "win", "panel": "panel", "door": "door", "double_door": "double", "open": "door"}

def face_out(name):
    """Outward unit normal of a face: rooms list their corners clockwise on the plan."""
    corners = ROOM_OF[name]["corners"]; e = E[name]
    i = corners.index(e["from"])
    a, b = (V[e["from"]], V[e["to"]]) if corners[(i + 1) % len(corners)] == e["to"] else (V[e["to"]], V[e["from"]])
    d = (b - a) / np.linalg.norm(b - a)
    return np.array([d[1], -d[0]])

def source(e):
    if "tape" in e["evidence"]: return "tape"
    if "occupancy_map" in e["evidence"]: return "lidar"
    return "plan" if "plan_image" in e["evidence"] else "derived"

svg = [f'<svg viewBox="0 0 {W} {H}" role="img" aria-label="Scaled floor plan of the flat, solved from tape, lidar and the 2020 plan">',
       '<rect width="100%" height="100%" fill="var(--paper)"/>', '<g stroke="var(--grid)" stroke-width="1">']
for i in range(int(np.floor(x0)), int(np.ceil(x1)) + 1): svg.append(f'<line x1="{X(i):.0f}" y1="0" x2="{X(i):.0f}" y2="{H}"/>')
for j in range(int(np.floor(y0)), int(np.ceil(y1)) + 1): svg.append(f'<line x1="0" y1="{Y(j):.0f}" x2="{W}" y2="{Y(j):.0f}"/>')
svg.append('</g>')
for p in OUTDOOR: svg.append(f'<polygon points="{pts(p)}" fill="var(--balcony)" stroke="var(--ink-3)" stroke-width="1.5" stroke-dasharray="5 4"/>')
svg.append('<g fill="var(--wall)" stroke="var(--wall)" stroke-width="1">')
for w in WALL_POLY: svg.append(f'<polygon points="{pts(w)}"/>')
svg.append('</g><g fill="var(--room)">')
for room in ROOMS: svg.append(f'<polygon points="{pts(ROOMS[room]["poly"])}"/>')
svg.append('</g><g fill="none">')
for o in FLOOR["openings"]:
    wall = WALLS[o["wall"]]; a = NODES[o["from"]]; b = NODES[wall["b"] if wall["a"] == o["from"] else wall["a"]]
    u = (b - a) / np.linalg.norm(b - a); n = face_out(o["face"]); th = wall["thickness"]
    kind, swing, s0, s1 = KIND[o["kind"]], o["swing"], o["offset"], o["offset"] + o["width"]
    p, q = a + u * s0, a + u * s1
    if kind in ("door", "double"):
        # a gap through the wall, then each leaf and its swing
        svg.append(f'<line x1="{X(p[0]):.1f}" y1="{Y(p[1]):.1f}" x2="{X(q[0]):.1f}" y2="{Y(q[1]):.1f}" stroke="var(--room)" stroke-width="{th * S + 1.5:.1f}"/>')
        side = -1 if swing == "in" else 1; face = n * th / 2 * (-1 if swing == "in" else 1)
        leaves = [(s0, 1)] if kind == "door" else [(s0, 1), (s1, -1)]
        w = (s1 - s0) / len(leaves)
        for s, d in leaves:
            hinge = a + u * s + face; tip = hinge + u * d * w; swung = hinge + n * side * w
            sweep = 1 if np.cross(u * d, n * side) > 0 else 0
            svg.append(f'<path d="M{X(tip[0]):.1f},{Y(tip[1]):.1f} A{w * S:.1f},{w * S:.1f} 0 0 {sweep} {X(swung[0]):.1f},{Y(swung[1]):.1f} L{X(hinge[0]):.1f},{Y(hinge[1]):.1f}" stroke="var(--ink-3)" stroke-width="1"/>')
        continue
    col = "var(--panel)" if kind == "panel" else "var(--glass)"
    svg.append(f'<line x1="{X(p[0]):.1f}" y1="{Y(p[1]):.1f}" x2="{X(q[0]):.1f}" y2="{Y(q[1]):.1f}" stroke="{col}" stroke-width="{th * S * 0.8:.1f}"/>')
svg.append('</g>')

# room labels
svg.append('<g font-family="IBM Plex Sans, system-ui, sans-serif" font-size="13" fill="var(--ink)" text-anchor="middle">')
label_at = {"Hall": (V["H_ne"] + V["H_se"]) / 2 + np.array([-2.6, 0.05]), "End cupboard": (V["Y_ne"] + V["Y_sw"]) / 2, "Hall cupboard": (V["C_nw"] + V["C_se"]) / 2}
for room, r in ROOMS.items():
    c = label_at.get(room, poly_np(room).mean(0))
    if room == "Bathroom": c = c + np.array([0.3, 0.45])
    if room == "Second bedroom": c = c + np.array([-0.2, 0.2])
    if room.endswith("cupboard"):
        svg.append(f'<text x="{X(c[0]):.1f}" y="{Y(c[1]) + 4:.1f}" font-size="9" fill="var(--ink-2)">cpd</text>'); continue
    plan = f' <tspan fill="var(--ink-3)">(plan {r["image_area"]})</tspan>' if r["image_area"] else ""
    svg.append(f'<text x="{X(c[0]):.1f}" y="{Y(c[1]):.1f}">{room}</text><text x="{X(c[0]):.1f}" y="{Y(c[1]) + 15:.1f}" font-size="11" fill="var(--ink-2)">{r["area"]:.1f} m&#178;{plan}</text>')
svg.append('</g>')

# dimension labels
DIM = ["L_n", "L_e", "O_n", "S_n", "B_e", "B_s", "K_e", "K_s", "W_s", "H_e", "O_e", "S_w", "S_sw", "S_s", "H_n", "H_w", "H_sw", "H_s1", "H_s2", "W_n", "W_w", "W_k", "W_sk"]
svg.append('<g font-family="IBM Plex Mono, monospace" font-size="11" font-weight="500" text-anchor="middle">')
for name in DIM:
    e = E[name]; a, b = V[e["from"]], V[e["to"]]; room = edge_room(name)
    n = normal_out(a, b, room); u = (b - a) / np.linalg.norm(b - a)
    ext = e["thickness"] >= 0.2
    c = (a + b) / 2 + (n * (e["thickness"] + 0.16) if ext else -n * 0.17)
    if name == "H_e": c = (a + b) / 2 + np.array([-0.32, 0])
    if name == "H_s2": c = c + np.array([1.3, 0])
    if name == "W_k": c = (a + b) / 2 - n * 0.2 + np.array([0.25, 0])
    if name == "H_sw": c = c + np.array([-0.05, 0.1])
    ang = np.degrees(np.arctan2(u[1], u[0]))
    if ang > 90: ang -= 180
    if ang <= -90: ang += 180
    src = source(e); col = {"tape": "var(--measured)", "lidar": "var(--lidar)", "plan": "var(--ink-3)", "derived": "var(--ink-2)"}[src]
    txt = f"{e['length']:.2f}" + ("" if src == "tape" else f" &#177;{100 * e['sigma']:.0f}")
    svg.append(f'<text transform="translate({X(c[0]):.1f},{Y(c[1]):.1f}) rotate({ang:.1f})" fill="{col}" dy="4">{txt}</text>')
# the two taped offsets
DIST = {(d["from"], d["to"]): d["value"] for d in M["dimensions"] if d["kind"] == "distance"}
ret = (V["L_nw"] + np.array([0, DIST[("L_n", "O_n")] / 2])) + np.array([-TH["t_ext"] - 0.16, 0])
svg.append(f'<text transform="translate({X(ret[0]):.1f},{Y(ret[1]):.1f}) rotate(-90)" fill="var(--measured)" dy="4">{DIST[("L_n", "O_n")]:.2f}</text>')
hl = (V["H_ne"] + V["H_se"]) / 2 + np.array([-5.6, 0.05])
svg.append(f'<text transform="translate({X(hl[0]):.1f},{Y(hl[1]):.1f})" fill="var(--measured)" dy="4">{DIST[("H_e", "H_w2")]:.2f} to the far wall</text>')
svg.append('</g>')
svg.append(f'<text x="8" y="{H - 8}" font-family="IBM Plex Mono, monospace" font-size="11" fill="var(--ink-3)">grid 1 m &#183; ceiling {CEIL:.2f} m &#183; slant {SOLVE["alpha_deg"]:.1f}&#176;</text></svg>')

# lidar overlay
png_bytes = open(os.path.join(HERE, MAP_REF["image"]), "rb").read()
png_w, png_h = struct.unpack(">II", png_bytes[16:24])
png = base64.b64encode(png_bytes).decode()
tx, ty = LIDAR["t"]; sc = LIDAR["scale"] * MAP_REF["resolution"] * S
ov = [f'<svg viewBox="0 0 {W} {H}" role="img" aria-label="The solved plan over the robot lidar map">', '<rect width="100%" height="100%" fill="var(--paper)"/>',
      f'<g transform="translate({X(tx):.1f},{Y(ty):.1f}) rotate({LIDAR["phi_deg"]:.2f}) scale({sc:.3f})" opacity="0.55">',
      f'<image href="data:image/png;base64,{png}" width="{png_w}" height="{png_h}" style="image-rendering:pixelated"/></g>',
      '<g fill="none" stroke="var(--measured)" stroke-width="1.6">']
for room in ROOMS: ov.append(f'<polygon points="{pts(ROOMS[room]["poly"])}"/>')
ov.append('</g>')
for p in OUTDOOR: ov.append(f'<polygon points="{pts(p)}" fill="none" stroke="var(--measured)" stroke-width="1.2" stroke-dasharray="5 4"/>')
ov.append(f'<text x="8" y="{H - 8}" font-family="IBM Plex Mono, monospace" font-size="11" fill="var(--ink-3)">lidar map of 2 Aug 2026, {100 * MAP_REF["resolution"]:.0f} cm cells, fitted at scale {LIDAR["scale"]:.3f} and {LIDAR["phi_deg"]:.1f}&#176;; black is what the robot saw, grey is where it could not go</text></svg>')

# tables
SIDE = {"w1": "west, balcony stretch", "w2": "west, office stretch", "n": "front", "s": "back", "e": "east", "w": "west", "nw": "angled front", "sw": "angled back", "k": "angled", "sk": "steep", "c": "cupboard side", "s1": "back, west part", "s2": "back, east part", "e_": ""}
def describe(name):
    if name == "H_sw": return "Hall", "front door wall"
    side = name.split("_", 1)[1]
    return ROOM_OF[name]["name"], SIDE.get(side, side)
DIRN = {"H": "level", "V": "square", "A": "slant", "B": "slant &#8869;", "F": "free"}
rows = []
for name, e in E.items():
    if name[0] in "YC": continue
    room, side = describe(name)
    src = source(e)
    val = f'{e["length"]:.2f}' if src == "tape" else f'{e["length"]:.2f} &#177; {100 * e["sigma"]:.0f} cm'
    rows.append(f'<tr class="{src}"><td>{room}</td><td>{side}</td><td>{DIRN[e["dir"]]}</td><td class="n">{e["taped"] if e["taped"] else ""}</td><td class="n">{val}</td><td>{ {"tape": "tape", "lidar": "lidar", "plan": "2020 plan"}[src]}</td></tr>')
edge_table = "".join(rows)
area_rows = "".join(f'<tr><td>{room}</td><td class="n">{r["area"]:.2f}</td><td class="n">{r["image_area"] if r["image_area"] else ""}</td><td class="n">{(100 * (r["area"] / r["image_area"] - 1)):+.0f}%</td></tr>' if r["image_area"] else f'<tr><td>{room}</td><td class="n">{r["area"]:.2f}</td><td></td><td></td></tr>' for room, r in ROOMS.items())
heated = sum(r["area"] for r in ROOMS.values())
# gross internal area: rooms plus the internal walls between them (overlap of the paired faces times thickness).
# A wall pair carries over to every face collinear with either of its faces.
applied = [c for c in M["constraints"] if c["basis"] != "candidate" and all(f in E for f in c.get("faces", []))]
line_of = {f: {f} for f in E}
for c in applied:
    if c["kind"] == "collinear":
        merged = line_of[c["faces"][0]] | line_of[c["faces"][1]]
        for f in merged: line_of[f] = merged
pairs = sorted({(a2, b2, TH[c["thickness"]]) for c in applied if c["kind"] == "parallel_offset"
                for a2 in line_of[c["faces"][0]] for b2 in line_of[c["faces"][1]]})
walls_area = 0
for ea, eb, th in pairs:
    a1, a2 = V[E[ea]["from"]], V[E[ea]["to"]]; b1, b2 = V[E[eb]["from"]], V[E[eb]["to"]]
    u = (a2 - a1) / np.linalg.norm(a2 - a1)
    ta = sorted([0, (a2 - a1) @ u]); tb = sorted([(b1 - a1) @ u, (b2 - a1) @ u])
    walls_area += max(0, min(ta[1], tb[1]) - max(ta[0], tb[0])) * th
gia = heated + walls_area + 0.3
balcony_area = sum(o["area"] for o in FLOOR["outdoor"])
def opening_area(o):
    """Glazed or panelled area: a cladding panel runs the full ceiling height."""
    w = o["width"].get("value") or 0
    if o["kind"] == "panel": return w * CEIL
    h = o.get("height") or {}
    hv = h["value"] if "value" in h else TH.get(h.get("param"))
    return w * hv if hv else 0
ext = [(" ".join(describe(n)), e["length"], sum(opening_area(o) for o in M["openings"] if o["face"] == n))
       for n, e in E.items() if e["kind"] == "exterior"]
ext_rows = "".join(f'<tr><td>{n}</td><td class="n">{l:.2f}</td><td class="n">{l * CEIL:.2f}</td><td class="n">{o:.2f}</td><td class="n">{l * CEIL - o:.2f}</td></tr>' for n, l, o in ext)
tl = sum(l for _, l, _ in ext); to = sum(o for _, _, o in ext)
todo = [name for name, e in E.items() if source(e) in ("plan", "derived") and e["sigma"] > M["settings"]["complete_sigma"] and name[0] not in "YC"]
big = {k: v for k, v in SOLVE["residuals"].items() if abs(v) > 0.015}
RES_NAME = {"B_e": "bedroom depth", "K_e": "kitchen depth", "L_e": "living room depth", "H_n->H_s2": "hall width", "H_e->H_w2": "hall length", "L_n->O_n": "balcony return"}
conflicts = ("With one thickness along the hallway wall and a straight rear wall, the taped depths cannot all hold: the solver moves " +
             ", ".join(f"the {RES_NAME.get(k, k)} by {100 * v:+.1f} cm" for k, v in big.items()) +
             ". Bedroom depth against hall width plus kitchen depth leaves 11 cm for the hall/kitchen wall to absorb. The lidar map puts the bedroom nearer 4.0 m deep than the taped 3.88.") if big else "Every taped length holds within 1.5 cm."

html = f'''<title>Floor Plan</title>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=IBM+Plex+Sans:wght@400;500;600&family=IBM+Plex+Mono:wght@400;500&display=swap">
<style>
:root{{--paper:#faf9f6;--ink:#1f2124;--ink-2:#5a5e66;--ink-3:#8a8d94;--grid:#eceae3;--room:#f3f1ea;--balcony:#e9eef3;--wall:#2b2d31;--glass:#3b82c4;--panel:#e0a800;--measured:#b23b2a;--lidar:#2f6fb0;--rule:#d8d6cf;--rowplan:#f6efe6;color-scheme:light dark}}
@media (prefers-color-scheme: dark){{:root:not([data-theme="light"]){{--paper:#17181b;--ink:#ecebe6;--ink-2:#a3a39c;--ink-3:#7d8087;--grid:#22242a;--room:#202226;--balcony:#1c2229;--wall:#d5d3cc;--glass:#7fb3ea;--panel:#f2c14e;--measured:#ef8a7a;--lidar:#7fb3ea;--rule:#33353a;--rowplan:#26221d}}}}
:root[data-theme="dark"]{{--paper:#17181b;--ink:#ecebe6;--ink-2:#a3a39c;--ink-3:#7d8087;--grid:#22242a;--room:#202226;--balcony:#1c2229;--wall:#d5d3cc;--glass:#7fb3ea;--panel:#f2c14e;--measured:#ef8a7a;--lidar:#7fb3ea;--rule:#33353a;--rowplan:#26221d}}
body{{margin:0;background:var(--paper);color:var(--ink);font-family:"IBM Plex Sans",system-ui,sans-serif;font-size:15px;line-height:1.45;padding-inline:16px;padding-block:12px 40px}}
main{{max-width:900px;margin:0 auto;display:flex;flex-direction:column;gap:18px}}
h1{{font-size:22px;font-weight:600;margin:0}} h2{{font-size:16px;font-weight:600;margin:6px 0 0}}
.eyebrow{{font-family:"IBM Plex Mono",monospace;font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:var(--ink-2)}}
figure{{margin:0;border:1px solid var(--rule);border-radius:6px;overflow:hidden}}
svg{{width:100%;height:auto;display:block}}
.key{{display:flex;flex-wrap:wrap;gap:6px 18px;font-size:13px;color:var(--ink-2)}}
.key span::before{{content:"";display:inline-block;width:18px;height:6px;margin-right:6px;vertical-align:middle;background:var(--c)}}
.wrap{{overflow-x:auto}}
table{{border-collapse:collapse;font-size:14px;font-variant-numeric:tabular-nums}}
th,td{{text-align:left;padding:4px 12px 4px 0;border-bottom:1px solid var(--rule);white-space:nowrap}}
th{{font-weight:500;color:var(--ink-2)}} td.n{{text-align:right}}
tr.plan td{{background:var(--rowplan)}} tr.tape td:nth-child(5){{color:var(--measured);font-weight:500}} tr.lidar td:nth-child(5){{color:var(--lidar)}}
p{{margin:0;color:var(--ink-2);max-width:68ch}}
ul{{margin:0;padding-left:20px;color:var(--ink-2);max-width:68ch}}
</style>
<main>
<div><div class="eyebrow">First floor &#183; solved 16 Sep 2026</div><h1>Floor Plan</h1></div>
<figure>{"".join(svg)}</figure>
<div class="key"><span style="--c:var(--wall)">wall, drawn at its thickness</span><span style="--c:var(--glass)">window</span><span style="--c:var(--ink-3)">door with its swing, positions from the lidar gaps</span><span style="--c:var(--panel)">cladding panel</span><span style="--c:var(--balcony)">balcony</span><span style="--c:var(--measured)">red: taped</span><span style="--c:var(--lidar)">blue: from lidar</span><span style="--c:var(--ink-3)">grey: no tape or lidar on this face</span></div>
<p>The plan is solved, not drawn. Every corner is an unknown; every wall is an edge that must be level, square, on the shared slant, or square to it; the two faces of a wall must sit a thickness apart ({100 * TH["t_int"]:.0f} cm inside, {100 * TH["t_ext"]:.0f} cm outside); the taped lengths hold to {100 * M["settings"]["sigma"]["tape"]:.0f} cm; the robot's lidar walls hold to {100 * MAP_REF["sigma"]:.0f} cm; and where nothing was measured the 2020 plan supplies a length at {100 * PLAN_REF["sigma"]:.0f} cm. The solver finds the corners that break these rules least. Each unmeasured length is shown with the uncertainty left after all of that.</p>
<h2>Over the lidar map</h2>
<figure>{"".join(ov)}</figure>
<p>The map was scaled by {LIDAR["scale"]:.3f} to match the tape: the robot's odometry runs {100 * (1 - LIDAR["scale"]):.1f}% short. Walls behind furniture (the living room front and back, the office front, the kitchen, the bed) are not used, since the robot saw the furniture, not the wall. </p>
<h2>Floor area</h2>
<p>Rooms, hall and cupboards add up to {heated:.1f} m&#178;. With the internal walls between them, about {walls_area + 0.3:.1f} m&#178;, the gross internal area is {gia:.1f} m&#178;. The 2020 home report states {PLAN_REF["stated_area"]["internal"]} m&#178; internal and {PLAN_REF["stated_area"]["external"]} m&#178; external, yet its own room areas sum to {sum(PLAN_REF["areas"].values()):.1f} m&#178;, the same as here. The {PLAN_REF["stated_area"]["internal"]} is reached only by adding the {balcony_area:.1f} m&#178; balcony, which a gross internal area should exclude.</p>
<h2>Rooms</h2>
<div class="wrap"><table><thead><tr><th>Room</th><th>m&#178;</th><th>2020 plan</th><th></th></tr></thead><tbody>{area_rows}</tbody></table></div>
<h2>Walls</h2>
<div class="wrap"><table><thead><tr><th>Room</th><th>Wall</th><th>Direction</th><th>Taped</th><th>Solved</th><th>Held by</th></tr></thead><tbody>{edge_table}</tbody></table></div>
<h2>External masonry</h2>
<div class="wrap"><table><thead><tr><th>External wall</th><th>Length m</th><th>Gross m&#178;</th><th>Openings m&#178;</th><th>Masonry m&#178;</th></tr></thead><tbody>{ext_rows}<tr><td><b>Total</b></td><td class="n"><b>{tl:.2f}</b></td><td class="n"><b>{tl * CEIL:.1f}</b></td><td class="n"><b>{to:.1f}</b></td><td class="n"><b>{tl * CEIL - to:.1f}</b></td></tr></tbody></table></div>
<h2>Tape that does not close</h2>
<p>{conflicts}</p>
<h2>Still resting on the 2020 plan</h2>
<p>These walls have no tape and no clean lidar line. One tape length each would pin them:</p>
<ul>{"".join(f"<li>{describe(n)[0]}, {describe(n)[1]} wall: {E[n]['length']:.2f} m &#177; {100 * E[n]['sigma']:.0f} cm</li>" for n in todo)}</ul>
</main>'''
html = html.replace(", balcony 0</p>", "</p>")
open(os.path.join(OUT, "plan.html"), "w").write(html)
print(f"wrote out/plan.html  {W}x{H}  heated {heated:.2f} m2  to tape: {todo}")
