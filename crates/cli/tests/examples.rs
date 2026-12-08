//! `floorplan solve`, `floorplan check` and `render.py` on every example under `examples/`.

use std::path::{Path, PathBuf};
use std::process::Command;

fn repo() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn examples() -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = std::fs::read_dir(repo().join("examples"))
        .unwrap()
        .map(|e| e.unwrap().path())
        .filter(|p| p.join("measurements.json").is_file())
        .collect();
    dirs.sort();
    assert!(dirs.len() >= 2, "expected at least two examples");
    dirs
}

fn floorplan(args: &[&Path]) -> std::process::Output {
    Command::new(env!("CARGO_BIN_EXE_floorplan"))
        .args(args)
        .output()
        .unwrap()
}

fn scratch(name: &str) -> PathBuf {
    let dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(name);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn every_example_solves_checks_and_renders() {
    for dir in examples() {
        let name = dir.file_name().unwrap().to_string_lossy().into_owned();
        let m = dir.join("measurements.json");
        let tmp = scratch(&format!("examples-{name}"));
        let plan = tmp.join("plan.json");
        let html = tmp.join("plan.html");

        let out = floorplan(&[
            Path::new("solve"),
            &m,
            Path::new("-o"),
            &plan,
            Path::new("-q"),
        ]);
        assert!(
            out.status.success(),
            "{name}: solve: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        let json: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&plan).unwrap()).unwrap();
        assert!(
            json["floors"].as_object().is_some_and(|f| !f.is_empty()),
            "{name}"
        );

        let out = floorplan(&[Path::new("check"), &m, Path::new("--json")]);
        let code = out.status.code();
        assert!(matches!(code, Some(0 | 1)), "{name}: check exited {code:?}");
        let report: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
        assert_eq!(
            report["complete"].as_bool(),
            Some(code == Some(0)),
            "{name}"
        );

        let out = Command::new("python3")
            .arg(repo().join("render.py"))
            .arg(&m)
            .arg("--plan")
            .arg(&plan)
            .arg("-o")
            .arg(&html)
            .output()
            .expect("python3");
        assert!(
            out.status.success(),
            "{name}: render.py: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        let page = std::fs::read_to_string(&html).unwrap();
        assert!(page.contains("<svg"), "{name}: no plan drawn");
    }
}

#[test]
fn solve_needs_a_measurements_path() {
    let out = floorplan(&[Path::new("solve")]);
    assert_eq!(out.status.code(), Some(2));
    let out = floorplan(&[Path::new("check")]);
    assert_eq!(out.status.code(), Some(2));
}

#[test]
fn solve_writes_plan_json_beside_the_measurements() {
    let tmp = scratch("beside");
    let m = tmp.join("measurements.json");
    let src = examples()
        .into_iter()
        .next()
        .unwrap()
        .join("measurements.json");
    std::fs::copy(src, &m).unwrap();
    let _ = std::fs::remove_file(tmp.join("plan.json"));
    let out = floorplan(&[Path::new("solve"), &m, Path::new("-q")]);
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert!(tmp.join("plan.json").is_file());
}
