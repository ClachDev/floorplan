"""Draw a solved plan as HTML: each floor's walls as bands along their centrelines at their solved
thickness, openings, room areas and side lengths coloured by the evidence that fixes them; each
image source under the plan at its fitted transform; and tables of rooms, sides, parameters, taped
residuals and outside walls.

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
PARAMS = D["parameters"]
COMPLETE = M["settings"]["complete_sigma"]
S = 60
esc = html.escape

KIND_OF = {sid: s["kind"] for sid, s in M["sources"].items()}
COLOUR = {"tape": "var(--measured)", "site": "var(--measured)", "occupancy_map": "var(--lidar)",
          "plan_image": "var(--ink-3)", None: "var(--ink-2)"}
HELD = {"tape": "tape", "site": "site", "occupancy_map": "occupancy map", "plan_image": "plan image",
        None: "relations only"}
RANK = ["tape", "site", "occupancy_map", "plan_image"]


def strongest(evidence):
    """The most direct kind of evidence among a value's sources; None when only relations fix it."""
    kinds = [KIND_OF[s] for s in evidence]
    return next((k for k in RANK if k in kinds), None)


def value(p):
    return PARAMS[p].get("value") if p else None


def inside(p, poly):
    x, y = p; c = False
    for (x1, y1), (x2, y2) in zip(poly, np.roll(poly, -1, axis=0)):
        if (y1 > y) != (y2 > y) and x < x1 + (y - y1) * (x2 - x1) / (y2 - y1): c = not c
    return c


def edge_distance(p, poly):
    d = np.inf
    for a, b in zip(poly, np.roll(poly, -1, axis=0)):
        ab = b - a; l2 = np.dot(ab, ab)
        t = 0 if l2 == 0 else np.clip(np.dot(p - a, ab) / l2, 0, 1)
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
    if abs(cross.sum()) < 1e-12: return poly.mean(0), 0.0
    c = ((poly + q) * cross[:, None]).sum(0) / (3 * cross.sum())
    p, bd = pole(poly)
    if inside(c, poly):
        d = edge_distance(c, poly)
        if d >= 0.8 * bd: return c, d
    return p, bd


def overlaps(box, placed):
    return any(box[0] < b[2] and b[0] < box[2] and box[1] < b[3] and b[1] < box[3] for b in placed)


def thickness(w):
    return value(w.get("thickness")) or 0.0


def wall_polygons(nodes, walls):
    """Each wall as a band around its centreline, square at its nodes, and at each node one wedge
    per pair of neighbouring walls: the node, the first wall's left edge, where that edge meets the
    next wall's right edge (anticlockwise), and the next wall's right edge."""
    out = []
    at = {n: [] for n in nodes}
    for w in walls.values():
        h = thickness(w) / 2
        if h == 0: continue
        a, b = nodes[w["nodes"][0]], nodes[w["nodes"][1]]
        length = np.linalg.norm(b - a)
        if length < 1e-9: continue
        d = (b - a) / length
        side = np.array([-d[1], d[0]]) * h
        out.append([a - side, b - side, b + side, a + side])
        at[w["nodes"][0]].append((math.atan2(d[1], d[0]), d, h))
        at[w["nodes"][1]].append((math.atan2(-d[1], -d[0]), -d, h))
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


def sides(room):
    """A room's sides in node order: wall id, its two corners in loop order."""
    inner = [np.array(p) for p in room["inner"]]
    n = len(inner)
    return [(w, inner[k], inner[(k + 1) % n]) for k, w in enumerate(room["sides"])]


def image_size(data):
    """Width and height of a PNG or JPEG."""
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return struct.unpack(">II", data[16:24])
    i = 2
    while i < len(data):
        marker, size = data[i + 1], struct.unpack(">H", data[i + 2:i + 4])[0]
        if 0xC0 <= marker <= 0xCF and marker not in (0xC4, 0xC8, 0xCC):
            h, w = struct.unpack(">HH", data[i + 5:i + 9])
            return w, h
        i += 2 + size
    raise ValueError("unknown image format")


