//! Floor plan solver.
//!
//! Reads `measurements.json` (room corners, faces, constraints, taped dimensions, reference
//! images and maps), solves for every corner and parameter by weighted least squares, and writes
//! `plan.json`.

pub mod model;
pub mod plan;
mod problem;
mod solve;

pub use model::Measurements;
pub use problem::{ResidualOrigin, SolveOptions};
pub use solve::{solve, solve_with, Grad, Solution};

#[derive(Debug)]
pub enum Error {
    Json(serde_json::Error),
    Model(String),
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Error::Json(e) => write!(f, "measurements.json: {e}"),
            Error::Model(s) => write!(f, "measurements.json: {s}"),
        }
    }
}

impl std::error::Error for Error {}

impl From<serde_json::Error> for Error {
    fn from(e: serde_json::Error) -> Self {
        Error::Json(e)
    }
}

/// `measurements.json` text in, `plan.json` text out.
pub fn solve_json(measurements: &str) -> Result<String, Error> {
    let m = Measurements::from_json(measurements)?;
    let sol = solve(&m)?;
    Ok(serde_json::to_string_pretty(&plan::plan_json(&m, &sol))?)
}
