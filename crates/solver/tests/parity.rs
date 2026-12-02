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

#[test]
fn matches_solver_py() {
    let m = Measurements::from_json(MEASUREMENTS).unwrap();
    let sol = solve(&m).unwrap();
    let got = plan::plan_json(&m, &sol);
    let want: Value = serde_json::from_str(EXPECTED).unwrap();

    let want_v = want["vertices"].as_object().unwrap();
    assert_eq!(want_v.len(), got["vertices"].as_object().unwrap().len());
    for (id, p) in want_v {
        let q = &got["vertices"][id];
        for axis in 0..2 {
            let d = (f(&p[axis]) - f(&q[axis])).abs();
            assert!(d < 1e-6, "vertex {id} axis {axis} differs by {d}");
        }
    }

    let d = (f(&want["alpha_deg"]) - f(&got["alpha_deg"]))
        .abs()
        .to_radians();
    assert!(d < 1e-6, "alpha differs by {d} rad");

    let want_e = want["edges"].as_object().unwrap();
    assert_eq!(want_e.len(), got["edges"].as_object().unwrap().len());
    for (id, e) in want_e {
        let g = &got["edges"][id];
        let d = (f(&e["sigma"]) - f(&g["sigma"])).abs();
        assert!(d < 1e-4, "edge {id} sigma differs by {d}");
        let d = (f(&e["length"]) - f(&g["length"])).abs();
        assert!(d < 1e-6, "edge {id} length differs by {d}");
        assert_eq!(e["dir"], g["dir"], "edge {id} direction");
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
        let d = (f(v) - f(&got["tape_residuals"][key])).abs();
        assert!(d < 1e-6, "tape residual {k} differs by {d}");
    }
    for (room, r) in want["rooms"].as_object().unwrap() {
        let d = (f(&r["area"]) - f(&got["rooms"][room]["area"])).abs();
        assert!(d < 1e-5, "area of {room} differs by {d}");
    }
    let (wb, gb) = (
        want["balcony"].as_array().unwrap(),
        got["balcony"].as_array().unwrap(),
    );
    assert_eq!(wb.len(), gb.len());
    for (p, q) in wb.iter().zip(gb) {
        for axis in 0..2 {
            assert!(
                (f(&p[axis]) - f(&q[axis])).abs() < 1e-6,
                "balcony point differs"
            );
        }
    }
    assert!((f(&want["lidar_scale"]) - f(&got["lidar_scale"])).abs() < 1e-6);
    assert!((f(&want["lidar_phi_deg"]) - f(&got["lidar_phi_deg"])).abs() < 1e-4);
}
