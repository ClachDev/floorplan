//! Ground truth: a three-room plan built from wall centrelines and thicknesses, measured on its
//! inner faces.
//!
//! Rooms A and B sit side by side north of a corridor C. A partition (`t_int`) divides A from B,
//! a corridor wall (`t_hall`) divides both from C, and exterior walls (`t_ext`) surround them. The
//! west wall is slanted at `alpha`. A's north wall is set back, so B's west face is exterior where
//! it faces outdoors (`B_w1`) and interior where it faces A (`B_w2`); their shared corner `B_wb`
//! lies on the outer face of A's north wall.
//!
//! Each room has its own corners on its inner faces, so one centreline vertex is two or more
//! room corners a wall thickness apart. The sketch places every corner on its centreline vertex,
//! as the 2020 plan picks do. The readings are computed here from the geometry, independently of
//! the solver's residuals: tape lengths and distances inside one room, lidar segments along
//! inner faces, and plan-image picks of inner corners. No tape crosses a wall: `t_ext` and `t_int`
//! are taped at reveals, and `t_hall` is assumed, so the lidar, which sees both faces of the
//! corridor wall, measures it.

use floorplan_solver::{fit, graph, plan, solve, Measurements, ResidualOrigin, Solution};
use serde_json::{json, Value};

type P = [f64; 2];

const T_EXT: f64 = 0.40;
const T_INT: f64 = 0.10;
const T_HALL: f64 = 0.25;
/// Centrelines: A's north wall, B's north wall, the partition, the corridor wall, the east wall,
/// the south wall. The west wall runs through (0, Y_AN) with slope `WEST_SLOPE` (dx per dy).
const Y_AN: f64 = 1.5;
const Y_BN: f64 = 0.0;
const X_PART: f64 = 4.0;
const Y_CORR: f64 = 4.0;
const X_E: f64 = 7.0;
const Y_S: f64 = 6.0;
const WEST_SLOPE: f64 = 0.15;
/// Map to plan: `plan = s R(phi) map + t`, as `[phi, tx, ty, s]`.
const MAP: [f64; 4] = [0.05, 1.2, -0.7, 0.98];
const ORIGIN: &str = "B_ne";
const TAPE: f64 = 0.01;
const LIDAR: f64 = 0.10;

const ROOMS: [(&str, &[&str]); 3] = [
    ("a", &["A_nw", "A_ne", "A_se", "A_sw"]),
    ("b", &["B_nw", "B_ne", "B_se", "B_sw", "B_wb"]),
    ("c", &["C_nw", "C_ne", "C_se", "C_sw"]),
];
/// Face, from, to, room, thickness, kind.
const FACES: [(&str, &str, &str, &str, &str, &str); 13] = [
    ("A_n", "A_nw", "A_ne", "a", "t_ext", "exterior"),
    ("A_e", "A_ne", "A_se", "a", "t_int", "interior"),
    ("A_s", "A_se", "A_sw", "a", "t_hall", "interior"),
    ("A_w", "A_sw", "A_nw", "a", "t_ext", "exterior"),
    ("B_n", "B_nw", "B_ne", "b", "t_ext", "exterior"),
    ("B_e", "B_ne", "B_se", "b", "t_ext", "exterior"),
    ("B_s", "B_se", "B_sw", "b", "t_hall", "interior"),
    ("B_w2", "B_sw", "B_wb", "b", "t_int", "interior"),
    ("B_w1", "B_wb", "B_nw", "b", "t_ext", "exterior"),
    ("C_n", "C_nw", "C_ne", "c", "t_hall", "interior"),
    ("C_e", "C_ne", "C_se", "c", "t_ext", "exterior"),
    ("C_s", "C_se", "C_sw", "c", "t_ext", "exterior"),
    ("C_w", "C_sw", "C_nw", "c", "t_ext", "exterior"),
];

fn west_centre(y: f64) -> P {
    [WEST_SLOPE * (y - Y_AN), y]
}

