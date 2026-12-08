//! Levenberg–Marquardt on the whitened residuals, and the posterior covariance.

use nalgebra::{DMatrix, DVector};

use crate::jet::Val;
use crate::model::{Corner, FaceRef, Measurements, Transform};
use crate::problem::{Jac, Problem, Quantity, ResidualOrigin, SolveOptions};
use crate::Error;

/// A solved plan: the unknowns at the optimum and their covariance.
pub struct Solution {
    pub(crate) prob: Problem,
    pub x: Vec<f64>,
    /// Posterior covariance of the unknowns, `(J^T J)^-1` of the whitened residuals.
    pub cov: DMatrix<f64>,
    /// Whitened residuals at the optimum.
    pub residuals: Vec<f64>,
    pub cost: f64,
    pub iterations: usize,
}

/// Gradient of a scalar function of the unknowns, as (column, value) pairs.
pub type Grad = Vec<(usize, f64)>;

fn normal_equations(jac: &Jac, r: &[f64], n: usize) -> (DMatrix<f64>, DVector<f64>) {
    let mut a = DMatrix::zeros(n, n);
    let mut g = DVector::zeros(n);
    for (i, ri) in r.iter().enumerate().take(jac.rows()) {
        for (ci, vi) in jac.row(i) {
            g[ci] += vi * ri;
            for (cj, vj) in jac.row(i) {
                a[(ci, cj)] += vi * vj;
            }
        }
    }
    (a, g)
}

fn solve_spd(m: DMatrix<f64>, b: &DVector<f64>) -> DVector<f64> {
    match m.clone().cholesky() {
        Some(ch) => ch.solve(b),
        None => m.lu().solve(b).unwrap_or_else(|| DVector::zeros(b.len())),
    }
}

/// Inverse of the information matrix. When it is singular, a ridge of `RIDGE` times its largest
/// diagonal entry is added first, so a direction nothing measures gets a variance about 1e9 times
/// the best-measured one's: its sigma reads as unknown, not as zero.
pub(crate) fn covariance(a: DMatrix<f64>) -> DMatrix<f64> {
    if let Some(ch) = a.clone().cholesky() {
        return ch.inverse();
    }
    let n = a.nrows();
    let lambda = RIDGE * a.diagonal().max().max(f64::MIN_POSITIVE);
    let ridged = a + DMatrix::identity(n, n) * lambda;
    match ridged.clone().cholesky() {
        Some(ch) => ch.inverse(),
        None => ridged.pseudo_inverse(0.0).expect("SVD pseudo-inverse"),
    }
}

const RIDGE: f64 = 1e-9;

fn dot(a: &[f64], b: &[f64]) -> f64 {
    a.iter().zip(b).map(|(x, y)| x * y).sum()
}

/// Levenberg–Marquardt with Marquardt's diagonal scaling, then Gauss–Newton steps to the stationary
/// point.
fn levenberg_marquardt(prob: &Problem, mut x: Vec<f64>) -> (Vec<f64>, usize) {
    let n = prob.n;
    let mut r = Vec::new();
    let mut r2 = Vec::new();
    let mut jac = Jac::default();
    let mut lam = 1e-3;
    let mut iterations = 0;
    for it in 0..200 {
        iterations = it + 1;
        prob.eval(&x, &mut r, Some(&mut jac));
        let cost = dot(&r, &r);
        let (a, g) = normal_equations(&jac, &r, n);
        let neg_g = -g;
        let (accepted, c2, step_max) = loop {
            let mut m = a.clone();
            for i in 0..n {
                m[(i, i)] += lam * (a[(i, i)] + 1e-9);
            }
            let step = solve_spd(m, &neg_g);
            let step_max = step.amax();
            let xt: Vec<f64> = x.iter().zip(step.iter()).map(|(a, b)| a + b).collect();
            prob.eval(&xt, &mut r2, None);
            let c2 = dot(&r2, &r2);
            if c2 < cost {
                x = xt;
                lam = (lam / 3.0).max(1e-9);
                break (true, c2, step_max);
            }
            lam *= 4.0;
            if lam > 1e9 || step_max < 1e-12 {
                break (false, c2, step_max);
            }
        };
        if !accepted || step_max < 1e-10 || (cost - c2).abs() < 1e-15 * cost.max(1.0) {
            break;
        }
    }
    // The cost is flat to rounding within ~1e-8 m along loosely held directions, so cost-tested
    // steps stop short there. Undamped Gauss-Newton steps solve for the stationary point itself,
    // which makes the result independent of the path (and of libm differences between targets).
    for _ in 0..8 {
        prob.eval(&x, &mut r, Some(&mut jac));
        let (a, g) = normal_equations(&jac, &r, n);
        let step = solve_spd(a, &-g);
        let step_max = step.amax();
        if !step_max.is_finite() || step_max > 1e-4 {
            break;
        }
        for (xi, si) in x.iter_mut().zip(step.iter()) {
            *xi += si;
        }
        iterations += 1;
        if step_max < 1e-13 {
            break;
        }
    }
    (x, iterations)
}

