"""Draw a solved plan as HTML: each floor's walls at their thickness, openings, room areas and
face lengths coloured by the evidence that holds them; each fitted occupancy map under the plan;
and tables of rooms, faces, parameters, taped residuals and outside walls.

    python3 render.py <measurements.json> [--plan plan.json] [-o plan.html]

plan.json and plan.html default to the measurements file's directory."""
import argparse, base64, html, json, math, os, struct
import numpy as np

ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
ap.add_argument("measurements")
ap.add_argument("--plan")
ap.add_argument("-o", "--out")
args = ap.parse_args()
HERE = os.path.dirname(os.path.abspath(args.measurements))
M = json.load(open(args.measurements))
D = json.load(open(args.plan or os.path.join(HERE, "plan.json")))
OUT = args.out or os.path.join(HERE, "plan.html")
SOLVE = D["solve"]
PARAMS = SOLVE["parameters"]
COMPLETE = M["settings"]["complete_sigma"]
S = 60
esc = html.escape

COLOUR = {"tape": "var(--measured)", "occupancy_map": "var(--lidar)", "plan_image": "var(--ink-3)", "derived": "var(--ink-2)"}
HELD = {"tape": "tape", "occupancy_map": "occupancy map", "plan_image": "plan image", "derived": "relations only"}
KIND = {"window": "win", "panel": "panel", "door": "door", "double_door": "double", "open": "door"}


def inside(p, poly):
    x, y = p; c = False
    for (x1, y1), (x2, y2) in zip(poly, np.roll(poly, -1, axis=0)):
        if (y1 > y) != (y2 > y) and x < x1 + (y - y1) * (x2 - x1) / (y2 - y1): c = not c
    return c


def edge_distance(p, poly):
    d = np.inf
    for a, b in zip(poly, np.roll(poly, -1, axis=0)):
        ab = b - a; t = np.clip(np.dot(p - a, ab) / np.dot(ab, ab), 0, 1)
        d = min(d, np.linalg.norm(p - a - t * ab))
    return d


def pole(poly):
    """The interior point farthest from the polygon's edges, by a refining grid search, and that
    distance."""
    poly = np.asarray(poly, float); lo, hi = poly.min(0), poly.max(0)
    best, bd = poly.mean(0), -1.0
    for _ in range(8):
        for x in np.linspace(lo[0], hi[0], 17):
            for y in np.linspace(lo[1], hi[1], 17):
                p = np.array([x, y])
                if inside(p, poly):
                    d = edge_distance(p, poly)
                    if d > bd: best, bd = p, d
        half = (hi - lo) / 8
        lo, hi = best - half, best + half
    return best, bd


def label_point(poly):
    """The area centroid when it lies inside with at least 0.8 of the pole's clearance, else the
    pole of inaccessibility; and the clearance there."""
    poly = np.asarray(poly, float); q = np.roll(poly, -1, axis=0)
    cross = poly[:, 0] * q[:, 1] - q[:, 0] * poly[:, 1]
    c = ((poly + q) * cross[:, None]).sum(0) / (3 * cross.sum())
    p, bd = pole(poly)
    if inside(c, poly):
        d = edge_distance(c, poly)
        if d >= 0.8 * bd: return c, d
    return p, bd


def overlaps(box, placed):
    return any(box[0] < b[2] and b[0] < box[2] and box[1] < b[3] and b[1] < box[3] for b in placed)


def wall_polygons(nodes, walls):
    """Each wall as a quad around its centreline, square at its nodes, and at each node one wedge
    per pair of neighbouring walls: the node, the first wall's left edge, where that edge meets the
    next wall's right edge (anticlockwise), and the next wall's right edge."""
    out = []
    at = {n: [] for n in nodes}
    for x in walls.values():
        a, b = nodes[x["a"]], nodes[x["b"]]
        d = (b - a) / np.linalg.norm(b - a)
        h = x["thickness"] / 2
        side = np.array([-d[1], d[0]]) * h
        out.append([a - side, b - side, b + side, a + side])
        at[x["a"]].append((math.atan2(d[1], d[0]), d, h))
        at[x["b"]].append((math.atan2(-d[1], -d[0]), -d, h))
    for n, ends in at.items():
        if len(ends) < 2: continue
        ends.sort(key=lambda e: e[0])
        p = nodes[n]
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


