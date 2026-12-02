use std::io::{self, Write};
use std::path::PathBuf;
use std::process::ExitCode;

use clap::{Parser, Subcommand};
use floorplan_solver::check::{Item, ItemKind, Reading, Step};
use floorplan_solver::model::Reference;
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
        /// The home's measurements.json
        measurements: PathBuf,
        /// Where to write plan.json [default: plan.json beside the measurements]
        #[arg(long, short)]
        out: Option<PathBuf>,
        /// Print nothing but errors
        #[arg(long, short)]
        quiet: bool,
    },
    /// Report which readings the survey still needs; exits 1 when it is incomplete or the full
    /// solve fails its fit
    Check {
        /// The home's measurements.json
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
            let out = out.unwrap_or_else(|| measurements.with_file_name("plan.json"));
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
            print_failing(w, it)?;
        }
    }
    print_readings(w, &r.readings)?;
    print_relations(w, r)?;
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

/// `v` to `prec` decimals, or `-` when absent.
fn or_dash(v: Option<f64>, prec: usize) -> String {
    v.map(|v| format!("{v:.prec$}"))
        .unwrap_or_else(|| "-".into())
}

fn print_failing(w: &mut impl Write, it: &Item) -> io::Result<()> {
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
        it.id,
        or_dash(it.value, 3),
        or_dash(it.sigma, 3),
        it.unit
    )
}

fn print_readings(w: &mut impl Write, readings: &[Step]) -> io::Result<()> {
    if readings.is_empty() {
        return Ok(());
    }
    writeln!(w, "\nnext readings:")?;
    for (i, step) in readings.iter().enumerate() {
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
    Ok(())
}

/// Unverified relations, then stored and near-collinear candidate constraints.
fn print_relations(w: &mut impl Write, r: &CheckReport) -> io::Result<()> {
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
    if cand.stored.is_empty() && cand.near_collinear.is_empty() {
        return Ok(());
    }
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
    Ok(())
}

fn num(v: &Value) -> f64 {
    v.as_f64().unwrap_or(f64::NAN)
}

fn print_solve(
    w: &mut impl Write,
    m: &Measurements,
    sol: &Solution,
    plan: &Value,
    fit: &Fit,
) -> io::Result<()> {
    writeln!(
        w,
        "cost {:.1} over {} residuals, {} unknowns ({} per degree of freedom), {} iterations",
        fit.cost,
        fit.residuals,
        fit.unknowns,
        or_dash(fit.cost_per_dof, 2),
        sol.iterations
    )?;
    for (id, t) in plan["solve"]["references"].as_object().unwrap() {
        writeln!(
            w,
            "{id}: rotated {:.2} deg, scaled {:.4}, moved ({:.3}, {:.3})",
            num(&t["phi_deg"]),
            num(&t["scale"]),
            num(&t["t"][0]),
            num(&t["t"][1])
        )?;
    }
    print_edges(w, plan)?;
    writeln!(w, "\ntape residuals (solved - taped, mm):")?;
    for (k, v) in plan["solve"]["residuals"].as_object().unwrap() {
        writeln!(w, "  {k:10} {:+6.0}", 1000.0 * num(v))?;
    }
    print_lidar_residuals(w, m, sol)?;
    print_areas(w, plan)?;
    writeln!(w, "\nparameters:")?;
    for (name, p) in plan["solve"]["parameters"].as_object().unwrap() {
        let how = match p["estimated"].as_bool() {
            Some(true) => "estimated",
            _ => "held",
        };
        writeln!(
            w,
            "  {name:12} {:>8} ± {:<8} {how}",
            or_dash(p["value"].as_f64(), 4),
            or_dash(p["sigma"].as_f64(), 4)
        )?;
    }
    Ok(())
}

/// Each face's taped, solved and plan-image length, and the readings on it: `-` when only relations
/// to other faces fix it.
fn print_edges(w: &mut impl Write, plan: &Value) -> io::Result<()> {
    writeln!(
        w,
        "{:6} {:10} {:>7} {:>7} {:>6} {:>6}  evidence",
        "edge", "dir", "taped", "solved", "sigma", "photo"
    )?;
    for (name, e) in plan["faces"].as_object().unwrap() {
        let s = num(&e["sigma"]);
        let evidence: Vec<&str> = e["evidence"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| match v.as_str().unwrap() {
                "occupancy_map" => "lidar",
                "plan_image" => "plan",
                k => k,
            })
            .collect();
        let evidence = match evidence.is_empty() {
            true => "-".to_string(),
            false => evidence.join("+"),
        };
        let taped = e["taped"]
            .as_f64()
            .map(|v| format!("{v}"))
            .unwrap_or_default();
        let photo = e["photo"]
            .as_f64()
            .map(|v| format!("{v:.2}"))
            .unwrap_or_default();
        let dir = match e["dir"].as_str() {
            Some("angle") => e["angle"].as_str().unwrap_or("angle"),
            Some(d) => d,
            None => "",
        };
        writeln!(
            w,
            "{:6} {:10} {:>7} {:7.3} {:6.3} {:>6}  {evidence}",
            name,
            dir,
            taped,
            num(&e["length"]),
            s,
            photo
        )?;
    }
    Ok(())
}

/// One line per lidar segment: its face, then each endpoint's residual in millimetres.
fn print_lidar_residuals(w: &mut impl Write, m: &Measurements, sol: &Solution) -> io::Result<()> {
    let segments = sol
        .residual_origins()
        .any(|(o, _)| matches!(o, ResidualOrigin::Segment { .. }));
    if !segments {
        return Ok(());
    }
    writeln!(w, "\nlidar residuals (mm, per endpoint):")?;
    let mut last: Option<(&str, usize)> = None;
    let mut line = String::new();
    for (origin, r) in sol.residual_origins() {
        let ResidualOrigin::Segment { reference, index } = origin else {
            continue;
        };
        let key = (reference.as_str(), *index);
        if last != Some(key) {
            if !line.is_empty() {
                writeln!(w, "{line}")?;
            }
            let face = match &m.references[reference] {
                Reference::OccupancyMap(om) => om.segments[*index].face.as_str(),
                _ => "",
            };
            line = format!("  {face:5}");
            last = Some(key);
        }
        let sigma = m.references[reference].sigma();
        line += &format!(" {:+5.0}", 1000.0 * r * sigma);
    }
    if !line.is_empty() {
        writeln!(w, "{line}")?;
    }
    Ok(())
}

fn print_areas(w: &mut impl Write, plan: &Value) -> io::Result<()> {
    for floor in plan["floors"].as_array().unwrap() {
        let walls = floor["walls"].as_object().unwrap();
        writeln!(
            w,
            "\nfloor {}: {} nodes, {} walls, {} openings",
            floor["id"].as_str().unwrap_or(""),
            floor["nodes"].as_object().unwrap().len(),
            walls.len(),
            floor["openings"].as_array().unwrap().len()
        )?;
        writeln!(w, "areas:")?;
        for r in floor["rooms"].as_object().unwrap().values() {
            let p = r["image_area"]
                .as_f64()
                .map(|v| format!("plan {v}"))
                .unwrap_or_default();
            let name = r["name"].as_str().unwrap_or("");
            writeln!(w, "  {name:15} {:6.2}  {p}", num(&r["area"]))?;
        }
        for r in floor["outdoor"].as_array().unwrap() {
            let name = r["name"].as_str().unwrap_or("");
            writeln!(w, "  {name:15} {:6.2}  outdoor", num(&r["area"]))?;
        }
    }
    Ok(())
}
