//! How a solve holds corners: a pin while the editor drags one, the sketch for one the evidence leaves loose.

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
    assert!(
        (held[0] - at[0]).hypot(held[1] - at[1]) < 0.01,
        "{held:?} vs {at:?}"
    );

    let mut dropped = m.clone();
    dropped.sketch["L_nw"] = at;
    let back = solve(&dropped).unwrap().corner("L_nw").unwrap();
    assert!(
        (back[0] - free[0]).hypot(back[1] - free[1]) < 0.01,
        "{back:?} vs {free:?}"
    );
}

#[test]
fn pins_arrive_as_json() {
    let pins = r#"[{"corner": "L_nw", "at": [-5.0, 0.5], "sigma": 0.0001}]"#;
    let plan: Value =
        serde_json::from_str(&solve_pinned_json(MEASUREMENTS, pins).unwrap()).unwrap();
    // The living room lists L_nw first, so its first solved inner corner is the pinned one.
    let p = &plan["floors"][0]["rooms"]["living"]["inner"][0];
    assert!((p[0].as_f64().unwrap() + 5.0).abs() < 0.01, "{p}");
    assert!((p[1].as_f64().unwrap() - 0.5).abs() < 0.01, "{p}");
}

#[test]
fn a_pin_on_an_unknown_corner_is_rejected() {
    let pins = r#"[{"corner": "nowhere", "at": [0, 0], "sigma": 1}]"#;
    let e = solve_pinned_json(MEASUREMENTS, pins)
        .unwrap_err()
        .to_string();
    assert!(e.contains("pin: corner nowhere is in no room"), "{e}");
}

/// The kitchen's north face split at its sketch midpoint, as the editor's split tool leaves it:
/// the new corner is held only by the two faces' directions.
fn split_kitchen() -> Measurements {
    let mut v: Value = serde_json::from_str(MEASUREMENTS).unwrap();
    let (a, b) = (v["sketch"]["K_nw"].clone(), v["sketch"]["K_ne"].clone());
    let mid = |i: usize| (a[i].as_f64().unwrap() + b[i].as_f64().unwrap()) / 2.0;
    v["sketch"]["K_mid"] = serde_json::json!([mid(0), mid(1)]);
    v["rooms"]["kitchen"]["corners"] = serde_json::json!(["K_nw", "K_mid", "K_ne", "K_se", "K_sw"]);
    let mut second = v["faces"]["K_n"].clone();
    v["faces"]["K_n"]["to"] = "K_mid".into();
    second["from"] = "K_mid".into();
    v["faces"]["K_n_2"] = second;
    for o in v["openings"].as_array_mut().unwrap() {
        if o["face"] == "K_n" && o["from"] == "K_ne" {
            o["face"] = "K_n_2".into();
        }
    }
    v["constraints"].as_array_mut().unwrap().push(serde_json::json!(
        {"kind": "horizontal", "face": "K_n_2", "basis": "observed", "source": "home_report_2020"}
    ));
    Measurements::from_json(&v.to_string()).unwrap()
}

#[test]
fn a_corner_the_evidence_leaves_loose_stays_at_its_sketch() {
    let m = split_kitchen();
    let sketch = m.sketch["K_mid"];
    let held = solve(&m).unwrap().corner("K_mid").unwrap();
    assert!((held[0] - sketch[0]).abs() < 0.05, "{held:?} vs {sketch:?}");

    let unheld = SolveOptions {
        loose_sigma: None,
        ..SolveOptions::default()
    };
    let ran = solve_with(&m, &unheld).unwrap().corner("K_mid").unwrap();
    assert!(
        (ran[0] - sketch[0]).abs() > 1.0,
        "without the hold it runs along the face: {ran:?}"
    );
}

#[test]
fn the_fit_counts_evidence_only() {
    let m = split_kitchen();
    let sol = solve(&m).unwrap();
    let pinned = solve_with(
        &m,
        &SolveOptions {
            pins: vec![Pin {
                corner: "L_nw".into(),
                at: sol.corner("L_nw").unwrap(),
                sigma: 1e-4,
            }],
            ..SolveOptions::default()
        },
    )
    .unwrap();
    let (a, b) = (
        floorplan_solver::fit(&m, &sol),
        floorplan_solver::fit(&m, &pinned),
    );
    assert_eq!(a.residuals, b.residuals);
    assert!(
        sol.residuals.len() > a.residuals,
        "the sketch hold is not counted"
    );
}
