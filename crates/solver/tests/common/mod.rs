#![allow(dead_code)]

use std::path::PathBuf;

use floorplan_solver::Measurements;

pub fn repo() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}

/// Every directory under `examples/` with its parsed `measurements.json`, by directory name.
pub fn examples() -> Vec<(String, Measurements)> {
    let mut out: Vec<(String, Measurements)> = std::fs::read_dir(repo().join("examples"))
        .expect("examples/")
        .map(|e| e.unwrap().path())
        .filter(|p| p.is_dir())
        .map(|dir| {
            let name = dir.file_name().unwrap().to_string_lossy().into_owned();
            let path = dir.join("measurements.json");
            let text = std::fs::read_to_string(&path)
                .unwrap_or_else(|e| panic!("{}: {e}", path.display()));
            let m = Measurements::from_json(&text)
                .unwrap_or_else(|e| panic!("{}: {e}", path.display()));
            (name, m)
        })
        .collect();
    out.sort_by(|a, b| a.0.cmp(&b.0));
    assert!(out.len() >= 2, "expected at least two examples");
    out
}

/// The compiled `measurements.schema.json`.
pub fn schema() -> jsonschema::Validator {
    let text = std::fs::read_to_string(repo().join("measurements.schema.json")).unwrap();
    let schema: serde_json::Value = serde_json::from_str(&text).unwrap();
    jsonschema::draft202012::new(&schema).expect("measurements.schema.json compiles")
}