/// The point at height `y` on the west wall's inner face, half a thickness east of its centreline.
fn west_inner(y: f64) -> P {
    let l = WEST_SLOPE.hypot(1.0);
    let n = [1.0 / l, -WEST_SLOPE / l];
    let p = [n[0] * T_EXT / 2.0, Y_AN + n[1] * T_EXT / 2.0];
    [p[0] + WEST_SLOPE * (y - p[1]), y]
}

/// Inner corners, unshifted.
fn inner(c: &str) -> P {
    let (a_n, a_s) = (Y_AN + T_EXT / 2.0, Y_CORR - T_HALL / 2.0);
    let (a_e, b_w) = (X_PART - T_INT / 2.0, X_PART + T_INT / 2.0);
    let (b_n, east, c_n, c_s) = (
        Y_BN + T_EXT / 2.0,
        X_E - T_EXT / 2.0,
        Y_CORR + T_HALL / 2.0,
        Y_S - T_EXT / 2.0,
    );
    match c {
        "A_nw" => west_inner(a_n),
        "A_ne" => [a_e, a_n],
        "A_se" => [a_e, a_s],
        "A_sw" => west_inner(a_s),
        "B_nw" => [b_w, b_n],
        "B_ne" => [east, b_n],
        "B_se" => [east, a_s],
        "B_sw" => [b_w, a_s],
        "B_wb" => [b_w, Y_AN - T_EXT / 2.0],
        "C_nw" => west_inner(c_n),
        "C_ne" => [east, c_n],
        "C_se" => [east, c_s],
        "C_sw" => west_inner(c_s),
        _ => unreachable!("{c}"),
    }
}

/// The centreline vertex each corner belongs to, unshifted.
fn centre(c: &str) -> P {
    match c {
        "A_nw" => west_centre(Y_AN),
        "A_ne" | "B_wb" => [X_PART, Y_AN],
        "A_se" | "B_sw" => [X_PART, Y_CORR],
        "A_sw" | "C_nw" => west_centre(Y_CORR),
        "B_nw" => [X_PART + T_INT / 2.0 - T_EXT / 2.0, Y_BN],
        "B_ne" => [X_E, Y_BN],
        "B_se" | "C_ne" => [X_E, Y_CORR],
        "C_se" => [X_E, Y_S],
        "C_sw" => west_centre(Y_S),
        _ => unreachable!("{c}"),
    }
}

fn shift(p: P) -> P {
    let o = inner(ORIGIN);
    [p[0] - o[0], p[1] - o[1]]
}

fn corner(c: &str) -> P {
    shift(inner(c))
}

fn face(f: &str) -> (P, P) {
    let (_, a, b, ..) = FACES.iter().find(|x| x.0 == f).unwrap();
    (corner(a), corner(b))
}

fn length(f: &str) -> f64 {
    let (a, b) = face(f);
    (b[0] - a[0]).hypot(b[1] - a[1])
}

/// Perpendicular distance from a face's line to a point.
fn distance(f: &str, q: P) -> f64 {
    let (a, b) = face(f);
    let (d, l) = ([b[0] - a[0], b[1] - a[1]], (b[0] - a[0]).hypot(b[1] - a[1]));
    ((q[0] - a[0]) * d[1] - (q[1] - a[1]) * d[0]).abs() / l
}

fn midpoint(f: &str) -> P {
    let (a, b) = face(f);
    [(a[0] + b[0]) / 2.0, (a[1] + b[1]) / 2.0]
}

/// The slant of the west faces, radians, modulo pi.
fn alpha() -> f64 {
    let (a, b) = face("A_w");
    (b[1] - a[1]).atan2(b[0] - a[0])
}

fn to_map(p: P) -> P {
    let [phi, tx, ty, s] = MAP;
    let (sn, c) = phi.sin_cos();
    let w = [(p[0] - tx) / s, (p[1] - ty) / s];
    [c * w[0] + sn * w[1], -sn * w[0] + c * w[1]]
}

struct Rng(u64);

impl Rng {
    fn uniform(&mut self) -> f64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^= z >> 31;
        ((z >> 11) as f64 + 0.5) / (1u64 << 53) as f64
    }

    fn normal(&mut self) -> f64 {
        let (u, v) = (self.uniform(), self.uniform());
        (-2.0 * u.ln()).sqrt() * (std::f64::consts::TAU * v).cos()
    }
}