fn finish(prob: Problem, x0: Vec<f64>) -> Solution {
    let (x, iterations) = levenberg_marquardt(&prob, x0);
    let mut r = Vec::new();
    let mut jac = Jac::default();
    prob.eval(&x, &mut r, Some(&mut jac));
    let (a, _) = normal_equations(&jac, &r, prob.n);
    let cov = covariance(a);
    let cost = dot(&r, &r);
    Solution {
        prob,
        x,
        cov,
        residuals: r,
        cost,
        iterations,
    }
}

pub fn solve_with(m: &Measurements, opt: &SolveOptions) -> Result<Solution, Error> {
    let prob = Problem::build(m, opt)?;
    let x0 = prob.x0.clone();
    Ok(finish(prob, x0))
}

/// Solves with `opt`, starting from `start`'s values of the unknowns both solves share.
pub fn solve_from(
    m: &Measurements,
    opt: &SolveOptions,
    start: &Solution,
) -> Result<Solution, Error> {
    let prob = Problem::build(m, opt)?;
    let mut x0 = prob.x0.clone();
    let pairs = |a: [Val; 2], b: [Val; 2]| a.into_iter().zip(b);
    for (id, v) in &prob.geo.nodes {
        for (to, from) in pairs(*v, start.prob.geo.nodes[id]) {
            if let (Val::Var(i), Val::Var(j)) = (to, from) {
                x0[i] = start.x[j];
            }
        }
    }
    for (id, v) in &prob.params {
        if let (Val::Var(i), Some(Val::Var(j))) = (v, start.prob.params.get(id)) {
            x0[*i] = start.x[*j];
        }
    }
    for (id, &i) in &prob.transforms {
        if let Some(&j) = start.prob.transforms.get(id) {
            x0[i..i + 4].copy_from_slice(&start.x[j..j + 4]);
        }
    }
    Ok(finish(prob, x0))
}

/// Solves with every piece of evidence on.
pub fn solve(m: &Measurements) -> Result<Solution, Error> {
    solve_with(m, &SolveOptions::default())
}

/// A solved scalar: its value and its standard deviation.
#[derive(Debug, Clone, Copy)]
pub struct Estimate {
    pub value: f64,
    pub sigma: f64,
}

impl Solution {
    /// `g^T C g` for a gradient `g`.
    pub fn variance(&self, g: &[(usize, f64)]) -> f64 {
        let mut v = 0.0;
        for &(i, gi) in g {
            for &(j, gj) in g {
                v += gi * gj * self.cov[(i, j)];
            }
        }
        v.max(0.0)
    }

    pub fn sigma(&self, g: &[(usize, f64)]) -> f64 {
        self.variance(g).sqrt()
    }

    fn estimate(&self, q: Quantity) -> (Estimate, Grad) {
        let (value, g) = self.prob.quantity(&self.x, q);
        let sigma = self.sigma(&g);
        (Estimate { value, sigma }, g)
    }

    /// A node's solved position, and the root-mean-square error of that position.
    pub fn node(&self, id: &str) -> Option<([f64; 2], f64)> {
        let n = self.prob.geo.nodes.get_index_of(id)?;
        let v = self.prob.geo.nodes[n];
        let at = [v[0].value(&self.x), v[1].value(&self.x)];
        let var: f64 = v
            .iter()
            .map(|c| match c {
                Val::Var(i) => self.cov[(*i, *i)].max(0.0),
                Val::Const(_) => 0.0,
            })
            .sum();
        Some((at, var.sqrt()))
    }

