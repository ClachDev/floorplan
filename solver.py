"""Solve the flat's floor plan as a vertex-and-edge constraint problem.

Unknowns: every room corner (x, y in metres, y down, origin at the living room's north-east
interior corner), the shared slant angle of the angled walls, and a rigid transform between the
robot's lidar map and the plan. Constraints, weighted by their uncertainty:

  direction   each edge is horizontal, vertical, on the slant, or perpendicular to it
  tape        taped face-to-face lengths and offsets (sigma 1 cm)
  wall        the two faces of a wall are parallel and a thickness apart, the second face
              outside the first face's room (sigma 5 mm)
  lidar       named model edges lie on straight wall segments fitted to the August lidar map,
              after a solved similarity transform (sigma 10 cm: the map has ~10 cm of loop drift,
              and walls behind furniture are left out)
  photo       lengths scaled off the 2020 home-report plan, sigma 12 cm, so unmeasured edges
              have a value; the posterior sigma per edge reports which edges still rest on them

Levenberg-Marquardt in numpy. Writes out/plan.json; render.py draws it.
"""
import json, os
import numpy as np

OUT = os.path.join(os.path.dirname(__file__), "out")
T_INT, T_EXT, T_PARTY, T_STAIR = 0.10, 0.42, 0.20, 0.20
# the hallway wall, one thickness along its whole length: the lidar sees ~0.25-0.3 between the living room's
# south face and the hall's north face; to be taped at the living room door reveal
T_HALL = 0.25

# --- photo pixels (upright 1600 x 1200 rendition of the marked-up plan) -> initial guesses
PX = {
    "L_nw": (1010, 150), "L_ne": (1450, 150), "L_se": (1450, 640), "L_sw": (1010, 640),
    "O_nw": (700, 350), "O_ne": (1000, 350), "O_se": (1000, 640), "O_sw": (700, 640),
    "S_ne": (700, 350), "S_nw": (420, 240), "S_w": (312, 572), "S_s": (445, 632), "S_se": (700, 640),
    "H_ne": (1120, 640), "H_nk": (445, 632), "H_w1": (318, 578), "H_w2": (292, 712),
    "H_sw": (480, 795), "H_cw": (600, 792), "H_cn": (600, 757), "H_se": (1120, 760),
    "Y_ne": (318, 578), "Y_se": (292, 712), "Y_sw": (242, 700), "Y_nw": (268, 566),
    "C_nw": (600, 757), "C_ne": (660, 757), "C_se": (660, 800), "C_sw": (600, 800),
    "B_nw": (1120, 640), "B_ne": (1450, 640), "B_se": (1450, 1075), "B_sw": (1120, 1075),
    "K_nw": (665, 760), "K_ne": (1120, 760), "K_se": (1120, 1075), "K_sw": (665, 1075),
    "W_nw": (480, 795), "W_ne": (660, 800), "W_se": (660, 1075), "W_sw": (545, 1075), "W_k": (520, 990), "W_w": (440, 950),
}
SX, SY = 440 / 4.137, 490 / 4.401
def photo_m(p): return np.array([(p[0] - 1450) / SX, (p[1] - 150) / SY])

