use std::io::{self, Write};
use std::path::PathBuf;
use std::process::ExitCode;

use clap::{Parser, Subcommand};
use floorplan_solver::check::{Item, Reading, Step, Want};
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
    /// Report which readings the survey still needs; exits 1 when it is incomplete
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
            "floorplan: folded rooms: {}. Their solved corners run the other way from their sketch; move their nodes nearer the true plan.",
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
    match &r.want {
        Want::Dimension { from, to } => format!("tape {from} to {to}"),
        Want::Parameter { parameter } => format!("measure {parameter}"),
        Want::OpeningField { opening, field } => format!("tape {opening} {field}"),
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
    print_constraints(w, r)?;
    if !r.unnamed_loops.is_empty() {
        writeln!(w, "\nclosed loops of walls that no room names:")?;
        for l in &r.unnamed_loops {
            writeln!(w, "  {:6.2} m²  {}", l.area, l.walls.join(" "))?;
        }
    }
    if !r.strained.is_empty() {
        writeln!(
            w,
            "\nstrained (residual at or over 2 sigma, plan-image picks and segments off):"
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
    if let Some(p) = &it.parameter {
        extra += &format!("  via {p}");
    }
    if !it.pushes.is_empty() {
        extra += &format!("  pushes {}", it.pushes.join(" "));
    }
    writeln!(
        w,
        "  {:44} {:>8} ± {:<8} {} {class}{extra}",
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
            "  {:2}. {:50} resolves {}",
            i + 1,
            describe(&step.reading),
            step.reading.resolves.join(" ")
        )?;
        for alt in &step.alternatives {
            writeln!(
                w,
                "      or {:47} resolves {}",
                describe(alt),
                alt.resolves.join(" ")
            )?;
        }
    }
    Ok(())
}

fn print_constraints(w: &mut impl Write, r: &CheckReport) -> io::Result<()> {
    if !r.unverified.is_empty() {
        writeln!(
            w,
            "\nunverified constraints ({}, sourced only from a plan image or the sketch):",
            r.unverified.len()
        )?;
        for u in &r.unverified {
            writeln!(
                w,
                "  {:3} {:10} {:48} {}",
                u.index,
                u.kind,
                u.subjects.join(" "),
                u.source
            )?;
        }
    }
    if !r.candidates.is_empty() {
        writeln!(w, "\ncandidate constraints:")?;
        for s in &r.candidates {
            writeln!(
                w,
                "  {:3} {:10} {:48} {}",
                s.index,
                s.kind,
                s.subjects.join(" "),
                s.note.as_deref().unwrap_or("")
            )?;
        }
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
    for (id, s) in plan["sources"].as_object().unwrap() {
        let t = &s["transform"];
        writeln!(
            w,
            "{id}: rotated {:.2} deg, {:.5} m per pixel, offset ({:.3}, {:.3})",
            num(&t["rotation_deg"]),
            num(&t["scale"]),
            num(&t["offset"][0]),
            num(&t["offset"][1])
        )?;
    }
    for (fid, floor) in plan["floors"].as_object().unwrap() {
        print_sides(w, fid, floor)?;
    }
    if let Some(dims) = plan["dimensions"].as_object().filter(|d| !d.is_empty()) {
        writeln!(w, "\ntaped residuals (solved - taped, mm):")?;
        for (k, v) in dims {
            writeln!(w, "  {k:24} {:+6.0}", 1000.0 * num(&v["residual"]))?;
        }
    }
    print_image_residuals(w, m, sol)?;
    writeln!(w, "\nparameters:")?;
    for (id, p) in plan["parameters"].as_object().unwrap() {
        let how = match m.parameters[id].source.as_deref() {
            Some(s) => s,
            None if p.get("sigma").is_some() => "solved",
            None => "held",
        };
        writeln!(
            w,
            "  {id:16} {:>9} ± {:<8} {how}",
            or_dash(p["value"].as_f64(), 4),
            or_dash(p["sigma"].as_f64(), 4)
        )?;
    }
    Ok(())
}

/// Each room's sides: solved length, sigma and the sources that measure it, `-` when only other
/// readings fix it.
fn print_sides(w: &mut impl Write, fid: &str, floor: &Value) -> io::Result<()> {
    writeln!(
        w,
        "\nfloor {fid}: {} nodes, {} walls, {} openings",
        floor["nodes"].as_object().unwrap().len(),
        floor["walls"].as_object().unwrap().len(),
        floor["openings"].as_object().unwrap().len()
    )?;
    for (rid, r) in floor["rooms"].as_object().unwrap() {
        writeln!(
            w,
            "{rid} ({}): {:.2} m²",
            r["kind"].as_str().unwrap_or(""),
            num(&r["area"])
        )?;
        for (wall, s) in r["sides"].as_object().unwrap() {
            let ev: Vec<&str> = s["evidence"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(Value::as_str)
                .collect();
            let ev = if ev.is_empty() {
                "-".to_string()
            } else {
                ev.join("+")
            };
            writeln!(
                w,
                "  {wall:24} {:7.3} ± {:5.3}  {ev}",
                num(&s["value"]),
                num(&s["sigma"])
            )?;
        }
    }
    Ok(())
}

/// Per image source, the root-mean-square residual of its picks and of its segment ends, in
/// millimetres.
fn print_image_residuals(w: &mut impl Write, m: &Measurements, sol: &Solution) -> io::Result<()> {
    for id in m.sources.keys() {
        let mut picks = (0.0, 0usize);
        let mut segs = (0.0, 0usize);
        for (o, r, sigma) in sol.residuals_with_sigma() {
            let e = 1000.0 * r * sigma;
            match o {
                ResidualOrigin::Pick { source, .. } if source == id => {
                    picks.0 += e * e;
                    picks.1 += 1;
                }
                ResidualOrigin::Segment { source, .. } if source == id => {
                    segs.0 += e * e;
                    segs.1 += 1;
                }
                _ => {}
            }
        }
        let rms = |(ss, n): (f64, usize)| (ss / n as f64).sqrt();
        if picks.1 > 0 {
            writeln!(
                w,
                "{id}: {} pick residuals, rms {:.0} mm",
                picks.1,
                rms(picks)
            )?;
        }
        if segs.1 > 0 {
            writeln!(
                w,
                "{id}: {} segment-end residuals, rms {:.0} mm",
                segs.1,
                rms(segs)
            )?;
        }
    }
    Ok(())
}
