//! Synthetic homes with known nodes and thicknesses. Readings are generated from the true
//! geometry: every corner-to-corner distance within a room, and across a wall between rooms that
//! meet at a node. Exact readings recover the truth; noisy readings land within three sigma of it.

use floorplan_solver::{plan, solve, Measurements};
use rand::rngs::SmallRng;
use rand::{Rng, SeedableRng};
use serde_json::{json, Map, Value};

struct Home {
    nodes: Vec<(&'static str, [f64; 2])>,
    /// Id, nodes, thickness parameter (`None` for a virtual wall).
    walls: Vec<(&'static str, [&'static str; 2], Option<&'static str>)>,
    /// Id, true value, whether a tape reading of it is in the file.
    params: Vec<(&'static str, f64, bool)>,
    /// Id, outdoor, nodes in order.
    rooms: Vec<(&'static str, bool, Vec<&'static str>)>,
    constraints: Vec<Value>,
    /// Angle parameters in degrees: id, true value.
    angles: Vec<(&'static str, f64)>,
    openings: Value,
}

fn at(h: &Home, n: &str) -> [f64; 2] {
    h.nodes.iter().find(|(id, _)| *id == n).unwrap().1
}

fn half(h: &Home, a: &str, b: &str) -> f64 {
    let (_, _, t) = h
        .walls
        .iter()
        .find(|(_, n, _)| (n[0] == a && n[1] == b) || (n[0] == b && n[1] == a))
        .unwrap_or_else(|| panic!("no wall {a}-{b}"));
    t.map_or(0.0, |t| h.params.iter().find(|p| p.0 == t).unwrap().1 / 2.0)
}

/// Where the room-side faces of a room's two walls at a node meet; the node moved onto the faces
/// by the mean half thickness where the walls are in line.
fn corner(h: &Home, loop_: &[&str], k: usize) -> [f64; 2] {
    let len = loop_.len();
    let pts: Vec<[f64; 2]> = loop_.iter().map(|n| at(h, n)).collect();
    let area2: f64 = (0..len)
        .map(|i| {
            let (p, q) = (pts[i], pts[(i + 1) % len]);
            p[0] * q[1] - q[0] * p[1]
        })
        .sum();
    let s = area2.signum();
    let normal = |p: [f64; 2], q: [f64; 2]| {
        let (dx, dy) = (q[0] - p[0], q[1] - p[1]);
        let l = dx.hypot(dy);
        [-dy / l * s, dx / l * s]
    };
    let (prev, node, next) = (loop_[(k + len - 1) % len], loop_[k], loop_[(k + 1) % len]);
    let m1 = normal(at(h, prev), at(h, node));
    let m2 = normal(at(h, node), at(h, next));
    let (h1, h2) = (half(h, prev, node), half(h, node, next));
    let det = m1[0] * m2[1] - m1[1] * m2[0];
    let p = at(h, node);
    let v = if det.abs() < 1e-9 {
        let hm = (h1 + h2) / 2.0;
        [hm * m1[0], hm * m1[1]]
    } else {
        [
            (h1 * m2[1] - h2 * m1[1]) / det,
            (h2 * m1[0] - h1 * m2[0]) / det,
        ]
    };
    [p[0] + v[0], p[1] + v[1]]
}

/// A corner: room and node.
type Span = (&'static str, &'static str);

/// Every pair of corners that a tape spans: within a room, or across a wall at a shared node.
fn spans(h: &Home) -> Vec<(Span, Span, f64)> {
    let mut corners = Vec::new();
    for (r, _, l) in &h.rooms {
        for (k, n) in l.iter().enumerate() {
            corners.push((*r, *n, corner(h, l, k)));
        }
    }
    let mut out = Vec::new();
    for i in 0..corners.len() {
        for j in i + 1..corners.len() {
            let (a, b) = (corners[i], corners[j]);
            if a.0 != b.0 && a.1 != b.1 {
                continue;
            }
            let d = (a.2[0] - b.2[0]).hypot(a.2[1] - b.2[1]);
            if d > 0.01 {
                out.push(((a.0, a.1), (b.0, b.1), d));
            }
        }
    }
    out
}

/// The home as measurements.json, with every reading drawn by `noise(sigma)`.
fn measurements(h: &Home, sigma: f64, noise: &mut dyn FnMut(f64) -> f64) -> String {
    let nudge = [[0.03, -0.02], [-0.02, 0.025], [0.015, 0.03], [-0.03, -0.01]];
    let nodes: Map<String, Value> = h
        .nodes
        .iter()
        .enumerate()
        .map(|(i, (id, p))| {
            let d = if i == 0 { [-p[0], -p[1]] } else { nudge[i % 4] };
            (id.to_string(), json!({"at": [p[0] + d[0], p[1] + d[1]]}))
        })
        .collect();
    let walls: Map<String, Value> = h
        .walls
        .iter()
        .map(|(id, n, t)| {
            let v = match t {
                Some(t) => json!({"nodes": n, "thickness": t}),
                None => json!({"nodes": n, "kind": "virtual"}),
            };
            (id.to_string(), v)
        })
        .collect();
    let mut params: Map<String, Value> = h
        .params
        .iter()
        .map(|(id, v, read)| {
            let p = if *read {
                json!({"value": v + noise(sigma), "source": "tape"})
            } else {
                json!({"initial": v + 0.05})
            };
            (id.to_string(), p)
        })
        .collect();
    for (id, deg) in &h.angles {
        params.insert(id.to_string(), json!({"unit": "deg", "initial": deg + 3.0}));
    }
    params.insert("height".into(), json!({"value": 2.4, "source": "tape"}));
    let rooms: Map<String, Value> = h
        .rooms
        .iter()
        .map(|(id, outdoor, l)| {
            let kind = if *outdoor { "outdoor" } else { "indoor" };
            (
                id.to_string(),
                json!({"name": id, "kind": kind, "nodes": l}),
            )
        })
        .collect();
    let dims: Map<String, Value> = spans(h)
        .into_iter()
        .enumerate()
        .map(|(i, (a, b, d))| {
            let v = json!({"from": {"room": a.0, "node": a.1}, "to": {"room": b.0, "node": b.1},
                           "value": d + noise(sigma), "source": "tape"});
            (format!("d{i}"), v)
        })
        .collect();
    json!({
        "name": "synthetic", "origin": h.nodes[0].0,
        "settings": {"complete_sigma": 0.05, "constraint_sigma": 0.002},
        "sources": {"tape": {"kind": "tape", "sigma": sigma}, "site": {"kind": "site"}},
        "parameters": params,
        "floors": {"ground": {"name": "G", "elevation": 0, "height": "height",
                              "nodes": nodes, "walls": walls, "rooms": rooms, "openings": h.openings}},
        "constraints": h.constraints,
        "dimensions": dims,
    })
    .to_string()
}

fn site(v: Value) -> Value {
    let mut v = v;
    v["source"] = json!("site");
    v
}

/// Two rooms side by side, sharing one wall.
fn rectangles() -> Home {
    Home {
        nodes: vec![
            ("a", [0.0, 0.0]),
            ("b", [3.0, 0.0]),
            ("c", [5.5, 0.0]),
            ("d", [5.5, -4.0]),
            ("e", [3.0, -4.0]),
            ("f", [0.0, -4.0]),
        ],
        walls: vec![
            ("ab", ["a", "b"], Some("ext")),
            ("bc", ["b", "c"], Some("ext")),
            ("cd", ["c", "d"], Some("ext")),
            ("de", ["d", "e"], Some("ext")),
            ("ef", ["e", "f"], Some("ext")),
            ("fa", ["f", "a"], Some("ext")),
            ("be", ["b", "e"], Some("int")),
        ],
        params: vec![("ext", 0.35, true), ("int", 0.12, false)],
        rooms: vec![
            ("west", false, vec!["a", "b", "e", "f"]),
            ("east", false, vec!["b", "c", "d", "e"]),
        ],
        constraints: vec![site(json!({"kind": "horizontal", "wall": "ab"}))],
        angles: vec![],
        openings: json!({}),
    }
}

/// A partition ending on a spine wall that splits there into two walls held collinear: the
/// T-junction.
fn tee() -> Home {
    Home {
        nodes: vec![
            ("a", [0.0, 0.0]),
            ("b", [4.0, 0.0]),
            ("c", [7.0, 0.0]),
            ("d", [7.0, -4.0]),
            ("e", [7.0, -6.0]),
            ("f", [0.0, -6.0]),
            ("g", [0.0, -4.0]),
            ("m", [4.0, -4.0]),
        ],
        walls: vec![
            ("ab", ["a", "b"], Some("ext")),
            ("bc", ["b", "c"], Some("ext")),
            ("cd", ["c", "d"], Some("ext")),
            ("de", ["d", "e"], Some("ext")),
            ("ef", ["e", "f"], Some("ext")),
            ("fg", ["f", "g"], Some("ext")),
            ("ga", ["g", "a"], Some("ext")),
            ("bm", ["b", "m"], Some("int")),
            ("gm", ["g", "m"], Some("spine")),
            ("md", ["m", "d"], Some("spine")),
        ],
        params: vec![
            ("ext", 0.3, true),
            ("int", 0.1, false),
            ("spine", 0.15, false),
        ],
        rooms: vec![
            ("r1", false, vec!["a", "b", "m", "g"]),
            ("r2", false, vec!["b", "c", "d", "m"]),
            ("r3", false, vec!["g", "m", "d", "e", "f"]),
        ],
        constraints: vec![
            site(json!({"kind": "horizontal", "wall": "ab"})),
            site(json!({"kind": "collinear", "walls": ["gm", "md"]})),
            site(json!({"kind": "collinear", "walls": ["ab", "bc"]})),
            site(json!({"kind": "collinear", "walls": ["cd", "de"]})),
        ],
        angles: vec![],
        openings: json!({}),
    }
}

/// A room with one wall at a measured angle: the west wall, walked from `d` to `a`, runs at 106
/// degrees from plan x.
fn angled() -> Home {
    let deg: f64 = 106.0;
    let (dx, dy) = (-3.5 / deg.to_radians().tan(), 3.5);
    Home {
        nodes: vec![
            ("a", [0.0, 0.0]),
            ("b", [5.0, 0.0]),
            ("c", [5.0, -3.5]),
            ("d", [dx, -dy]),
        ],
        walls: vec![
            ("ab", ["a", "b"], Some("ext")),
            ("bc", ["b", "c"], Some("ext")),
            ("cd", ["c", "d"], Some("ext")),
            ("da", ["d", "a"], Some("ext")),
        ],
        params: vec![("ext", 0.25, true)],
        rooms: vec![("r", false, vec!["a", "b", "c", "d"])],
        constraints: vec![
            site(json!({"kind": "horizontal", "wall": "ab"})),
            site(json!({"kind": "angle", "wall": "da", "parameter": "slant"})),
        ],
        angles: vec![("slant", deg)],
        openings: json!({}),
    }
}

/// A room whose east side is two walls of different thickness held flush, each ending at its own
/// node on the wall that crosses them; an outdoor room closed by virtual walls; openings.
fn flush_outdoor() -> Home {
    Home {
        nodes: vec![
            ("a", [0.0, 0.0]),
            ("b", [4.0, 0.0]),
            ("e1", [4.0, -1.0]),
            ("e2", [3.9, -1.0]),
            ("c", [3.9, -3.0]),
            ("d", [0.0, -3.0]),
            ("f", [6.0, -1.0]),
            ("g", [6.0, -3.0]),
            ("h", [6.0, 0.0]),
        ],
        walls: vec![
            ("ab", ["a", "b"], Some("t1")),
            ("be1", ["b", "e1"], Some("t1")),
            ("e1e2", ["e1", "e2"], Some("t1")),
            ("e2c", ["e2", "c"], Some("t2")),
            ("cd", ["c", "d"], Some("t1")),
            ("da", ["d", "a"], Some("t1")),
            ("e1f", ["e1", "f"], Some("t1")),
            ("fg", ["f", "g"], Some("t1")),
            ("gc", ["g", "c"], Some("t1")),
            ("bh", ["b", "h"], None),
            ("hf", ["h", "f"], None),
        ],
        params: vec![("t1", 0.3, true), ("t2", 0.1, false)],
        rooms: vec![
            ("r1", false, vec!["a", "b", "e1", "e2", "c", "d"]),
            ("r2", false, vec!["e2", "e1", "f", "g", "c"]),
            ("r3", true, vec!["b", "h", "f", "e1"]),
        ],
        constraints: vec![
            site(json!({"kind": "horizontal", "wall": "ab"})),
            site(json!({"kind": "vertical", "wall": "be1"})),
            site(json!({"kind": "collinear", "walls": ["e1f", "e1e2"]})),
            site(json!({"kind": "collinear", "walls": ["cd", "gc"]})),
            site(
                json!({"kind": "flush", "faces": [{"room": "r1", "wall": "be1"},
                                                    {"room": "r1", "wall": "e2c"}]}),
            ),
        ],
        angles: vec![],
        openings: json!({
            "win": {"wall": "ab", "kind": "window", "from": {"room": "r1", "node": "a"},
                    "offset": {"value": 1.0, "source": "tape"}, "width": {"value": 1.2, "source": "tape"},
                    "height": {"value": 1.1, "source": "tape"}, "sill": {"value": 0.9, "source": "tape"}},
            "door": {"wall": "e2c", "kind": "door", "from": {"room": "r1", "node": "e2"},
                     "offset": {"value": 0.4, "source": "tape"}, "width": {"value": 0.8, "source": "tape"},
                     "height": {"parameter": "height"}, "leaves": 1, "motion": "hinged",
                     "into": "r2", "hinge": "c"}
        }),
    }
}

fn homes() -> Vec<(&'static str, Home)> {
    vec![
        ("rectangles", rectangles()),
        ("tee", tee()),
        ("angled", angled()),
        ("flush_outdoor", flush_outdoor()),
    ]
}

#[test]
fn exact_readings_recover_the_truth() {
    for (name, h) in homes() {
        let m = Measurements::from_json(&measurements(&h, 0.001, &mut |_| 0.0))
            .unwrap_or_else(|e| panic!("{name}: {e}"));
        let sol = solve(&m).unwrap();
        for (id, p) in &h.nodes {
            let (x, _) = sol.node(id).unwrap();
            let err = (x[0] - p[0]).hypot(x[1] - p[1]);
            assert!(err < 1e-6, "{name}: node {id} off by {err:e}");
        }
        for (id, v, _) in &h.params {
            let (x, _) = plan::parameter(&m, &sol, id).unwrap();
            assert!((x - v).abs() < 1e-6, "{name}: {id} = {x}, true {v}");
        }
        // An angle error moves the far end of a 5 m wall by its error in radians times 5 m.
        for (id, deg) in &h.angles {
            let (x, _) = plan::parameter(&m, &sol, id).unwrap();
            let moved = (x - deg).to_radians().abs() * 5.0;
            assert!(moved < 1e-6, "{name}: {id} = {x}, true {deg}");
        }
    }
}

/// Standard normal draws by Box-Muller.
fn gaussian(rng: &mut SmallRng) -> f64 {
    let u: f64 = rng.random_range(f64::EPSILON..1.0);
    let v: f64 = rng.random();
    (-2.0 * u.ln()).sqrt() * (std::f64::consts::TAU * v).cos()
}

#[test]
fn noisy_readings_land_within_three_sigma() {
    let mut rng = SmallRng::seed_from_u64(20261208);
    for (name, h) in homes() {
        for _ in 0..5 {
            let text = measurements(&h, 0.01, &mut |s| s * gaussian(&mut rng));
            let m = Measurements::from_json(&text).unwrap();
            let sol = solve(&m).unwrap();
            for (id, p) in &h.nodes {
                let (x, sigma) = sol.node(id).unwrap();
                let err = (x[0] - p[0]).hypot(x[1] - p[1]);
                assert!(
                    err <= 3.0 * sigma + 1e-9,
                    "{name}: node {id} off by {err} at sigma {sigma}"
                );
            }
            for (id, v, _) in &h.params {
                let (x, s) = plan::parameter(&m, &sol, id).unwrap();
                let s = s.unwrap();
                assert!(
                    (x - v).abs() <= 3.0 * s,
                    "{name}: {id} = {x} ± {s}, true {v}"
                );
            }
        }
    }
}

#[test]
fn openings_carry_their_readings_into_the_plan() {
    let h = flush_outdoor();
    let m = Measurements::from_json(&measurements(&h, 0.001, &mut |_| 0.0)).unwrap();
    let sol = solve(&m).unwrap();
    let out = plan::plan_json(&m, &sol);
    let openings = &out["floors"]["ground"]["openings"];
    assert_eq!(openings["win"]["sill"]["value"], json!(0.9));
    assert_eq!(openings["win"]["sill"]["evidence"], json!(["tape"]));
    assert!(openings["win"].get("leaves").is_none());
    assert_eq!(openings["door"]["height"]["value"], json!(2.4));
    assert_eq!(openings["door"]["into"], json!("r2"));
    assert_eq!(
        openings["door"]["from"],
        json!({"room": "r1", "node": "e2"})
    );
}

#[test]
fn the_outdoor_room_is_bounded_by_outer_faces_and_virtual_lines() {
    let h = flush_outdoor();
    let m = Measurements::from_json(&measurements(&h, 0.001, &mut |_| 0.0)).unwrap();
    let sol = solve(&m).unwrap();
    let area = plan::polygon_area(&sol.inner("r3").unwrap());
    assert!((area - (6.0 - 4.15) * 0.85).abs() < 1e-6, "{area}");
}