def floor_svg(floor):
    nodes = {k: np.array(n["at"]) for k, n in floor["nodes"].items()}
    walls = floor["walls"]; rooms = floor["rooms"]
    indoor = {k: r for k, r in rooms.items() if r["kind"] == "indoor"}
    polys = wall_polygons(nodes, walls)
    allpts = np.vstack([np.array(w) for w in polys] + [np.array(r["inner"]) for r in rooms.values()] + [np.array(list(nodes.values()))])
    x0, y0 = allpts.min(0) - 0.45; x1, y1 = allpts.max(0) + 0.45
    W, H = int((x1 - x0) * S), int((y1 - y0) * S)
    X = lambda x: (x - x0) * S
    Y = lambda y: (y1 - y) * S
    pts = lambda P: " ".join(f"{X(x):.1f},{Y(y):.1f}" for x, y in P)
    frame = (W, H, X, Y, pts, x0, y1)

    svg = [f'<svg viewBox="0 0 {W} {H}" role="img" aria-label="Scaled plan of {esc(floor["name"])}">',
           '<rect width="100%" height="100%" fill="var(--paper)"/>', '<g stroke="var(--grid)" stroke-width="1">']
    for i in range(int(np.floor(x0)), int(np.ceil(x1)) + 1): svg.append(f'<line x1="{X(i):.0f}" y1="0" x2="{X(i):.0f}" y2="{H}"/>')
    for j in range(int(np.floor(y0)), int(np.ceil(y1)) + 1): svg.append(f'<line x1="0" y1="{Y(j):.0f}" x2="{W}" y2="{Y(j):.0f}"/>')
    svg.append('</g>')
    for r in rooms.values():
        if r["kind"] == "outdoor":
            svg.append(f'<polygon points="{pts(r["inner"])}" fill="var(--outdoor)" stroke="var(--ink-3)" stroke-width="1.5" stroke-dasharray="5 4"/>')
    svg.append('<g fill="var(--wall)" stroke="var(--wall)" stroke-width="1">')
    for w in polys: svg.append(f'<polygon points="{pts(w)}"/>')
    svg.append('</g><g fill="var(--room)">')
    for r in indoor.values(): svg.append(f'<polygon points="{pts(r["inner"])}"/>')
    svg.append('</g><g stroke="var(--ink-3)" stroke-width="1.2" stroke-dasharray="4 4">')
    for w in walls.values():
        if w.get("kind") == "virtual":
            a, b = nodes[w["nodes"][0]], nodes[w["nodes"][1]]
            svg.append(f'<line x1="{X(a[0]):.1f}" y1="{Y(a[1]):.1f}" x2="{X(b[0]):.1f}" y2="{Y(b[1]):.1f}"/>')
    svg.append('</g><g fill="none">')
    svg += openings_svg(floor, nodes, frame)
    svg.append('</g>')

    # room labels at an interior point: name and area where they fit, the area alone in a narrow room
    placed = []
    svg.append('<g font-family="IBM Plex Sans, system-ui, sans-serif" font-size="13" fill="var(--ink)" text-anchor="middle">')
    for r in rooms.values():
        c, room_r = label_point(r["inner"])
        cx, cy = X(c[0]), Y(c[1])
        if room_r >= 0.6:
            lines = [(esc(r["name"]), 13, "var(--ink)"), (f'{r["area"]:.1f} m&#178;', 11, "var(--ink-2)")]
            top = cy - 7 * (len(lines) - 1)
            for k, (txt, size, col) in enumerate(lines):
                svg.append(f'<text x="{cx:.1f}" y="{top + 14 * k + 4:.1f}" font-size="{size}" fill="{col}">{txt}</text>')
            half = 3.6 * max(len(r["name"]), 12)
            placed.append((cx - half, top - 10, cx + half, top + 14 * (len(lines) - 1) + 6))
        elif room_r >= 0.2:
            svg.append(f'<text x="{cx:.1f}" y="{cy + 4:.1f}" font-size="9" fill="var(--ink-2)">{r["area"]:.1f}</text>')
            placed.append((cx - 10, cy - 5, cx + 10, cy + 5))
    svg.append('</g>')

    # side lengths, longest first: every side of at least 0.6 m whose label clears the labels
    # already placed, inside its room
    svg.append('<g font-family="IBM Plex Mono, monospace" font-size="11" font-weight="500" text-anchor="middle">')
    labels = []
    for r in rooms.values():
        turn = 1 if np.sum([a[0] * b[1] - b[0] * a[1] for _, a, b in sides(r)]) > 0 else -1
        for w, a, b in sides(r):
            s = r["sides"][w]
            if s["value"] >= 0.6: labels.append((s, a, b, turn))
    for s, a, b, turn in sorted(labels, key=lambda l: -l[0]["value"]):
        u = (b - a) / np.linalg.norm(b - a); inward = turn * np.array([-u[1], u[0]])
        c = (a + b) / 2 + inward * 0.17
        ang = -math.degrees(math.atan2(u[1], u[0]))
        if ang > 90: ang -= 180
        if ang <= -90: ang += 180
        kind = strongest(s["evidence"])
        txt = f'{s["value"]:.2f}' if kind in ("tape", "site") else f'{s["value"]:.2f} &#177;{100 * s["sigma"]:.0f}'
        hw, hh = 3.4 * len(txt.replace("&#177;", "±")), 6.0
        cs, sn = abs(math.cos(math.radians(ang))), abs(math.sin(math.radians(ang)))
        ex, ey = hw * cs + hh * sn, hw * sn + hh * cs
        box = (X(c[0]) - ex, Y(c[1]) - ey, X(c[0]) + ex, Y(c[1]) + ey)
        if overlaps(box, placed): continue
        placed.append(box)
        svg.append(f'<text transform="translate({X(c[0]):.1f},{Y(c[1]):.1f}) rotate({ang:.1f})" fill="{COLOUR[kind]}" dy="4">{txt}</text>')
    svg.append('</g>')
    angles = ", ".join(f'{esc(k)} {p["value"]:.1f}&#176;' for k, p in PARAMS.items() if p.get("unit") == "deg" and "value" in p)
    height = value(floor["height"])
    foot = "grid 1 m" + (f" &#183; height {height:.2f} m" if height else "") + (f" &#183; {angles}" if angles else "")
    svg.append(f'<text x="8" y="{H - 8}" font-family="IBM Plex Mono, monospace" font-size="11" fill="var(--ink-3)">{foot}</text></svg>')
    return "".join(svg), frame


