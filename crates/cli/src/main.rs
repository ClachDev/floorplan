use std::io::{self, Write};
use std::path::PathBuf;
use std::process::ExitCode;

use clap::{Parser, Subcommand};
use floorplan_solver::check::{ItemKind, Reading};
use floorplan_solver::{plan, CheckReport, Fit, Measurements, ResidualOrigin, Solution};
use serde_json::Value;

#[derive(Parser)]
#[command(name = "floorplan", about = "Solve and check the floor plan survey")]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Solve the plan and write plan.json; exits 1 when the solve fails its fit
    Solve {
        #[arg(long, default_value = "data/measurements.json")]
        measurements: PathBuf,
        #[arg(long, default_value = "out/plan.json")]
        out: PathBuf,
        /// Print nothing but errors
        #[arg(long, short)]
        quiet: bool,
    },
    /// Report which readings the survey still needs; exits 1 when it is incomplete or the full
    /// solve fails its fit
    Check {
        #[arg(long, default_value = "data/measurements.json")]
        measurements: PathBuf,
        /// Print the report as JSON
        #[arg(long)]
        json: bool,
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
            let fit = floorplan_solver::fit(&m, &sol);
            if !quiet {
                let w = &mut io::stdout().lock();
                pipe(
                    print_solve(w, &m, &sol, &plan, &fit)
                        .and_then(|_| writeln!(w, "\nwrote {}", out.display())),
                )?;
            }
            if !fit.ok {
                warn_fit(&fit);
                return Ok(ExitCode::FAILURE);
            }
            Ok(ExitCode::SUCCESS)
        }
        Command::Check { measurements, json } => {
            let m = read(&measurements)?;
            let report = floorplan_solver::check(&m)?;
            let w = &mut io::stdout().lock();
            if json {
                pipe(writeln!(w, "{}", serde_json::to_string_pretty(&report)?))?;
            } else {
                pipe(print_check(w, &report))?;
            }
            if !report.fit.ok {
                warn_fit(&report.fit);
            }
            Ok(if report.complete {
                ExitCode::SUCCESS
            } else {
                ExitCode::FAILURE
            })
        }
    }
}

/// Treats a reader that closed the pipe early, as `head` does, as the end of the output.
fn pipe(r: io::Result<()>) -> io::Result<()> {
    match r {
        Err(e) if e.kind() == io::ErrorKind::BrokenPipe => Ok(()),
        r => r,
    }
}

fn warn_fit(fit: &Fit) {
    if !fit.folded.is_empty() {
        eprintln!(
            "floorplan: folded rooms: {}. Their solved corners run anticlockwise; move their sketch corners nearer the true plan.",
            fit.folded.join(" ")
        );
    }
    if let Some(c) = fit.cost_per_dof.filter(|&c| c > fit.limit) {
        eprintln!(
            "floorplan: cost {:.1} is {c:.2} per degree of freedom, over the limit of {}. A wrong reading, or a sketch far from the true plan, does this. Worst evidence:",
            fit.cost, fit.limit
        );
        for s in &fit.worst {
            eprintln!("  {:7.1} sigma  {}", s.sigmas, s.origin);
        }
    }
}

fn describe(r: &Reading) -> String {
    match (r.kind, &r.field) {
        (ItemKind::FaceLength, _) => format!("tape face {} length", r.target),
        (ItemKind::Parameter, _) => format!("measure {}", r.target),
        (ItemKind::OpeningField, Some(f)) => format!("tape {} {f}", r.target),
        (ItemKind::OpeningField, None) => format!("tape {}", r.target),
    }
}