def corners(floor):
    """Each corner's solved position, from the rooms' inner polygons and the outdoor areas."""
    v = {}
    for rid, r in floor["rooms"].items():
        v.update(zip(M["rooms"][rid]["corners"], map(np.array, r["inner"])))
    for o in floor["outdoor"]:
        v.update(zip(M["rooms"][o["id"]]["corners"], map(np.array, o["points"])))
    return v


def face_line(f, v):
    """A face's corners in its room's clockwise order, its unit direction and outward normal."""
    e = M["faces"][f]; cs = M["rooms"][e["room"]]["corners"]
    i = cs.index(e["from"])
    a, b = (e["from"], e["to"]) if cs[(i + 1) % len(cs)] == e["to"] else (e["to"], e["from"])
    pa, pb = v[a], v[b]; u = (pb - pa) / np.linalg.norm(pb - pa)
    return pa, pb, u, np.array([u[1], -u[0]])


def length_label(e):
    txt = f'{e["length"]:.2f}'
    return txt if e["source"] == "tape" else f'{txt} &#177;{100 * e["sigma"]:.0f}'


def floor_svg(floor):
    nodes = {k: np.array(p) for k, p in floor["nodes"].items()}
    walls = floor["walls"]; rooms = floor["rooms"]; v = corners(floor)
    polys = wall_polygons(nodes, walls)
    outdoor = [o["points"] for o in floor["outdoor"]]
    allpts = np.vstack([np.array(w) for w in polys] + [np.array(r["inner"]) for r in rooms.values()] + [np.array(p) for p in outdoor])
    x0, y0 = allpts.min(0) - 0.45; x1, y1 = allpts.max(0) + 0.45
    W, H = int((x1 - x0) * S), int((y1 - y0) * S)
    X = lambda x: (x - x0) * S
    Y = lambda y: (y - y0) * S
    pts = lambda P: " ".join(f"{X(x):.1f},{Y(y):.1f}" for x, y in P)
    frame = (W, H, X, Y, pts)

    svg = [f'<svg viewBox="0 0 {W} {H}" role="img" aria-label="Scaled plan of {esc(floor["name"])}">',
           '<rect width="100%" height="100%" fill="var(--paper)"/>', '<g stroke="var(--grid)" stroke-width="1">']
    for i in range(int(np.floor(x0)), int(np.ceil(x1)) + 1): svg.append(f'<line x1="{X(i):.0f}" y1="0" x2="{X(i):.0f}" y2="{H}"/>')
    for j in range(int(np.floor(y0)), int(np.ceil(y1)) + 1): svg.append(f'<line x1="0" y1="{Y(j):.0f}" x2="{W}" y2="{Y(j):.0f}"/>')
    svg.append('</g>')
    for p in outdoor: svg.append(f'<polygon points="{pts(p)}" fill="var(--outdoor)" stroke="var(--ink-3)" stroke-width="1.5" stroke-dasharray="5 4"/>')
    svg.append('<g fill="var(--wall)" stroke="var(--wall)" stroke-width="1">')
    for w in polys: svg.append(f'<polygon points="{pts(w)}"/>')
    svg.append('</g><g fill="var(--room)">')
    for r in rooms.values(): svg.append(f'<polygon points="{pts(r["inner"])}"/>')
    svg.append('</g><g fill="none">')
    for o in floor["openings"]:
        if o["wall"] is None: continue
        wall = walls[o["wall"]]; a = nodes[o["from"]]; b = nodes[wall["b"] if wall["a"] == o["from"] else wall["a"]]
        u = (b - a) / np.linalg.norm(b - a); n = face_line(o["face"], v)[3]; th = wall["thickness"]
        kind, swing, s0, s1 = KIND[o["kind"]], o["swing"], o["offset"], o["offset"] + o["width"]
        p, q = a + u * s0, a + u * s1
        if kind in ("door", "double"):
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

    # room labels at an interior point: name, area and plan-image area where they fit, the area
    # alone in a narrow room
    placed = []
    svg.append('<g font-family="IBM Plex Sans, system-ui, sans-serif" font-size="13" fill="var(--ink)" text-anchor="middle">')
    for r in rooms.values():
        c, room_r = label_point(r["inner"])
        cx, cy = X(c[0]), Y(c[1])
        if room_r >= 0.6:
            lines = [(esc(r["name"]), 13, "var(--ink)"), (f'{r["area"]:.1f} m&#178;', 11, "var(--ink-2)")]
            if r["image_area"]: lines.append((f'plan {r["image_area"]}', 11, "var(--ink-3)"))
            top = cy - 7 * (len(lines) - 1)
            for k, (txt, size, col) in enumerate(lines):
                svg.append(f'<text x="{cx:.1f}" y="{top + 14 * k + 4:.1f}" font-size="{size}" fill="{col}">{txt}</text>')
            half = 3.6 * max(len(r["name"]), 12)
            placed.append((cx - half, top - 10, cx + half, top + 14 * (len(lines) - 1) + 6))
        elif room_r >= 0.2:
            svg.append(f'<text x="{cx:.1f}" y="{cy + 4:.1f}" font-size="9" fill="var(--ink-2)">{r["area"]:.1f}</text>')
            placed.append((cx - 10, cy - 5, cx + 10, cy + 5))
    svg.append('</g>')

    # face lengths, longest first: every indoor face of at least 0.6 m whose label clears the
    # labels already placed; outside the wall where it faces out of the building, inside the room
    # otherwise
    svg.append('<g font-family="IBM Plex Mono, monospace" font-size="11" font-weight="500" text-anchor="middle">')
    for f, e in sorted(D["faces"].items(), key=lambda fe: -fe[1]["length"]):
        if e["room"] not in rooms or e["length"] < 0.6: continue
        a, b, u, n = face_line(f, v)
        out = e["kind"] in ("exterior", "party")
        c = (a + b) / 2 + (n * (e["thickness"] + 0.16) if out else -n * 0.17)
        ang = math.degrees(math.atan2(u[1], u[0]))
        if ang > 90: ang -= 180
        if ang <= -90: ang += 180
        txt = length_label(e)
        hw, hh = 3.4 * len(txt.replace("&#177;", "±")), 6.0
        cs, sn = abs(math.cos(math.radians(ang))), abs(math.sin(math.radians(ang)))
        ex, ey = hw * cs + hh * sn, hw * sn + hh * cs
        box = (X(c[0]) - ex, Y(c[1]) - ey, X(c[0]) + ex, Y(c[1]) + ey)
        if overlaps(box, placed): continue
        placed.append(box)
        svg.append(f'<text transform="translate({X(c[0]):.1f},{Y(c[1]):.1f}) rotate({ang:.1f})" fill="{COLOUR[e["source"]]}" dy="4">{txt}</text>')
    svg.append('</g>')
    angles = ", ".join(f'{esc(k)} {p["value"]:.1f}&#176;' for k, p in PARAMS.items() if p["unit"] == "deg" and p["value"] is not None)
    foot = f'grid 1 m &#183; height {floor["height"]:.2f} m' + (f" &#183; {angles}" if angles else "")
    svg.append(f'<text x="8" y="{H - 8}" font-family="IBM Plex Mono, monospace" font-size="11" fill="var(--ink-3)">{foot}</text></svg>')
    return "".join(svg), frame


