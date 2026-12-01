//! WebAssembly bindings: JSON text in, JSON text out.

use wasm_bindgen::prelude::*;

/// Solves a `measurements.json` document and returns `plan.json`.
#[wasm_bindgen]
pub fn solve(measurements_json: &str) -> Result<String, JsError> {
    floorplan_solver::solve_json(measurements_json).map_err(|e| JsError::new(&e.to_string()))
}
