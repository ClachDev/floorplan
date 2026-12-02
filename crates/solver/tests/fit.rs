//! The fit of a solve, on the parity model with rooms moved about in the sketch.

use floorplan_solver::{fit, solve, Measurements};
use serde_json::Value;

const MEASUREMENTS: &str = include_str!("fixtures/parity/measurements.json");

/// Moves a room's sketch corners to `centre + (sx, sy) * (p - centre)`.
fn reflect(room: &str, sx: f64, sy: f64) -> String {
    let mut v: Value = serde_json::from_str(MEASUREMENTS).unwrap();
    let corners: Vec<String> = v["rooms"][room]["corners"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c.as_str().unwrap().to_string())
        .collect();
    let at = |v: &Value, c: &str, a: usize| v["sketch"][c][a].as_f64().unwrap();
    let n = corners.len() as f64;
    let mid: Vec<f64> = (0..2)
        .map(|a| corners.iter().map(|c| at(&v, c, a)).sum::<f64>() / n)
        .collect();
    for c in &corners {
        let p = [at(&v, c, 0), at(&v, c, 1)];
        v["sketch"][c] =
            serde_json::json!([mid[0] + sx * (p[0] - mid[0]), mid[1] + sy * (p[1] - mid[1])]);
    }
    v.to_string()
}

#[test]
fn the_parity_model_fits() {
    let m = Measurements::from_json(MEASUREMENTS).unwrap();
    let f = fit(&m, &solve(&m).unwrap());
    assert!(f.ok);
    assert!(f.folded.is_empty());
    assert!(f.cost_per_dof.unwrap() < 1.5, "{f:?}");
}

#[test]
fn a_room_mirrored_in_the_sketch_is_rejected() {
    let e = Measurements::from_json(&reflect("bathroom", -1.0, 1.0))
        .unwrap_err()
        .to_string();
    assert!(
        e.contains("room bathroom") && e.contains("clockwise"),
        "{e}"
    );
}

#[test]
fn a_room_turned_in_the_sketch_folds_and_fails_the_fit() {
    let m = Measurements::from_json(&reflect("end_cupboard", -1.0, -1.0)).unwrap();
    let f = fit(&m, &solve(&m).unwrap());
    assert!(!f.ok);
    assert_eq!(f.folded, vec!["end_cupboard".to_string()]);
}
