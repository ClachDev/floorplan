//! The original model (fixed wall thicknesses, one `L_w` face) against the `plan.json` that
//! `solver.py` wrote for it. solver.py is in git history up to b5cefc7.
//!
//! solver.py fitted a face-to-face distance at both corners of the far face and reported it at
//! the first. The fixture writes each such distance as one distance per corner.

use floorplan_solver::{plan, solve, Measurements};
use serde_json::Value;

const MEASUREMENTS: &str = include_str!("fixtures/parity/measurements.json");
const EXPECTED: &str = include_str!("fixtures/parity/plan.json");

fn f(v: &Value) -> f64 {
    v.as_f64().unwrap()
}

/// Entries that are not the balcony's: solver.py drew the balcony in code, with no corners or faces.
fn indoor(v: &Value) -> usize {
    v.as_object()
        .unwrap()
        .keys()
        .filter(|k| !k.starts_with("Bal_"))
        .count()
}

/// solver.py's direction letter for a face: H, V, F, or A / B for the angle parameter without and
/// with a 90 degree offset.
fn letter(face: &Value) -> &'static str {
    match face["dir"].as_str().unwrap() {
        "horizontal" => "H",
        "vertical" => "V",
        "angle" if face["angle"].as_str().unwrap().ends_with("+90") => "B",
        "angle" => "A",
        _ => "F",
    }
}

#[test]
fn matches_solver_py() {
    let m = Measurements::from_json(MEASUREMENTS).unwrap();
    let sol = solve(&m).unwrap();
    let got = plan::plan_json(&m, &sol);
    let want: Value = serde_json::from_str(EXPECTED).unwrap();

    let want_v = want["vertices"].as_object().unwrap();
    assert_eq!(
        want_v.len(),
        sol.corner_ids().filter(|c| !c.starts_with("Bal_")).count()
    );
    for (id, p) in want_v {
        let q = sol.corner(id).unwrap();
        for axis in 0..2 {
            let d = (f(&p[axis]) - q[axis]).abs();
            assert!(d < 1e-6, "vertex {id} axis {axis} differs by {d}");
        }
    }

    let solved = &got["solve"];
    let d = (f(&want["alpha_deg"]) - f(&solved["parameters"]["alpha"]["value"]))
        .abs()
        .to_radians();
    assert!(d < 1e-6, "alpha differs by {d} rad");

    let want_e = want["edges"].as_object().unwrap();
    assert_eq!(want_e.len(), indoor(&got["faces"]));
    for (id, e) in want_e {
        let g = &got["faces"][id];
        let d = (f(&e["sigma"]) - f(&g["sigma"])).abs();
        assert!(d < 1e-4, "edge {id} sigma differs by {d}");
        let d = (f(&e["length"]) - f(&g["length"])).abs();
        assert!(d < 1e-6, "edge {id} length differs by {d}");
        assert_eq!(letter(g), e["dir"], "edge {id} direction");
        assert_eq!(e["taped"], g["taped"], "edge {id} taped");
        let d = (f(&e["photo"]) - f(&g["photo"])).abs();
        assert!(d < 1e-9, "edge {id} photo length differs by {d}");
        assert!(
            (f(&e["thickness"]) - f(&g["thickness"])).abs() < 1e-12,
            "edge {id} thickness"
        );
    }

    for (k, v) in want["tape_residuals"].as_object().unwrap() {
        let key = match k.as_str() {
            "L_n->O_n" => "L_n->O_nw",
            "H_n->H_s2" => "H_n->H_cn",
            k => k,
        };
        let d = (f(v) - f(&solved["residuals"][key])).abs();
        assert!(d < 1e-6, "tape residual {k} differs by {d}");
    }
    let floor = &got["floors"][0];
    let rooms = floor["rooms"].as_object().unwrap();
    for (room, r) in want["rooms"].as_object().unwrap() {
        let g = rooms.values().find(|g| g["name"] == room.as_str()).unwrap();
        let d = (f(&r["area"]) - f(&g["area"])).abs();
        assert!(d < 1e-5, "area of {room} differs by {d}");
    }
    // solver.py derived the balcony in code and put its west edge on the second bedroom's west
    // inner face line. The outdoor room puts it on the outer face, as the plan draws it, so its two
    // west corners sit one t_ext further out along the slanted edges; the other four match. solver.py
    // took the walls beside the balcony as exactly level or vertical, where the constraints follow
    // their solved lines, so the corners match to 0.1 mm, not 1 um.
    let want_b = want["balcony"].as_array().unwrap();
    let got_b = floor["outdoor"][0]["points"].as_array().unwrap();
    let t_ext = f(&solved["parameters"]["t_ext"]["value"]);
    for (i, j) in [0, 5, 4, 3, 2, 1].into_iter().enumerate() {
        let (p, q) = (&want_b[j], &got_b[i]);
        let d = (f(&p[0]) - f(&q[0])).hypot(f(&p[1]) - f(&q[1]));
        let expect = if j == 2 || j == 3 { t_ext } else { 0.0 };
        assert!(
            (d - expect).abs() < 1e-4,
            "balcony corner {i} moved {d}, not {expect}"
        );
    }
    let lidar = &solved["references"]["mote_2026_08_02"];
    assert!((f(&want["lidar_scale"]) - f(&lidar["scale"])).abs() < 1e-6);
    assert!((f(&want["lidar_phi_deg"]) - f(&lidar["phi_deg"])).abs() < 1e-4);
}
