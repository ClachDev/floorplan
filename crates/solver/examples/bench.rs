//! Times a full solve of a measurements file: `cargo run --release --example bench [path]`.

use std::time::Instant;

use floorplan_solver::{plan, solve, Measurements};

fn main() {
    let path = std::env::args()
        .nth(1)
        .unwrap_or_else(|| "data/measurements.json".into());
    let text = std::fs::read_to_string(&path).expect("read measurements");
    let runs = 50;
    let mut times = Vec::with_capacity(runs);
    for _ in 0..runs {
        let t = Instant::now();
        let m = Measurements::from_json(&text).unwrap();
        let sol = solve(&m).unwrap();
        let out = serde_json::to_string(&plan::plan_json(&m, &sol)).unwrap();
        std::hint::black_box(out);
        times.push(t.elapsed().as_secs_f64() * 1e3);
    }
    times.sort_by(|a, b| a.partial_cmp(b).unwrap());
    println!(
        "solve {path}: median {:.2} ms, max {:.2} ms over {runs} runs",
        times[runs / 2],
        times[runs - 1]
    );
}
