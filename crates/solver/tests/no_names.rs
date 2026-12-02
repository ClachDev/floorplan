//! Code never names a home: no source file holds a corner, face, room, parameter or reference id
//! from any example's measurements.json. Tests and fixtures may.

mod common;

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

/// Files and directories scanned, relative to the repository root.
const SCANNED: &[&str] = &["crates", "render.py", "packages/editor/src", "app"];

/// Extensions of the source files scanned under a directory.
const SOURCE: &[&str] = &[
    "rs", "py", "js", "mjs", "ts", "tsx", "svelte", "vue", "html", "css",
];

/// Directories skipped anywhere below a scanned path.
const SKIPPED: &[&str] = &[
    "tests",
    "test",
    "fixtures",
    "target",
    "node_modules",
    "pkg",
    "dist",
    "test-results",
    "playwright-report",
];

fn sources(path: &Path, out: &mut Vec<PathBuf>) {
    if path.is_file() {
        out.push(path.to_path_buf());
        return;
    }
    for entry in std::fs::read_dir(path).unwrap_or_else(|e| panic!("{}: {e}", path.display())) {
        let p = entry.unwrap().path();
        let name = p.file_name().unwrap().to_string_lossy();
        if p.is_dir() {
            if !SKIPPED.contains(&name.as_ref()) {
                sources(&p, out);
            }
        } else if p
            .extension()
            .is_some_and(|x| SOURCE.contains(&x.to_string_lossy().as_ref()))
        {
            out.push(p);
        }
    }
}

#[test]
fn no_source_file_names_an_example_id() {
    let mut ids = BTreeSet::new();
    for (_, m) in common::examples() {
        ids.extend(m.sketch.keys().cloned());
        ids.extend(m.faces.keys().cloned());
        ids.extend(m.rooms.keys().cloned());
        ids.extend(m.rooms.values().flat_map(|r| r.corners.iter().cloned()));
        ids.extend(m.parameters.keys().cloned());
        ids.extend(m.references.keys().cloned());
    }

    let root = common::repo();
    let mut files = vec![];
    for p in SCANNED {
        let path = root.join(p);
        assert!(path.exists(), "{p} does not exist");
        sources(&path, &mut files);
    }
    assert!(files.len() > 5, "scanned only {files:?}");

    let mut hits = vec![];
    for file in &files {
        let text = std::fs::read_to_string(file).unwrap();
        for (n, line) in text.lines().enumerate() {
            let named: BTreeSet<&str> = line
                .split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
                .filter(|w| ids.contains(*w))
                .collect();
            if !named.is_empty() {
                let rel = file.strip_prefix(&root).unwrap_or(file);
                hits.push(format!("{}:{}: {named:?}", rel.display(), n + 1));
            }
        }
    }
    assert!(hits.is_empty(), "example ids in code:\n{}", hits.join("\n"));
}
