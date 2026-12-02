//! Floor plan solver.
//!
//! Reads `measurements.json` (room corners, faces, constraints, taped dimensions, reference
//! images and maps), solves for every corner and parameter by weighted least squares, and writes
//! `plan.json`. [`check`] reports which readings the survey still needs.

pub mod check;
pub mod fit;
pub mod graph;
pub mod model;
pub mod plan;
mod problem;
mod solve;

pub use check::{check, CheckReport};
pub use fit::{fit, Fit};
pub use model::Measurements;
pub use problem::{Pin, ResidualOrigin, SolveOptions};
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

/// `measurements.json` text and a JSON array of [`Pin`]s in, `plan.json` text out. The editor
/// holds a dragged corner at the cursor this way.
pub fn solve_pinned_json(measurements: &str, pins: &str) -> Result<String, Error> {
    let m = Measurements::from_json(measurements)?;
    let opt = SolveOptions {
        pins: serde_json::from_str(pins)?,
        ..SolveOptions::default()
    };
    let sol = solve_with(&m, &opt)?;
    Ok(serde_json::to_string_pretty(&plan::plan_json(&m, &sol))?)
}

/// `measurements.json` text in, the completeness report as JSON text out.
pub fn check_json(measurements: &str) -> Result<String, Error> {
    let m = Measurements::from_json(measurements)?;
    Ok(serde_json::to_string_pretty(&check(&m)?)?)
}