# --- edges: name, from, to, direction (H V A B F), taped length, wall thickness on the room's outside
EDGES = [
    ("L_n", "L_nw", "L_ne", "H", 4.137, T_EXT), ("L_e", "L_ne", "L_se", "V", 4.401, T_PARTY),
    ("L_s", "L_se", "L_sw", "H", None, T_HALL), ("L_w", "L_sw", "L_nw", "V", None, T_INT),
    ("O_n", "O_nw", "O_ne", "H", 2.769, T_EXT), ("O_e", "O_ne", "O_se", "V", None, T_INT),
    ("O_s", "O_se", "O_sw", "H", None, T_HALL), ("O_w", "O_sw", "O_nw", "V", None, T_INT),
    ("S_n", "S_ne", "S_nw", "A", 2.961, T_EXT), ("S_w", "S_nw", "S_w", "B", None, T_EXT),
    ("S_sw", "S_w", "S_s", "A", None, T_HALL), ("S_s", "S_s", "S_se", "H", None, T_HALL), ("S_e", "S_se", "S_ne", "V", None, T_INT),
    ("H_n", "H_ne", "H_nk", "H", None, T_HALL), ("H_nw", "H_nk", "H_w1", "A", None, T_HALL),
    ("H_w", "H_w1", "H_w2", "B", None, T_INT), ("H_sw", "H_w2", "H_sw", "A", None, T_STAIR),
    ("H_s1", "H_sw", "H_cw", "H", None, T_INT), ("H_c", "H_cw", "H_cn", "V", None, T_INT),
    ("H_s2", "H_cn", "H_se", "H", None, T_INT), ("H_e", "H_se", "H_ne", "V", None, T_INT),
    ("Y_e", "Y_ne", "Y_se", "B", None, T_INT), ("Y_s", "Y_se", "Y_sw", "A", None, T_STAIR),
    ("Y_w", "Y_sw", "Y_nw", "B", None, T_STAIR), ("Y_n", "Y_nw", "Y_ne", "A", None, T_STAIR),
    ("C_n", "C_nw", "C_ne", "H", None, 0.0), ("C_e", "C_ne", "C_se", "V", None, T_INT),
    ("C_s", "C_se", "C_sw", "H", None, T_INT), ("C_w", "C_sw", "C_nw", "V", None, T_INT),
    ("B_n", "B_nw", "B_ne", "H", None, T_HALL), ("B_e", "B_ne", "B_se", "V", 3.881, T_PARTY),
    ("B_s", "B_se", "B_sw", "H", 3.076, T_EXT), ("B_w", "B_sw", "B_nw", "V", None, T_INT),
    ("K_n", "K_nw", "K_ne", "H", None, T_INT), ("K_e", "K_ne", "K_se", "V", 2.888, T_INT),
    ("K_s", "K_se", "K_sw", "H", 4.134, T_EXT), ("K_w", "K_sw", "K_nw", "V", None, T_INT),
    ("W_n", "W_ne", "W_nw", "H", None, T_INT), ("W_w", "W_nw", "W_w", "B", None, T_STAIR),
    ("W_k", "W_w", "W_k", "A", None, T_STAIR), ("W_sk", "W_k", "W_sw", "F", None, T_STAIR),
    ("W_s", "W_sw", "W_se", "H", 1.08, T_EXT), ("W_e", "W_se", "W_ne", "V", None, T_INT),
]
ROOMS = {
    "Living room": ["L_nw", "L_ne", "L_se", "L_sw"], "Office": ["O_nw", "O_ne", "O_se", "O_sw"],
    "Second bedroom": ["S_ne", "S_nw", "S_w", "S_s", "S_se"],
    "Hall": ["H_ne", "H_nk", "H_w1", "H_w2", "H_sw", "H_cw", "H_cn", "H_se"],
    "End cupboard": ["Y_ne", "Y_se", "Y_sw", "Y_nw"], "Hall cupboard": ["C_nw", "C_ne", "C_se", "C_sw"],
    "Bedroom": ["B_nw", "B_ne", "B_se", "B_sw"], "Kitchen": ["K_nw", "K_ne", "K_se", "K_sw"],
    "Bathroom": ["W_nw", "W_ne", "W_se", "W_sw", "W_k", "W_w"],
}
# --- wall pairs: face B is parallel to face A at this distance (0 = same straight wall)
WALLS = [
    ("L_w", "O_e", T_INT), ("L_s", "B_n", T_HALL), ("L_s", "H_n", T_HALL), ("L_s", "O_s", 0), ("L_s", "S_s", 0),
    ("O_w", "S_e", T_INT), ("S_sw", "H_nw", T_HALL), ("H_nw", "Y_n", 0), ("H_w", "Y_e", T_INT), ("H_sw", "Y_s", 0),
    ("H_s2", "K_n", T_INT), ("H_s2", "C_n", 0), ("H_c", "C_w", T_INT), ("K_w", "C_e", T_INT), ("K_w", "W_e", T_INT),
    ("W_n", "C_s", T_INT), ("W_n", "H_s1", T_INT), ("L_e", "B_e", 0), ("B_s", "K_s", 0), ("B_s", "W_s", 0),
    ("B_w", "H_e", T_INT), ("B_w", "K_e", T_INT),
]
# --- taped offsets: (reference edge, point or edge, distance, sigma)
OFFSETS = [
    ("L_n", "O_n", 1.79, 0.01),        # balcony return: office front face 1.79 m behind the living front face
    ("H_n", "H_s2", 1.008, 0.01),      # hall width in the straight part
    ("H_e", "H_w2", 8.356, 0.03),      # hall length from the bedroom door to the far corner by the front door
]
# --- lidar wall segments (map metres, x right, y down, 5 cm grid) -> model edge they belong to
LIDAR = [
    ("L_e", (11.58, 0.35), (11.50, 2.75)),
    ("L_w", (7.47, 0.15), (7.51, 2.65)), ("L_w", (7.48, 3.20), (7.58, 4.80)),
    ("B_n", (10.05, 4.87), (8.45, 4.88)), ("B_e", (11.70, 8.65), (11.65, 4.70)),
    ("O_w", (4.55, 4.95), (4.66, 2.05)),
    ("H_n", (5.95, 4.88), (7.55, 4.88)), ("H_n", (2.20, 4.94), (3.65, 4.92)), ("H_nw", (0.46, 4.27), (2.74, 5.03)),
    ("H_w", (0.53, 4.24), (-0.02, 5.49)), ("H_sw", (2.85, 6.31), (0.04, 5.42)), ("H_s2", (3.65, 5.93), (7.20, 5.86)),
    ("S_w", (1.66, 1.64), (1.03, 3.39)),
]
SIG_DIR, SIG_TAPE, SIG_WALL, SIG_LIDAR, SIG_PHOTO = 0.002, 0.01, 0.005, 0.10, 0.12