def overlay_svg(floor, frame, ref_id, ref):
    """The floor's rooms over an occupancy map, placed by the solve's fitted transform."""
    W, H, X, Y, pts = frame
    t = SOLVE["references"][ref_id]
    png_bytes = open(os.path.join(HERE, ref["image"]), "rb").read()
    png_w, png_h = struct.unpack(">II", png_bytes[16:24])
    png = base64.b64encode(png_bytes).decode()
    tx, ty = t["t"]; sc = t["scale"] * ref["resolution"] * S
    ov = [f'<svg viewBox="0 0 {W} {H}" role="img" aria-label="The solved plan over the occupancy map {esc(ref_id)}">', '<rect width="100%" height="100%" fill="var(--paper)"/>',
          f'<g transform="translate({X(tx):.1f},{Y(ty):.1f}) rotate({t["phi_deg"]:.2f}) scale({sc:.3f})" opacity="0.55">',
          f'<image href="data:image/png;base64,{png}" width="{png_w}" height="{png_h}" style="image-rendering:pixelated"/></g>',
          '<g fill="none" stroke="var(--measured)" stroke-width="1.6">']
    for r in floor["rooms"].values(): ov.append(f'<polygon points="{pts(r["inner"])}"/>')
    ov.append('</g>')
    for o in floor["outdoor"]: ov.append(f'<polygon points="{pts(o["points"])}" fill="none" stroke="var(--measured)" stroke-width="1.2" stroke-dasharray="5 4"/>')
    ov.append(f'<text x="8" y="{H - 8}" font-family="IBM Plex Mono, monospace" font-size="11" fill="var(--ink-3)">{esc(ref_id)}: {100 * ref["resolution"]:.0f} cm cells, fitted at scale {t["scale"]:.3f} and {t["phi_deg"]:.1f}&#176;</text></svg>')
    return "".join(ov)


