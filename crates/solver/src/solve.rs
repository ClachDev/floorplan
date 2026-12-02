//! Levenberg–Marquardt on the whitened residuals, and the posterior covariance.

use nalgebra::{DMatrix, DVector};

use crate::model::Measurements;
use crate::problem::{Jac, PVal, Problem, ResidualOrigin, SolveOptions};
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

pub(crate) fn normal_equations(jac: &Jac, r: &[f64], n: usize) -> (DMatrix<f64>, DVector<f64>) {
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

pub fn solve_with(m: &Measurements, opt: &SolveOptions) -> Result<Solution, Error> {
    let prob = Problem::build(m, opt)?;
    let (x, iterations) = levenberg_marquardt(&prob, prob.x0.clone());
    let mut r = Vec::new();
    let mut jac = Jac::default();
    prob.eval(&x, &mut r, Some(&mut jac));
    let (a, _) = normal_equations(&jac, &r, prob.n);
    let cov = covariance(a);
    let cost = dot(&r, &r);
    Ok(Solution {
        prob,
        x,
        cov,
        residuals: r,
        cost,
        iterations,
    })
}

/// Solves with every piece of evidence on.
pub fn solve(m: &Measurements) -> Result<Solution, Error> {
    solve_with(m, &SolveOptions::default())
}

impl Solution {
    pub fn corner(&self, id: &str) -> Option<[f64; 2]> {
        self.prob
            .corners
            .get(id)
            .map(|&c| Problem::corner(&self.x, c))
    }

    pub fn corner_ids(&self) -> impl Iterator<Item = &String> {
        self.prob.corners.keys()
    }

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

    /// Length of a face and its gradient.
    pub fn face_length(&self, face: &str) -> Option<(f64, Grad)> {
        let fx = self.prob.faces.get(face)?;
        let (pa, pb) = (
            Problem::corner(&self.x, fx.a),
            Problem::corner(&self.x, fx.b),
        );
        let d = [pb[0] - pa[0], pb[1] - pa[1]];
        let l = d[0].hypot(d[1]);
        let u = [d[0] / l, d[1] / l];
        Some((
            l,
            vec![
                (2 * fx.b, u[0]),
                (2 * fx.b + 1, u[1]),
                (2 * fx.a, -u[0]),
                (2 * fx.a + 1, -u[1]),
            ],
        ))
    }

    /// Value of a parameter in solver units (metres, radians), and its column when it was
    /// estimated.
    pub fn param(&self, name: &str) -> Option<(f64, Option<usize>)> {
        self.prob.params.get(name).map(|pv| match *pv {
            PVal::Var(i) => (self.x[i], Some(i)),
            PVal::Const(v) => (v, None),
        })
    }

    /// Map transform `[rotation, tx, ty, scale]` of an occupancy map.
    pub fn map_transform(&self, id: &str) -> Option<[f64; 4]> {
        self.prob
            .maps
            .get(id)
            .map(|&c| [self.x[c], self.x[c + 1], self.x[c + 2], self.x[c + 3]])
    }

    pub fn normal_out(&self, face: &str) -> Option<[f64; 2]> {
        self.prob
            .faces
            .get(face)
            .map(|fx| self.prob.normal_out(&self.x, fx))
    }

    pub fn image_length(&self, face: &str) -> Option<f64> {
        self.prob.image_lengths.get(face).copied()
    }

    pub fn residual_origins(&self) -> impl Iterator<Item = (&ResidualOrigin, f64)> {
        self.prob
            .residuals
            .iter()
            .map(|r| &r.origin)
            .zip(self.residuals.iter().copied())
    }

    pub fn unknowns(&self) -> usize {
        self.prob.n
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