    pub fn corner(&self, c: &Corner) -> Option<[f64; 2]> {
        let ix = self.prob.geo.corner_ix(c)?;
        Some([
            self.prob.value(&self.x, Quantity::Corner(ix, 0)),
            self.prob.value(&self.x, Quantity::Corner(ix, 1)),
        ])
    }

    /// The corners of a room in its node order.
    pub fn inner(&self, room: &str) -> Option<Vec<[f64; 2]>> {
        let r = self.prob.geo.rooms.get_index_of(room)?;
        Some(
            (0..self.prob.geo.rooms[r].nodes.len())
                .map(|k| {
                    [
                        self.prob.value(&self.x, Quantity::Corner((r, k), 0)),
                        self.prob.value(&self.x, Quantity::Corner((r, k), 1)),
                    ]
                })
                .collect(),
        )
    }

    /// The length of a room's side on a wall, and its gradient.
    pub fn side(&self, face: &FaceRef) -> Option<(Estimate, Grad)> {
        let (r, k) = self.prob.geo.face_ix(face)?;
        Some(self.estimate(Quantity::Side(r, k)))
    }

    /// The distance between two corners, and its gradient.
    pub fn distance(&self, a: &Corner, b: &Corner) -> Option<(Estimate, Grad)> {
        let a = self.prob.geo.corner_ix(a)?;
        let b = self.prob.geo.corner_ix(b)?;
        Some(self.estimate(Quantity::Distance(a, b)))
    }

    /// A parameter's value in its own unit, and its column when it was estimated.
    pub fn param(&self, m: &Measurements, id: &str) -> Option<(f64, Option<usize>)> {
        let k = m.parameters.get(id)?.scale();
        self.prob.params.get(id).map(|v| match *v {
            Val::Var(i) => (self.x[i] / k, Some(i)),
            Val::Const(c) => (c / k, None),
        })
    }

    /// An image source's fitted transform; `None` when it was not in the solve.
    pub fn transform(&self, id: &str) -> Option<Transform> {
        let &c = self.prob.transforms.get(id)?;
        Some(Transform {
            rotation_deg: self.x[c].to_degrees(),
            scale: self.x[c + 1],
            offset: [self.x[c + 2], self.x[c + 3]],
        })
    }

    pub fn residual_origins(&self) -> impl Iterator<Item = (&ResidualOrigin, f64)> {
        self.prob
            .residuals
            .iter()
            .map(|r| &r.origin)
            .zip(self.residuals.iter().copied())
    }

    /// Each residual's origin, whitened value and sigma.
    pub fn residuals_with_sigma(&self) -> impl Iterator<Item = (&ResidualOrigin, f64, f64)> {
        self.prob
            .residuals
            .iter()
            .zip(self.residuals.iter().copied())
            .map(|(r, v)| (&r.origin, v, r.sigma))
    }

    pub fn unknowns(&self) -> usize {
        self.prob.n
    }

    /// The wall direction at a node as the room walks it, for each of the room's corners: the
    /// incoming and outgoing unit directions.
    pub fn turn(&self, c: &Corner) -> Option<([f64; 2], [f64; 2])> {
        let (r, k) = self.prob.geo.corner_ix(c)?;
        let room = &self.prob.geo.rooms[r];
        let len = room.nodes.len();
        let at = |i: usize| {
            let v = self.prob.geo.nodes[room.nodes[i]];
            [v[0].value(&self.x), v[1].value(&self.x)]
        };
        let (p, n, q) = (at((k + len - 1) % len), at(k), at((k + 1) % len));
        let unit = |a: [f64; 2], b: [f64; 2]| {
            let d = [b[0] - a[0], b[1] - a[1]];
            let l = d[0].hypot(d[1]);
            [d[0] / l, d[1] / l]
        };
        Some((unit(p, n), unit(n, q)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_unmeasured_direction_has_a_large_variance() {
        let cov = covariance(DMatrix::from_diagonal(&DVector::from_vec(vec![4.0, 0.0])));
        assert!((cov[(0, 0)] - 0.25).abs() < 1e-6);
        assert!(cov[(1, 1)] > 1e6, "variance {}", cov[(1, 1)]);
    }
}