def opening_area(o, height):
    """Glazed or panelled area: a panel runs the full floor height."""
    w = o["width"] or 0
    if o["kind"] == "panel": return w * height
    return w * o["height"] if o["height"] else 0


def table(head, rows):
    th = "".join(f"<th>{h}</th>" for h in head)
    return f'<div class="wrap"><table><thead><tr>{th}</tr></thead><tbody>{"".join(rows)}</tbody></table></div>'


body = []
for floor in D["floors"]:
    plan, frame = floor_svg(floor)
    rooms = floor["rooms"]
    body.append(f'<h1>{esc(floor["name"])}</h1><figure>{plan}</figure>')
    for ref_id, ref in M.get("references", {}).items():
        if ref["kind"] == "occupancy_map" and ref_id in SOLVE["references"]:
            body.append(f'<h2>Over {esc(ref_id)}</h2><figure>{overlay_svg(floor, frame, ref_id, ref)}</figure>')

    rows = []
    for r in rooms.values():
        ia = r["image_area"]
        diff = f'{100 * (r["area"] / ia - 1):+.0f}%' if ia else ""
        rows.append(f'<tr><td>{esc(r["name"])}</td><td class="n">{r["area"]:.2f}</td><td class="n">{ia if ia else ""}</td><td class="n">{diff}</td></tr>')
    rows.append(f'<tr><td><b>Total</b></td><td class="n"><b>{sum(r["area"] for r in rooms.values()):.2f}</b></td><td></td><td></td></tr>')
    for o in floor["outdoor"]: rows.append(f'<tr><td>{esc(o["name"])} (outdoor)</td><td class="n">{o["area"]:.2f}</td><td></td><td></td></tr>')
    body.append("<h2>Rooms</h2>" + table(["Room", "m&#178;", "Plan image", ""], rows))

    rows = []
    for f, e in D["faces"].items():
        if e["room"] not in rooms: continue
        d = e["angle"] if e["dir"] == "angle" else e["dir"]
        val = f'{e["length"]:.3f}' + ("" if e["source"] == "tape" else f' &#177; {100 * e["sigma"]:.0f} cm')
        cls = "wide" if e["sigma"] > COMPLETE else ""
        taped = "" if e["taped"] is None else e["taped"]
        rows.append(f'<tr class="{cls}"><td>{esc(f)}</td><td>{esc(rooms[e["room"]]["name"])}</td><td>{esc(d)}</td><td class="n">{taped}</td>'
                    f'<td class="n" style="color:{COLOUR[e["source"]]}">{val}</td><td>{HELD[e["source"]]}</td></tr>')
    body.append(f'<h2>Faces</h2><p>Shaded rows are wider than {100 * COMPLETE:.0f} cm at one sigma.</p>' + table(["Face", "Room", "Direction", "Taped", "Solved m", "Held by"], rows))

    height = floor["height"]
    ext = [(f, e["length"], sum(opening_area(o, height) for o in floor["openings"] if o["face"] == f))
           for f, e in D["faces"].items() if e["room"] in rooms and e["kind"] == "exterior"]
    if ext:
        rows = [f'<tr><td>{esc(f)}</td><td>{esc(rooms[D["faces"][f]["room"]]["name"])}</td><td class="n">{l:.2f}</td><td class="n">{l * height:.2f}</td><td class="n">{o:.2f}</td><td class="n">{l * height - o:.2f}</td></tr>' for f, l, o in ext]
        tl = sum(l for _, l, _ in ext); to = sum(o for _, _, o in ext)
        rows.append(f'<tr><td><b>Total</b></td><td></td><td class="n"><b>{tl:.2f}</b></td><td class="n"><b>{tl * height:.1f}</b></td><td class="n"><b>{to:.1f}</b></td><td class="n"><b>{tl * height - to:.1f}</b></td></tr>')
        body.append("<h2>Outside walls</h2><p>Inner face length times the floor height.</p>" + table(["Face", "Room", "Length m", "Gross m&#178;", "Openings m&#178;", "Net m&#178;"], rows))