struct Survey {
    plan_image: bool,
    /// Sigma of the origin and of every constraint. The truth meets them exactly, so a noisy
    /// survey holds them near-exact.
    constraint_sigma: Option<f64>,
}

fn measurements(s: &Survey, mut rng: Option<&mut Rng>) -> Measurements {
    let mut noise = |sigma: f64| rng.as_mut().map_or(0.0, |r| sigma * r.normal());

    let mut constraints = Vec::new();
    let mut relation = |v: Value| {
        let mut v = v;
        v["basis"] = json!("observed");
        v["source"] = json!("site");
        constraints.push(v);
    };
    for f in ["A_n", "A_s", "B_n", "B_s", "C_n", "C_s"] {
        relation(json!({"kind": "horizontal", "face": f}));
    }
    for f in ["A_e", "B_e", "B_w1", "B_w2", "C_e"] {
        relation(json!({"kind": "vertical", "face": f}));
    }
    for f in ["A_w", "C_w"] {
        relation(json!({"kind": "angle", "face": f, "param": "alpha"}));
    }
    for pair in [["A_s", "B_s"], ["B_e", "C_e"], ["A_w", "C_w"]] {
        relation(json!({"kind": "collinear", "faces": pair}));
    }
    for (pair, t) in [
        (["A_e", "B_w2"], "t_int"),
        (["A_s", "C_n"], "t_hall"),
        (["B_s", "C_n"], "t_hall"),
    ] {
        relation(json!({"kind": "parallel_offset", "faces": pair, "thickness": t}));
    }
    relation(json!({"kind": "point_on_face", "point": "B_wb", "face": "A_n", "offset": "t_ext"}));

    let mut dimensions = Vec::new();
    for f in ["A_n", "A_e", "B_n", "B_e", "B_w1", "C_e", "C_s"] {
        dimensions.push(json!({
            "kind": "length", "face": f, "value": length(f) + noise(TAPE), "sigma": TAPE, "source": "tape"
        }));
    }
    // Every tape runs inside one room: across the corridor, and square from a face to a corner.
    dimensions.push(json!({
        "kind": "distance", "from": "C_n", "to": "C_s",
        "value": distance("C_n", midpoint("C_s")) + noise(TAPE), "sigma": TAPE, "source": "tape"
    }));
    for (from, to) in [("A_e", "A_nw"), ("B_s", "B_wb")] {
        dimensions.push(json!({
            "kind": "distance", "from": from, "to": to,
            "value": distance(from, corner(to)) + noise(TAPE), "sigma": TAPE, "source": "tape"
        }));
    }
    let (p, q) = (corner("C_nw"), corner("C_se"));
    dimensions.push(json!({
        "kind": "between", "a": "C_nw", "b": "C_se",
        "value": (q[0] - p[0]).hypot(q[1] - p[1]) + noise(TAPE), "sigma": TAPE, "source": "tape"
    }));

    let mut segments = Vec::new();
    for (f, ..) in FACES.iter().filter(|x| x.0 != "B_w1") {
        let (a, b) = face(f);
        let (ma, mb) = (to_map(a), to_map(b));
        let l = (mb[0] - ma[0]).hypot(mb[1] - ma[1]);
        let n = [-(mb[1] - ma[1]) / l, (mb[0] - ma[0]) / l];
        let (ea, eb) = (noise(LIDAR) / MAP[3], noise(LIDAR) / MAP[3]);
        segments.push(json!({
            "face": f,
            "a": [ma[0] + ea * n[0], ma[1] + ea * n[1]],
            "b": [mb[0] + eb * n[0], mb[1] + eb * n[1]],
        }));
    }
    let o = to_map([0.0, 0.0]);
    let mut references = json!({
        "map": {
            "kind": "occupancy_map", "image": "map.png", "resolution": 0.05, "sigma": LIDAR,
            "initial": {"rotation_deg": 0.0, "scale": 1.0, "origin_at": [o[0] + 0.3, o[1] - 0.2]},
            "segments": segments
        }
    });
    if s.plan_image {
        let px = 100.0;
        let picks: serde_json::Map<String, Value> = ROOMS
            .iter()
            .flat_map(|(_, cs)| cs.iter())
            .filter(|c| **c != "B_wb")
            .map(|c| {
                let p = corner(c);
                (c.to_string(), json!([500.0 + px * p[0], 300.0 + px * p[1]]))
            })
            .collect();
        references["plan"] = json!({
            "kind": "plan_image", "image": "plan.png", "sigma": 0.12,
            "scale": [
                {"axis": "x", "from": "B_nw", "to": "B_ne", "m": length("B_n")},
                {"axis": "y", "from": "B_ne", "to": "B_se", "m": length("B_e")}
            ],
            "origin": {"corner": ORIGIN},
            "corners": picks
        });
    }

    let prior = |v: f64, sigma: f64, source: &str, noise: &mut dyn FnMut(f64) -> f64| json!({"prior": v + noise(sigma), "sigma": sigma, "source": source});
    let parameters = json!({
        "t_ext": prior(T_EXT, 0.01, "tape", &mut noise),
        "t_int": prior(T_INT, 0.005, "tape", &mut noise),
        "t_hall": prior(T_HALL, 0.05, "assumed", &mut noise),
        "alpha": {"unit": "deg", "initial": 75.0, "source": "site"},
        "ceiling": {"prior": 2.4, "sigma": 0.01, "source": "tape"}
    });

    let sketch: serde_json::Map<String, Value> = ROOMS
        .iter()
        .flat_map(|(_, cs)| cs.iter())
        .map(|c| (c.to_string(), json!(shift(centre(c)))))
        .collect();
    let rooms: serde_json::Map<String, Value> = ROOMS
        .iter()
        .map(|(id, cs)| {
            (
                id.to_string(),
                json!({"name": id.to_uppercase(), "floor": "main", "kind": "indoor", "area_id": null, "corners": cs}),
            )
        })
        .collect();
    let faces: serde_json::Map<String, Value> = FACES
        .iter()
        .map(|(f, a, b, room, t, kind)| {
            (
                f.to_string(),
                json!({"from": a, "to": b, "room": room, "thickness": t, "kind": kind}),
            )
        })
        .collect();
    let mut settings = json!({"complete_sigma": 0.05});
    let mut floors = json!({
        "main": {"name": "Main floor", "elevation": 0.0, "height": "ceiling", "origin": {"corner": ORIGIN}}
    });
    if let Some(cs) = s.constraint_sigma {
        floors["main"]["origin"]["sigma"] = json!(cs);
        settings["sigma"] = json!({"direction": cs, "offset": cs, "tape": TAPE});
    }
    let v = json!({
        "units": "m", "settings": settings, "sources": {
            "tape": {"kind": "tape"}, "site": {"kind": "site"}, "assumed": {"kind": "assumed"}
        },
        "parameters": parameters, "floors": floors, "sketch": sketch,
        "rooms": rooms, "faces": faces, "constraints": constraints, "dimensions": dimensions,
        "references": references
    });
    Measurements::from_json(&v.to_string()).unwrap()
}