fn print_check(w: &mut impl Write, r: &CheckReport) -> io::Result<()> {
    let c = &r.counts;
    writeln!(
        w,
        "survey {}: {} of {} items fail at {} m",
        if r.complete { "complete" } else { "incomplete" },
        c.failing,
        r.items.len(),
        r.threshold
    )?;
    writeln!(
        w,
        "measured {}, derived {}, assumed {}, missing {}",
        c.measured, c.derived, c.assumed, c.missing
    )?;
    if !r.fit.ok {
        writeln!(w, "the full solve fails its fit: see the warning")?;
    }
    if !r.failing.is_empty() {
        writeln!(w, "\nfailing:")?;
        for it in r.items.iter().filter(|i| !i.passing) {
            let v = it
                .value
                .map(|v| format!("{v:.3}"))
                .unwrap_or_else(|| "-".into());
            let s = it
                .sigma
                .map(|s| format!("{s:.3}"))
                .unwrap_or_else(|| "-".into());
            let class = format!("{:?}", it.class).to_lowercase();
            let mut extra = String::new();
            if let Some(p) = &it.param {
                extra += &format!("  via {p}");
            }
            if !it.pushes.is_empty() {
                extra += &format!("  pushes {}", it.pushes.join(" "));
            }
            writeln!(
                w,
                "  {:34} {:>8} ± {:<8} {} {class}{extra}",
                it.id, v, s, it.unit
            )?;
        }
    }
    if !r.readings.is_empty() {
        writeln!(w, "\nnext readings:")?;
        for (i, step) in r.readings.iter().enumerate() {
            writeln!(
                w,
                "  {:2}. {:34} resolves {}",
                i + 1,
                describe(&step.reading),
                step.reading.resolves.join(" ")
            )?;
            for alt in &step.alternatives {
                writeln!(
                    w,
                    "      or {:31} resolves {}",
                    describe(alt),
                    alt.resolves.join(" ")
                )?;
            }
        }
    }
    if !r.unverified.is_empty() {
        writeln!(
            w,
            "\nunverified relations ({}, sourced only from a plan image or the sketch):",
            r.unverified.len()
        )?;
        for u in &r.unverified {
            writeln!(
                w,
                "  {:3} {:16} {:24} {}",
                u.constraint,
                u.kind,
                u.subjects.join(" "),
                u.source
            )?;
        }
    }
    let cand = &r.candidates;
    if !cand.stored.is_empty() || !cand.near_collinear.is_empty() {
        writeln!(w, "\ncandidate constraints:")?;
        for s in &cand.stored {
            writeln!(
                w,
                "  {:3} {:16} {:24} {}",
                s.constraint,
                s.kind,
                s.subjects.join(" "),
                s.note.as_deref().unwrap_or("")
            )?;
        }
        for n in &cand.near_collinear {
            let t = |t: &Option<String>| t.clone().unwrap_or_else(|| "none".into());
            writeln!(
                w,
                "      near-collinear   {} {}  {:.1} mm apart, thickness {} vs {}",
                n.faces[0],
                n.faces[1],
                1000.0 * n.offset,
                t(&n.thickness[0]),
                t(&n.thickness[1])
            )?;
        }
    }
    if !r.strained.is_empty() {
        writeln!(
            w,
            "\nstrained (residual at or over 2 sigma, plan-image lengths off):"
        )?;
        for s in &r.strained {
            writeln!(w, "  {:5.1} sigma  {}", s.sigmas, s.origin)?;
        }
    }
    Ok(())
}

fn print_solve(
    w: &mut impl Write,
    m: &Measurements,
    sol: &Solution,
    plan: &Value,
    fit: &Fit,
) -> io::Result<()> {
    let f = |v: &Value| v.as_f64().unwrap_or(f64::NAN);
    writeln!(w,
        "alpha {:.2} deg   lidar rot {:.2} deg scale {:.4}   cost {:.1} over {} residuals, {} unknowns ({} per degree of freedom), {} iterations",
        f(&plan["alpha_deg"]),
        f(&plan["lidar_phi_deg"]),
        f(&plan["lidar_scale"]),
        fit.cost,
        fit.residuals,
        fit.unknowns,
        fit.cost_per_dof
            .map(|c| format!("{c:.2}"))
            .unwrap_or_else(|| "-".into()),
        sol.iterations
    )?;
    writeln!(
        w,
        "{:6} {:3} {:>7} {:>7} {:>6} {:>6}",
        "edge", "dir", "taped", "solved", "sigma", "photo"
    )?;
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
        writeln!(
            w,
            "{:6} {:3} {:>7} {:7.3} {:6.3} {:>6}{flag}",
            name,
            e["dir"].as_str().unwrap_or(""),
            taped,
            f(&e["length"]),
            s,
            photo
        )?;
    }
    writeln!(w, "\ntape residuals (solved - taped, mm):")?;
    for (k, v) in plan["tape_residuals"].as_object().unwrap() {
        writeln!(w, "  {k:10} {:+6.0}", 1000.0 * f(v))?;
    }
    writeln!(w, "\nlidar residuals (mm, per endpoint):")?;
    let mut last: Option<(String, usize)> = None;
    let mut line = String::new();
    for (origin, r) in sol.residual_origins() {
        if let ResidualOrigin::Segment { reference, index } = origin {
            let key = (reference.clone(), *index);
            if last.as_ref() != Some(&key) {
                if !line.is_empty() {
                    writeln!(w, "{line}")?;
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
        writeln!(w, "{line}")?;
    }
    writeln!(w, "\nareas:")?;
    for (room, r) in plan["rooms"].as_object().unwrap() {
        let p = r["plan2020"]
            .as_f64()
            .map(|v| format!("{v}"))
            .unwrap_or_default();
        writeln!(w, "  {room:15} {:6.2}  plan {p}", f(&r["area"]))?;
    }
    if let Some(b) = plan["balcony"].as_array().filter(|b| !b.is_empty()) {
        let poly: Vec<[f64; 2]> = b.iter().map(|p| [f(&p[0]), f(&p[1])]).collect();
        writeln!(w, "  {:15} {:6.2}", "balcony", plan::polygon_area(&poly))?;
    }
    writeln!(w, "\nparameters:")?;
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
        writeln!(w, "  {name:12} {v:>8} ± {s:<8} {how}")?;
    }
    Ok(())
}