V = list(PX)
VI = {v: i for i, v in enumerate(V)}
E = {e[0]: e for e in EDGES}
NV = len(V)
IA, IPHI, ITX, ITY, ISC = 2 * NV, 2 * NV + 1, 2 * NV + 2, 2 * NV + 3, 2 * NV + 4
PRIOR = {e[0]: float(np.linalg.norm(photo_m(PX[e[2]]) - photo_m(PX[e[1]]))) for e in EDGES}
EDGE_ROOM = {e[0]: next(r for r, names in ROOMS.items() if e[1] in names and e[2] in names) for e in EDGES}

def unpack(p):
    return p[:2 * NV].reshape(NV, 2), p[IA], p[IPHI], p[ITX:ITY + 1], p[ISC]

def edge_pts(P, name):
    _, a, b, *_ = E[name]
    return P[VI[a]], P[VI[b]]

def line_normal(a, b):
    d = b - a
    return np.array([-d[1], d[0]]) / np.linalg.norm(d)

def orientation(P, room):
    x, y = np.array([P[VI[v]] for v in ROOMS[room]]).T
    return 1 if np.dot(x, np.roll(y, -1)) - np.dot(y, np.roll(x, -1)) > 0 else -1

def normal_out(P, name):
    """Unit normal of an edge pointing out of its room, from the room polygon's orientation."""
    _, va, vb, *_ = E[name]; room = EDGE_ROOM[name]; names = ROOMS[room]
    forward = names[(names.index(va) + 1) % len(names)] == vb
    a, b = (P[VI[va]], P[VI[vb]]) if forward else (P[VI[vb]], P[VI[va]])
    return -orientation(P, room) * line_normal(a, b)

def residuals(p):
    P, al, phi, t, sc = unpack(p)
    uA = np.array([np.cos(al), np.sin(al)])
    r = []
    r += list((P[VI["L_ne"]] - 0) / 0.001)
    for name, a, b, d, L, _ in EDGES:
        pa, pb = P[VI[a]], P[VI[b]]
        dv = pb - pa
        if d == "H": r.append(dv[1] / SIG_DIR)
        elif d == "V": r.append(dv[0] / SIG_DIR)
        elif d == "A": r.append((dv[0] * uA[1] - dv[1] * uA[0]) / SIG_DIR)
        elif d == "B": r.append((dv[0] * uA[0] + dv[1] * uA[1]) / SIG_DIR)
        ln = np.linalg.norm(dv)
        r.append((ln - L) / SIG_TAPE if L else (ln - PRIOR[name]) / SIG_PHOTO)
    for ea, eb, th in WALLS:
        a1 = edge_pts(P, ea)[0]; n = normal_out(P, ea)
        for q in edge_pts(P, eb): r.append((n @ (q - a1) - th) / SIG_WALL)
    for ea, target, dist, sig in OFFSETS:
        a1, a2 = edge_pts(P, ea); n = line_normal(a1, a2)
        pts = [np.mean(edge_pts(P, target[4:]), axis=0)] if target.startswith("mid:") else (edge_pts(P, target) if target in E else [P[VI[target]]])
        for q in pts: r.append((abs(n @ (q - a1)) - dist) / sig)
    r.append((P[VI["S_ne"]][1] - P[VI["O_nw"]][1]) / 0.05)
    R = sc * np.array([[np.cos(phi), -np.sin(phi)], [np.sin(phi), np.cos(phi)]])
    for ename, m1, m2 in LIDAR:
        q1, q2 = R @ np.array(m1) + t, R @ np.array(m2) + t
        n = line_normal(q1, q2)
        for q in edge_pts(P, ename): r.append((n @ (q - q1)) / SIG_LIDAR)
    return np.array(r)