def openings_svg(floor, nodes, frame):
    """Windows and panels as a coloured strip in the wall; doors as a gap with each leaf's swing."""
    W, H, X, Y, pts, _, _ = frame
    walls, rooms, out = floor["walls"], floor["rooms"], []
    for o in floor["openings"].values():
        if "offset" not in o or "width" not in o: continue
        w = walls[o["wall"]]; th = thickness(w)
        a_id = o["from"]["node"]; b_id = w["nodes"][1] if w["nodes"][0] == a_id else w["nodes"][0]
        a, b = nodes[a_id], nodes[b_id]
        u = (b - a) / np.linalg.norm(b - a); n = np.array([-u[1], u[0]])
        room = rooms[o["from"]["room"]]
        corner = np.array(room["inner"][room["nodes"].index(a_id)])
        s0 = np.dot(corner - a, u) + o["offset"]["value"]; s1 = s0 + o["width"]["value"]
        p, q = a + u * s0, a + u * s1
        if o["kind"] in ("door", "open"):
            out.append(f'<line x1="{X(p[0]):.1f}" y1="{Y(p[1]):.1f}" x2="{X(q[0]):.1f}" y2="{Y(q[1]):.1f}" stroke="var(--room)" stroke-width="{th * S + 1.5:.1f}"/>')
            if o["kind"] == "open" or "into" not in o: continue
            c, _ = label_point(rooms[o["into"]]["inner"])
            side = 1 if np.dot(c - a, n) > 0 else -1
            face = n * side * th / 2
            hinge_at_b = o.get("hinge") == b_id
            leaves = [(s1, -1)] if hinge_at_b else [(s0, 1)]
            if o.get("leaves") == 2: leaves = [(s0, 1), (s1, -1)]
            lw = (s1 - s0) / len(leaves)
            for s, d in leaves:
                hinge = a + u * s + face; tip = hinge + u * d * lw; swung = hinge + n * side * lw
                sweep = 0 if np.cross(u * d, n * side) > 0 else 1
                out.append(f'<path d="M{X(tip[0]):.1f},{Y(tip[1]):.1f} A{lw * S:.1f},{lw * S:.1f} 0 0 {sweep} {X(swung[0]):.1f},{Y(swung[1]):.1f} L{X(hinge[0]):.1f},{Y(hinge[1]):.1f}" stroke="var(--ink-3)" stroke-width="1"/>')
            continue
        col = "var(--panel)" if o["kind"] == "panel" else "var(--glass)"
        out.append(f'<line x1="{X(p[0]):.1f}" y1="{Y(p[1]):.1f}" x2="{X(q[0]):.1f}" y2="{Y(q[1]):.1f}" stroke="{col}" stroke-width="{max(th * S * 0.8, 3):.1f}"/>')
    return out


