//! WebAssembly bindings: JSON text in, JSON text out.

use wasm_bindgen::prelude::*;

/// Solves a `measurements.json` document and returns `plan.json`.
#[wasm_bindgen]
pub fn solve(measurements_json: &str) -> Result<String, JsError> {
    floorplan_solver::solve_json(measurements_json).map_err(|e| JsError::new(&e.to_string()))
}

/// Solves with corners held at points: `pins_json` is an array of `{corner, at: [x, y], sigma}`.
#[wasm_bindgen(js_name = solvePinned)]
pub fn solve_pinned(measurements_json: &str, pins_json: &str) -> Result<String, JsError> {
    floorplan_solver::solve_pinned_json(measurements_json, pins_json)
        .map_err(|e| JsError::new(&e.to_string()))
}

/// Runs the survey completeness check on a `measurements.json` document and returns the report.
#[wasm_bindgen]
pub fn check(measurements_json: &str) -> Result<String, JsError> {
    floorplan_solver::check_json(measurements_json).map_err(|e| JsError::new(&e.to_string()))
}