def jacobian(f, p, h=1e-6):
    r0 = f(p); J = np.empty((len(r0), len(p)))
    for i in range(len(p)):
        q = p.copy(); q[i] += h; J[:, i] = (f(q) - r0) / h
    return r0, J

def solve():
    p = np.zeros(2 * NV + 5)
    for v in V: p[2 * VI[v]:2 * VI[v] + 2] = photo_m(PX[v])
    p[IA] = np.radians(19.5); p[IPHI] = np.radians(-2.0); p[ISC] = 1.0
    R = np.array([[np.cos(p[IPHI]), -np.sin(p[IPHI])], [np.sin(p[IPHI]), np.cos(p[IPHI])]])
    p[ITX:ITY + 1] = -(R @ np.array([11.55, 0.27]))
    lam = 1e-3
    for it in range(200):
        r, J = jacobian(residuals, p)
        cost = r @ r
        A = J.T @ J; g = J.T @ r
        while True:
            step = np.linalg.solve(A + lam * np.diag(np.diag(A) + 1e-9), -g)
            r2 = residuals(p + step)
            if r2 @ r2 < cost: p = p + step; lam = max(lam / 3, 1e-9); break
            lam *= 4
            if lam > 1e9: break
        if lam > 1e9 or abs(cost - r2 @ r2) < 1e-9 * max(cost, 1): break
    r, J = jacobian(residuals, p)
    C = np.linalg.pinv(J.T @ J)
    return p, r, J, C

def edge_sigma(p, C, name):
    def f(q):
        P = unpack(q)[0]; a, b = edge_pts(P, name); return np.linalg.norm(b - a)
    g = np.array([(f(np.r_[p[:i], p[i] + 1e-6, p[i + 1:]]) - f(p)) / 1e-6 for i in range(len(p))])
    return float(np.sqrt(max(g @ C @ g, 0)))

def area(poly):
    x, y = poly[:, 0], poly[:, 1]
    return float(abs(np.dot(x, np.roll(y, -1)) - np.dot(y, np.roll(x, -1))) / 2)

def offset_polygon(P, room):
    """Outer boundary of a room's walls: each face pushed outward by its wall thickness, mitred."""
    names = ROOMS[room]
    pts = [P[VI[v]] for v in names]
    sgn = orientation(P, room)
    lines = []
    for i in range(len(names)):
        a, b = pts[i], pts[(i + 1) % len(names)]
        e = next(e for e in EDGES if {e[1], e[2]} == {names[i], names[(i + 1) % len(names)]})
        n = line_normal(a, b) * sgn
        lines.append((a - n * e[5], b - n * e[5]))
    out = []
    for i in range(len(lines)):
        (a1, a2), (b1, b2) = lines[i - 1], lines[i]
        d1, d2 = a2 - a1, b2 - b1
        den = d1[0] * d2[1] - d1[1] * d2[0]
        if abs(den) < 1e-9: out.append(b1); continue
        s = ((b1[0] - a1[0]) * d2[1] - (b1[1] - a1[1]) * d2[0]) / den
        out.append(a1 + d1 * s)
    return np.array(out)

def balcony(P, al):
    """Balcony slab from the outer faces: front edge on the living front line, kink in line with the
    office/second-bedroom partition, then on the slant to the second bedroom's west wall line."""
    uA = np.array([np.cos(al), np.sin(al)]); uB = np.array([-np.sin(al), np.cos(al)])
    def isect(p, d, q, e):
        den = d[0] * e[1] - d[1] * e[0]
        s = ((q[0] - p[0]) * e[1] - (q[1] - p[1]) * e[0]) / den
        return p + d * s
    Lnw, Onw, One, Sne, Snw, Sw = (P[VI[k]] for k in ("L_nw", "O_nw", "O_ne", "S_ne", "S_nw", "S_w"))
    y_front = Lnw[1] - T_EXT
    x_ret = Lnw[0] - T_EXT
    y_off = Onw[1] - T_EXT
    p1 = np.array([x_ret, y_front])
    p2 = np.array([Onw[0] - T_INT / 2, y_front])
    sn_out = Sne + line_normal(Sne, Snw) * -T_EXT if line_normal(Sne, Snw)[1] > 0 else Sne + line_normal(Sne, Snw) * T_EXT
    sw_out_pt = Snw + np.array([-T_EXT, 0]) / 1.0
    sw_line_pt = isect(Sw, uB, Snw + line_normal(Snw, Sw) * (T_EXT if line_normal(Snw, Sw)[0] < 0 else -T_EXT), uA)
    p3 = isect(p2, uA, sw_line_pt, uB)
    p4 = isect(sn_out, uA, sw_line_pt, uB)
    p5 = isect(sn_out, uA, np.array([0, y_off]), np.array([1, 0]))
    p6 = np.array([x_ret, y_off])
    return np.array([p1, p2, p3, p4, p5, p6])