def overlay_svg(floor, frame, sid, src):
    """The floor's rooms over an image source, placed by its fitted transform: plan =
    offset + scale R(rotation) (column, -row)."""
    W, H, X, Y, pts, x0, y1 = frame
    t = D["sources"][sid]["transform"]
    data = open(os.path.join(HERE, src["image"]), "rb").read()
    iw, ih = image_size(data)
    mime = "image/png" if data[:4] == b"\x89PNG" else "image/jpeg"
    r = math.radians(t["rotation_deg"]); k = S * t["scale"]
    a, b, c, d = k * math.cos(r), -k * math.sin(r), k * math.sin(r), k * math.cos(r)
    e, f = S * (t["offset"][0] - x0), S * (y1 - t["offset"][1])
    ov = [f'<svg viewBox="0 0 {W} {H}" role="img" aria-label="The solved plan over {esc(sid)}">', '<rect width="100%" height="100%" fill="var(--paper)"/>',
          f'<g transform="matrix({a:.6f} {b:.6f} {c:.6f} {d:.6f} {e:.2f} {f:.2f})" opacity="0.55">',
          f'<image href="data:{mime};base64,{base64.b64encode(data).decode()}" width="{iw}" height="{ih}" style="image-rendering:pixelated"/></g>',
          '<g fill="none" stroke="var(--measured)" stroke-width="1.6">']
    for room in floor["rooms"].values():
        dash = ' stroke-dasharray="5 4"' if room["kind"] == "outdoor" else ""
        ov.append(f'<polygon points="{pts(room["inner"])}"{dash}/>')
    ov.append('</g>')
    ov.append(f'<text x="8" y="{H - 8}" font-family="IBM Plex Mono, monospace" font-size="11" fill="var(--ink-3)">{esc(sid)}: {1000 * t["scale"]:.1f} mm per pixel, rotated {t["rotation_deg"]:.1f}&#176;</text></svg>')
    return "".join(ov)


def opening_area(o, height):
    """Glazed or panelled area: a panel runs the full floor height."""
    w = o.get("width", {}).get("value") or 0
    if o["kind"] == "panel": return w * (height or 0)
    h = o.get("height", {}).get("value")
    return w * h if h else 0


def table(head, rows):
    th = "".join(f"<th>{h}</th>" for h in head)
    return f'<div class="wrap"><table><thead><tr>{th}</tr></thead><tbody>{"".join(rows)}</tbody></table></div>'


def evidence(ev):
    return ", ".join(esc(s) for s in ev) or "relations only"


