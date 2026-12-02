//! WebAssembly bindings: JSON text in, JSON text out.

use wasm_bindgen::prelude::*;

/// Solves a `measurements.json` document and returns `plan.json`.
#[wasm_bindgen]
pub fn solve(measurements_json: &str) -> Result<String, JsError> {
    floorplan_solver::solve_json(measurements_json).map_err(|e| JsError::new(&e.to_string()))
}

/// Runs the survey completeness check on a `measurements.json` document and returns the report.
#[wasm_bindgen]
pub fn check(measurements_json: &str) -> Result<String, JsError> {
    floorplan_solver::check_json(measurements_json).map_err(|e| JsError::new(&e.to_string()))
}