fn wrap(a: f64) -> f64 {
    let pi = std::f64::consts::PI;
    (a + pi / 2.0).rem_euclid(pi) - pi / 2.0
}

/// Solved value minus truth, and the solver's sigma, for every face length and parameter.
fn errors(sol: &Solution) -> Vec<(String, f64, f64)> {
    let mut out = Vec::new();
    for (f, ..) in FACES {
        let (len, g) = sol.face_length(f).unwrap();
        out.push((f.to_string(), len - length(f), sol.sigma(&g)));
    }
    for (name, truth) in [
        ("t_ext", T_EXT),
        ("t_int", T_INT),
        ("t_hall", T_HALL),
        ("alpha", alpha()),
    ] {
        let (v, col) = sol.param(name).unwrap();
        let col = col.unwrap();
        let d = if name == "alpha" {
            wrap(v - truth)
        } else {
            v - truth
        };
        out.push((name.to_string(), d, sol.cov[(col, col)].sqrt()));
    }
    out
}

#[test]
fn exact_readings_recover_the_plan_from_centreline_sketch() {
    let m = measurements(
        &Survey {
            plan_image: true,
            constraint_sigma: None,
        },
        None,
    );
    let sol = solve(&m).unwrap();
    let f = fit(&m, &sol);
    assert!(f.ok && f.cost < 1e-12, "{f:?}");

    for (_, cs) in ROOMS {
        for c in cs {
            let (p, q) = (sol.corner(c).unwrap(), corner(c));
            let d = (p[0] - q[0]).hypot(p[1] - q[1]);
            assert!(d < 1e-6, "corner {c} is {d} m from the truth");
        }
    }
    for (name, d, _) in errors(&sol) {
        assert!(d.abs() < 1e-6, "{name} differs from the truth by {d}");
    }
    let phi = sol.map_transform("map").unwrap();
    assert!((phi[0] - MAP[0]).abs() < 1e-6 && (phi[3] - MAP[3]).abs() < 1e-6);

    // Corners either side of a wall resolve to one centreline vertex.
    let (t_int, t_hall) = (
        sol.param("t_int").unwrap().0,
        sol.param("t_hall").unwrap().0,
    );
    let (a_se, b_sw) = (sol.corner("A_se").unwrap(), sol.corner("B_sw").unwrap());
    let v = shift(centre("A_se"));
    for (p, dx) in [(a_se, t_int / 2.0), (b_sw, -t_int / 2.0)] {
        let d = (p[0] + dx - v[0]).hypot(p[1] + t_hall / 2.0 - v[1]);
        assert!(d < 1e-6, "centreline vertex off by {d}");
    }

    let out = plan::plan_json(&m, &sol);
    for (k, r) in out["solve"]["residuals"].as_object().unwrap() {
        assert!(r.as_f64().unwrap().abs() < 1e-6, "tape residual {k} is {r}");
    }
    for (id, cs) in ROOMS {
        let poly: Vec<P> = cs.iter().map(|c| corner(c)).collect();
        let want = plan::polygon_area(&poly);
        let got = out["floors"][0]["rooms"][id]["area"].as_f64().unwrap();
        assert!(
            (got - want).abs() < 1e-6,
            "area of {id}: {got} against {want}"
        );
    }
}