body = []
for floor in D["floors"].values():
    plan, frame = floor_svg(floor)
    rooms = floor["rooms"]
    body.append(f'<h1>{esc(floor["name"])}</h1><figure>{plan}</figure>')
    for sid in D["sources"]:
        body.append(f'<h2>Over {esc(sid)}</h2><figure>{overlay_svg(floor, frame, sid, M["sources"][sid])}</figure>')

    rows = [f'<tr><td>{esc(r["name"])}</td><td>{r["kind"]}</td><td class="n">{r["area"]:.2f}</td></tr>' for r in rooms.values()]
    total = sum(r["area"] for r in rooms.values() if r["kind"] == "indoor")
    rows.append(f'<tr><td><b>Indoor total</b></td><td></td><td class="n"><b>{total:.2f}</b></td></tr>')
    body.append("<h2>Rooms</h2>" + table(["Room", "Kind", "m&#178;"], rows))

    rows = []
    for rid, r in rooms.items():
        for w, s in r["sides"].items():
            kind = strongest(s["evidence"])
            cls = "wide" if s["sigma"] > COMPLETE else ""
            rows.append(f'<tr class="{cls}"><td>{esc(r["name"])}</td><td>{esc(w)}</td><td class="n" style="color:{COLOUR[kind]}">{s["value"]:.3f}</td>'
                        f'<td class="n">{100 * s["sigma"]:.1f}</td><td>{evidence(s["evidence"])}</td></tr>')
    body.append(f'<h2>Sides</h2><p>Shaded rows are wider than {100 * COMPLETE:.0f} cm at one sigma.</p>' + table(["Room", "Wall", "Solved m", "&#177; cm", "Evidence"], rows))

    height = value(floor["height"])
    ext = []
    for rid, r in rooms.items():
        if r["kind"] != "indoor": continue
        for w, s in r["sides"].items():
            if floor["walls"][w].get("beyond") == "outside":
                o = sum(opening_area(x, height) for x in floor["openings"].values() if x["wall"] == w)
                ext.append((r["name"], w, s["value"], o))
    if ext and height:
        rows = [f'<tr><td>{esc(n)}</td><td>{esc(w)}</td><td class="n">{l:.2f}</td><td class="n">{l * height:.2f}</td><td class="n">{o:.2f}</td><td class="n">{l * height - o:.2f}</td></tr>' for n, w, l, o in ext]
        tl = sum(e[2] for e in ext); to = sum(e[3] for e in ext)
        rows.append(f'<tr><td><b>Total</b></td><td></td><td class="n"><b>{tl:.2f}</b></td><td class="n"><b>{tl * height:.1f}</b></td><td class="n"><b>{to:.1f}</b></td><td class="n"><b>{tl * height - to:.1f}</b></td></tr>')
        body.append("<h2>Outside walls</h2><p>Inner side length times the floor height.</p>" + table(["Room", "Wall", "Length m", "Gross m&#178;", "Openings m&#178;", "Net m&#178;"], rows))

rows = []
for k, p in PARAMS.items():
    unit = "&#176;" if p.get("unit") == "deg" else " m"
    val = f'{p["value"]:.4f}{unit}' if "value" in p else ""
    sig = f'&#177; {p["sigma"]:.4f}' if "sigma" in p else ("held" if "value" in p else "")
    rows.append(f'<tr><td>{esc(k)}</td><td class="n">{val}</td><td class="n">{sig}</td><td>{evidence(p["evidence"])}</td></tr>')
body.append("<h2>Parameters</h2>" + table(["Parameter", "Value", "Sigma", "Evidence"], rows))
rows = [f'<tr><td>{esc(k)}</td><td class="n">{1000 * d["residual"]:+.0f}</td></tr>' for k, d in D["dimensions"].items()]
if rows: body.append("<h2>Taped dimensions</h2><p>Solved less taped, in millimetres.</p>" + table(["Dimension", "mm"], rows))

key = ('<div class="key"><span style="--c:var(--wall)">wall at its thickness</span><span style="--c:var(--glass)">window</span>'
       '<span style="--c:var(--panel)">panel</span><span style="--c:var(--outdoor)">outdoor</span><span style="--c:var(--measured)">taped</span>'
       '<span style="--c:var(--lidar)">occupancy map</span><span style="--c:var(--ink-3)">plan image</span><span style="--c:var(--ink-2)">relations only</span></div>')
page = f'''<title>{esc(D["name"])}</title>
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