if __name__ == "__main__":
    p, r, J, C = solve()
    P, al, phi, t, sc = unpack(p)
    out = {"alpha_deg": float(np.degrees(al)), "lidar_phi_deg": float(np.degrees(phi)), "lidar_t": t.tolist(), "lidar_scale": float(sc),
           "vertices": {v: P[VI[v]].tolist() for v in V}, "edges": {}, "rooms": {}, "walls_outer": {}, "balcony": balcony(P, al).tolist()}
    print(f"alpha {np.degrees(al):.2f} deg   lidar rot {np.degrees(phi):.2f} deg scale {sc:.4f}   cost {r @ r:.1f} over {len(r)} residuals")
    print(f"{'edge':6} {'dir':3} {'taped':>7} {'solved':>7} {'sigma':>6} {'photo':>6}")
    for name, a, b, d, L, th in EDGES:
        pa, pb = P[VI[a]], P[VI[b]]; ln = float(np.linalg.norm(pb - pa)); s = edge_sigma(p, C, name)
        out["edges"][name] = {"from": a, "to": b, "dir": d, "taped": L, "length": ln, "sigma": s, "photo": PRIOR[name], "thickness": th}
        flag = "" if s < 0.03 else ("  <- photo only" if s > 0.08 else "  <- lidar")
        print(f"{name:6} {d:3} {L if L else '':>7} {ln:7.3f} {s:6.3f} {PRIOR[name]:6.2f}{flag}")
    print("\ntape residuals (solved - taped, mm):")
    out["tape_residuals"] = {}
    for name, a, b, d, L, th in EDGES:
        if L:
            out["tape_residuals"][name] = out["edges"][name]["length"] - L
            print(f"  {name:6} {1000 * out['tape_residuals'][name]:+6.0f}")
    for ea, target, dist, sig in OFFSETS:
        a1, a2 = edge_pts(P, ea); n = line_normal(a1, a2)
        q = np.mean(edge_pts(P, target[4:]), axis=0) if target.startswith("mid:") else (edge_pts(P, target)[0] if target in E else P[VI[target]])
        out["tape_residuals"][f"{ea}->{target}"] = abs(n @ (q - a1)) - dist
        print(f"  {ea}->{target}: {1000 * out['tape_residuals'][f'{ea}->{target}']:+6.0f}")
    print("\nlidar residuals (mm, per endpoint):")
    R = sc * np.array([[np.cos(phi), -np.sin(phi)], [np.sin(phi), np.cos(phi)]])
    for ename, m1, m2 in LIDAR:
        q1, q2 = R @ np.array(m1) + t, R @ np.array(m2) + t; n = line_normal(q1, q2)
        print(f"  {ename:5} " + " ".join(f"{1000 * (n @ (q - q1)):+5.0f}" for q in edge_pts(P, ename)))
    plan2020 = {"Living room": 18.59, "Office": 7.07, "Second bedroom": 10.24, "Bedroom": 12.40, "Kitchen": 11.83, "Bathroom": 3.96, "Hall": 8.90}
    print("\nareas:")
    for room, names in ROOMS.items():
        poly = np.array([P[VI[v]] for v in names]); A = area(poly)
        out["rooms"][room] = {"poly": poly.tolist(), "area": A, "plan2020": plan2020.get(room)}
        out["walls_outer"][room] = offset_polygon(P, room).tolist()
        print(f"  {room:15} {A:6.2f}  plan {plan2020.get(room, '')}")
    print(f"  balcony        {area(balcony(P, al)):6.2f}")
    os.makedirs(OUT, exist_ok=True)
    json.dump(out, open(os.path.join(OUT, "plan.json"), "w"), indent=1)
