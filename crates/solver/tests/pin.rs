//! A pin holds a corner at a point, as the editor does while dragging one.

use floorplan_solver::{solve, solve_pinned_json, solve_with, Measurements, Pin, SolveOptions};
use serde_json::Value;

const MEASUREMENTS: &str = include_str!("fixtures/parity/measurements.json");

fn pinned(m: &Measurements, corner: &str, at: [f64; 2]) -> [f64; 2] {
    let opt = SolveOptions {
        pins: vec![Pin {
            corner: corner.into(),
            at,
            sigma: 1e-4,
        }],
        ..SolveOptions::default()
    };
    solve_with(m, &opt).unwrap().corner(corner).unwrap()
}

#[test]
fn a_pinned_corner_follows_the_pin_and_springs_back_without_it() {
    let m = Measurements::from_json(MEASUREMENTS).unwrap();
    let free = solve(&m).unwrap().corner("L_nw").unwrap();
    let at = [free[0] - 0.4, free[1] + 0.3];
    let held = pinned(&m, "L_nw", at);
    assert!((held[0] - at[0]).hypot(held[1] - at[1]) < 0.01, "{held:?} vs {at:?}");

    let mut dropped = m.clone();
    dropped.sketch["L_nw"] = at;
    let back = solve(&dropped).unwrap().corner("L_nw").unwrap();
    assert!((back[0] - free[0]).hypot(back[1] - free[1]) < 0.01, "{back:?} vs {free:?}");
}

#[test]
fn pins_arrive_as_json() {
    let pins = r#"[{"corner": "L_nw", "at": [-5.0, 0.5], "sigma": 0.0001}]"#;
    let plan: Value = serde_json::from_str(&solve_pinned_json(MEASUREMENTS, pins).unwrap()).unwrap();
    let p = &plan["vertices"]["L_nw"];
    assert!((p[0].as_f64().unwrap() + 5.0).abs() < 0.01, "{p}");
    assert!((p[1].as_f64().unwrap() - 0.5).abs() < 0.01, "{p}");
}

#[test]
fn a_pin_on_an_unknown_corner_is_rejected() {
    let pins = r#"[{"corner": "nowhere", "at": [0, 0], "sigma": 1}]"#;
    let e = solve_pinned_json(MEASUREMENTS, pins).unwrap_err().to_string();
    assert!(e.contains("pin: corner nowhere is in no room"), "{e}");
}
