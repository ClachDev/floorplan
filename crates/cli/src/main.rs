use std::path::PathBuf;
use std::process::ExitCode;

use clap::{Parser, Subcommand};
use floorplan_solver::{plan, Measurements, ResidualOrigin, Solution};
use serde_json::Value;

#[derive(Parser)]
#[command(name = "floorplan", about = "Solve and check the floor plan survey")]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Solve the plan and write plan.json
    Solve {
        #[arg(long, default_value = "data/measurements.json")]
        measurements: PathBuf,
        #[arg(long, default_value = "out/plan.json")]
        out: PathBuf,
        /// Print nothing but errors
        #[arg(long, short)]
        quiet: bool,
    },
}

fn main() -> ExitCode {
    let cli = Cli::parse();
    match run(cli.command) {
        Ok(code) => code,
        Err(e) => {
            eprintln!("floorplan: {e}");
            ExitCode::from(2)
        }
    }
}

fn read(path: &PathBuf) -> Result<Measurements, Box<dyn std::error::Error>> {
    let text = std::fs::read_to_string(path).map_err(|e| format!("{}: {e}", path.display()))?;
    Ok(Measurements::from_json(&text)?)
}

fn run(cmd: Command) -> Result<ExitCode, Box<dyn std::error::Error>> {
    match cmd {
        Command::Solve {
            measurements,
            out,
            quiet,
        } => {
            let m = read(&measurements)?;
            let sol = floorplan_solver::solve(&m)?;
            let plan = plan::plan_json(&m, &sol);
            if let Some(dir) = out.parent() {
                std::fs::create_dir_all(dir)?;
            }
            std::fs::write(&out, serde_json::to_string_pretty(&plan)? + "\n")?;
            if !quiet {
                print_solve(&m, &sol, &plan);
                println!("\nwrote {}", out.display());
            }
            Ok(ExitCode::SUCCESS)
        }
    }
}

fn print_solve(m: &Measurements, sol: &Solution, plan: &Value) {
    let f = |v: &Value| v.as_f64().unwrap_or(f64::NAN);
    println!(
        "alpha {:.2} deg   lidar rot {:.2} deg scale {:.4}   cost {:.1} over {} residuals, {} unknowns, {} iterations",
        f(&plan["alpha_deg"]),
        f(&plan["lidar_phi_deg"]),
        f(&plan["lidar_scale"]),
        sol.cost,
        sol.residuals.len(),
        sol.unknowns(),
        sol.iterations
    );
    println!(
        "{:6} {:3} {:>7} {:>7} {:>6} {:>6}",
        "edge", "dir", "taped", "solved", "sigma", "photo"
    );
    for (name, e) in plan["edges"].as_object().unwrap() {
        let s = f(&e["sigma"]);
        let flag = if s < 0.03 {
            ""
        } else if s > 0.08 {
            "  <- photo only"
        } else {
            "  <- lidar"
        };
        let taped = e["taped"]
            .as_f64()
            .map(|v| format!("{v}"))
            .unwrap_or_default();
        let photo = e["photo"]
            .as_f64()
            .map(|v| format!("{v:.2}"))
            .unwrap_or_default();
        println!(
            "{:6} {:3} {:>7} {:7.3} {:6.3} {:>6}{flag}",
            name,
            e["dir"].as_str().unwrap_or(""),
            taped,
            f(&e["length"]),
            s,
            photo
        );
    }
    println!("\ntape residuals (solved - taped, mm):");
    for (k, v) in plan["tape_residuals"].as_object().unwrap() {
        println!("  {k:10} {:+6.0}", 1000.0 * f(v));
    }
    println!("\nlidar residuals (mm, per endpoint):");
    let mut last: Option<(String, usize)> = None;
    let mut line = String::new();
    for (origin, r) in sol.residual_origins() {
        if let ResidualOrigin::Segment { reference, index } = origin {
            let key = (reference.clone(), *index);
            if last.as_ref() != Some(&key) {
                if !line.is_empty() {
                    println!("{line}");
                }
                let face = match &m.references[reference] {
                    floorplan_solver::model::Reference::OccupancyMap(om) => {
                        om.segments[*index].face.clone()
                    }
                    _ => String::new(),
                };
                line = format!("  {face:5}");
                last = Some(key);
            }
            let sigma = m.references[reference].sigma();
            line += &format!(" {:+5.0}", 1000.0 * r * sigma);
        }
    }
    if !line.is_empty() {
        println!("{line}");
    }
    println!("\nareas:");
    for (room, r) in plan["rooms"].as_object().unwrap() {
        let p = r["plan2020"]
            .as_f64()
            .map(|v| format!("{v}"))
            .unwrap_or_default();
        println!("  {room:15} {:6.2}  plan {p}", f(&r["area"]));
    }
    if let Some(b) = plan["balcony"].as_array().filter(|b| !b.is_empty()) {
        let poly: Vec<[f64; 2]> = b.iter().map(|p| [f(&p[0]), f(&p[1])]).collect();
        println!("  {:15} {:6.2}", "balcony", plan::polygon_area(&poly));
    }
    println!("\nparameters:");
    for (name, p) in plan["parameters"].as_object().unwrap() {
        let v = p["value"]
            .as_f64()
            .map(|v| format!("{v:.4}"))
            .unwrap_or_else(|| "-".into());
        let s = p["sigma"]
            .as_f64()
            .map(|v| format!("{v:.4}"))
            .unwrap_or_else(|| "-".into());
        let how = if p["estimated"].as_bool() == Some(true) {
            "estimated"
        } else {
            "held"
        };
        println!("  {name:12} {v:>8} ± {s:<8} {how}");
    }
}