/// The graph's nodes are the true centreline vertices, and its walls the true centreline walls.
/// B's west face steps from the exterior wall (`B_w1`) to the partition (`B_w2`) at `B_wb`, which
/// lies on A's north outer face: B's centreline steps along A's north centreline, so A's north wall
/// splits where B's west wall meets it and carries a stub east to the partition.
#[test]
fn exact_readings_give_the_true_centreline_graph() {
    let m = measurements(
        &Survey {
            plan_image: true,
            constraint_sigma: None,
        },
        None,
    );
    let sol = solve(&m).unwrap();
    let g = graph::build(&m, &sol, "main");

    let b_w1 = X_PART + T_INT / 2.0 - T_EXT / 2.0;
    let truth: [(&str, P); 10] = [
        ("A_nw", west_centre(Y_AN)),
        ("K", [b_w1, Y_AN]),
        ("A_ne", [X_PART, Y_AN]),
        ("A_se", [X_PART, Y_CORR]),
        ("A_sw", west_centre(Y_CORR)),
        ("B_nw", [b_w1, Y_BN]),
        ("B_ne", [X_E, Y_BN]),
        ("B_se", [X_E, Y_CORR]),
        ("C_se", [X_E, Y_S]),
        ("C_sw", west_centre(Y_S)),
    ];
    assert_eq!(g.nodes.len(), truth.len(), "{:?}", g.nodes);
    let node = |name: &str| -> String {
        let p = shift(truth.iter().find(|t| t.0 == name).unwrap().1);
        let (id, q) = g
            .nodes
            .iter()
            .min_by(|a, b| {
                let da = (a.1[0] - p[0]).hypot(a.1[1] - p[1]);
                let db = (b.1[0] - p[0]).hypot(b.1[1] - p[1]);
                da.total_cmp(&db)
            })
            .unwrap();
        let d = (q[0] - p[0]).hypot(q[1] - p[1]);
        assert!(d < 1e-6, "node {name} is {d} m from the truth");
        id.clone()
    };

    let want = [
        ("A_n", "A_nw", "K", T_EXT, "exterior"),
        ("A_n_2", "K", "A_ne", T_EXT, "exterior"),
        ("A_e__B_w2", "A_ne", "A_se", T_INT, "interior"),
        ("A_s__C_n", "A_se", "A_sw", T_HALL, "interior"),
        ("A_w", "A_sw", "A_nw", T_EXT, "exterior"),
        ("B_n", "B_nw", "B_ne", T_EXT, "exterior"),
        ("B_e", "B_ne", "B_se", T_EXT, "exterior"),
        ("B_s__C_n", "B_se", "A_se", T_HALL, "interior"),
        ("B_w1", "K", "B_nw", T_EXT, "exterior"),
        ("C_e", "B_se", "C_se", T_EXT, "exterior"),
        ("C_s", "C_se", "C_sw", T_EXT, "exterior"),
        ("C_w", "C_sw", "A_sw", T_EXT, "exterior"),
    ];
    assert_eq!(g.walls.len(), want.len(), "{:?}", g.walls.keys());
    for (id, a, b, t, kind) in want {
        let w = g.walls.get(id).unwrap_or_else(|| panic!("no wall {id}"));
        let (a, b) = (node(a), node(b));
        assert!(
            (w.a == a && w.b == b) || (w.a == b && w.b == a),
            "wall {id} joins {} and {}, not {a} and {b}",
            w.a,
            w.b
        );
        assert!(
            (w.thickness - t).abs() < 1e-6,
            "wall {id} is {} thick",
            w.thickness
        );
        assert_eq!(serde_json::to_value(w.kind).unwrap(), kind, "wall {id}");
    }
    let ring: Vec<String> = ["B_nw", "B_ne", "B_se", "A_se", "A_ne", "K"]
        .iter()
        .map(|n| node(n))
        .collect();
    assert_eq!(g.rooms["b"], ring);
}