rows = []
for k, p in PARAMS.items():
    unit = "&#176;" if p["unit"] == "deg" else " m"
    val = "" if p["value"] is None else f'{p["value"]:.4f}{unit}'
    sig = "" if p["sigma"] is None else f'&#177; {p["sigma"]:.4f}'
    rows.append(f'<tr><td>{esc(k)}</td><td class="n">{val}</td><td class="n">{sig}</td><td>{"estimated" if p["estimated"] else "held"}</td><td>{esc(M["parameters"][k]["source"])}</td></tr>')
body.append("<h2>Parameters</h2>" + table(["Parameter", "Value", "Sigma", "", "Source"], rows))
rows = [f'<tr><td>{esc(k)}</td><td class="n">{1000 * r:+.0f}</td></tr>' for k, r in SOLVE["residuals"].items()]
if rows: body.append("<h2>Taped dimensions</h2><p>Solved less taped, in millimetres.</p>" + table(["Dimension", "mm"], rows))
fit = SOLVE["fit"]
body.append(f'<p>Fit: cost {fit["cost"]:.1f} over {fit["residuals"]} residuals and {fit["unknowns"]} unknowns{"" if fit["ok"] else "; the solve fails its fit"}.</p>')

key = ('<div class="key"><span style="--c:var(--wall)">wall at its thickness</span><span style="--c:var(--glass)">window</span>'
       '<span style="--c:var(--panel)">panel</span><span style="--c:var(--outdoor)">outdoor</span><span style="--c:var(--measured)">taped</span>'
       '<span style="--c:var(--lidar)">occupancy map</span><span style="--c:var(--ink-3)">plan image</span><span style="--c:var(--ink-2)">relations only</span></div>')
page = f'''<title>Floor Plan</title>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=IBM+Plex+Sans:wght@400;500;600&family=IBM+Plex+Mono:wght@400;500&display=swap">
<style>
:root{{--paper:#faf9f6;--ink:#1f2124;--ink-2:#5a5e66;--ink-3:#8a8d94;--grid:#eceae3;--room:#f3f1ea;--outdoor:#e9eef3;--wall:#2b2d31;--glass:#3b82c4;--panel:#e0a800;--measured:#b23b2a;--lidar:#2f6fb0;--rule:#d8d6cf;--wide:#f6efe6;color-scheme:light dark}}
@media (prefers-color-scheme: dark){{:root:not([data-theme="light"]){{--paper:#17181b;--ink:#ecebe6;--ink-2:#a3a39c;--ink-3:#7d8087;--grid:#22242a;--room:#202226;--outdoor:#1c2229;--wall:#d5d3cc;--glass:#7fb3ea;--panel:#f2c14e;--measured:#ef8a7a;--lidar:#7fb3ea;--rule:#33353a;--wide:#26221d}}}}
:root[data-theme="dark"]{{--paper:#17181b;--ink:#ecebe6;--ink-2:#a3a39c;--ink-3:#7d8087;--grid:#22242a;--room:#202226;--outdoor:#1c2229;--wall:#d5d3cc;--glass:#7fb3ea;--panel:#f2c14e;--measured:#ef8a7a;--lidar:#7fb3ea;--rule:#33353a;--wide:#26221d}}
body{{margin:0;background:var(--paper);color:var(--ink);font-family:"IBM Plex Sans",system-ui,sans-serif;font-size:15px;line-height:1.45;padding-inline:16px;padding-block:12px 40px}}
main{{max-width:900px;margin:0 auto;display:flex;flex-direction:column;gap:18px}}
h1{{font-size:22px;font-weight:600;margin:0}} h2{{font-size:16px;font-weight:600;margin:6px 0 0}}
figure{{margin:0;border:1px solid var(--rule);border-radius:6px;overflow:hidden}}
svg{{width:100%;height:auto;display:block}}
.key{{display:flex;flex-wrap:wrap;gap:6px 18px;font-size:13px;color:var(--ink-2)}}
.key span::before{{content:"";display:inline-block;width:18px;height:6px;margin-right:6px;vertical-align:middle;background:var(--c)}}
.wrap{{overflow-x:auto}}
table{{border-collapse:collapse;font-size:14px;font-variant-numeric:tabular-nums}}
th,td{{text-align:left;padding:4px 12px 4px 0;border-bottom:1px solid var(--rule);white-space:nowrap}}
th{{font-weight:500;color:var(--ink-2)}} td.n{{text-align:right}} tr.wide td{{background:var(--wide)}}
p{{margin:0;color:var(--ink-2);max-width:68ch}}
</style>
<main>
{key}
{"".join(body)}
</main>'''
open(OUT, "w").write(page)
print(f"wrote {OUT}")