/// Mean and standard deviation, over noisy surveys, of each error in units of the solver's sigma.
fn calibration(trials: usize) -> Vec<(String, f64, f64)> {
    let survey = Survey {
        plan_image: false,
        constraint_sigma: Some(1e-6),
    };
    let mut rng = Rng(764);
    let mut z: Vec<(String, Vec<f64>)> = Vec::new();
    for _ in 0..trials {
        let m = measurements(&survey, Some(&mut rng));
        let sol = solve(&m).unwrap();
        for (i, (name, d, s)) in errors(&sol).into_iter().enumerate() {
            if z.len() <= i {
                z.push((name, Vec::new()));
            }
            z[i].1.push(d / s);
        }
    }
    z.into_iter()
        .map(|(name, v)| {
            let n = v.len() as f64;
            let mean = v.iter().sum::<f64>() / n;
            let sd = (v.iter().map(|x| (x - mean).powi(2)).sum::<f64>() / (n - 1.0)).sqrt();
            (name, mean, sd)
        })
        .collect()
}

#[test]
fn noisy_readings_give_unbiased_errors_at_the_reported_sigma() {
    for (name, mean, sd) in calibration(400) {
        assert!(mean.abs() < 0.25, "{name}: mean error {mean:.2} sigma");
        assert!(
            (0.85..1.15).contains(&sd),
            "{name}: errors spread {sd:.2} sigma"
        );
    }
}

#[test]
fn a_taped_distance_is_one_residual() {
    let m = measurements(
        &Survey {
            plan_image: false,
            constraint_sigma: None,
        },
        None,
    );
    let sol = solve(&m).unwrap();
    for (i, d) in m.dimensions.iter().enumerate() {
        let n = sol
            .residual_origins()
            .filter(|(o, _)| matches!(o, ResidualOrigin::Dimension(j) if *j == i))
            .count();
        assert_eq!(n, 1, "dimension {i} ({:?}) fits as {n} residuals", d.target);
    }
}
