//! Forward-mode derivatives. Every residual is written once, generic over [`Real`]: evaluated on
//! `f64` it gives the value, on [`Jet`] it gives the value and its exact gradient over the
//! residual's own unknowns, which [`Seed`] numbers on first use.

use std::ops::{Add, Div, Mul, Neg, Sub};

/// The most unknowns one residual depends on: two corners, each three nodes and two thicknesses.
pub(crate) const N: usize = 16;

pub(crate) trait Real:
    Copy
    + Add<Output = Self>
    + Sub<Output = Self>
    + Mul<Output = Self>
    + Div<Output = Self>
    + Neg<Output = Self>
    + Add<f64, Output = Self>
    + Sub<f64, Output = Self>
    + Mul<f64, Output = Self>
{
    fn cst(v: f64) -> Self;
    fn val(self) -> f64;
    fn sqrt(self) -> Self;
    fn sin(self) -> Self;
    fn cos(self) -> Self;
}

impl Real for f64 {
    fn cst(v: f64) -> Self {
        v
    }
    fn val(self) -> f64 {
        self
    }
    fn sqrt(self) -> Self {
        f64::sqrt(self)
    }
    fn sin(self) -> Self {
        f64::sin(self)
    }
    fn cos(self) -> Self {
        f64::cos(self)
    }
}

/// A value and its partial derivatives with respect to up to `N` local unknowns.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Jet {
    pub v: f64,
    pub d: [f64; N],
}

impl Jet {
    fn map(self, v: f64, k: f64) -> Jet {
        let mut d = self.d;
        for x in &mut d {
            *x *= k;
        }
        Jet { v, d }
    }
}

impl Add for Jet {
    type Output = Jet;
    fn add(self, o: Jet) -> Jet {
        let mut d = self.d;
        for (x, y) in d.iter_mut().zip(o.d) {
            *x += y;
        }
        Jet { v: self.v + o.v, d }
    }
}

impl Sub for Jet {
    type Output = Jet;
    fn sub(self, o: Jet) -> Jet {
        let mut d = self.d;
        for (x, y) in d.iter_mut().zip(o.d) {
            *x -= y;
        }
        Jet { v: self.v - o.v, d }
    }
}

impl Mul for Jet {
    type Output = Jet;
    fn mul(self, o: Jet) -> Jet {
        let mut d = [0.0; N];
        for ((x, a), b) in d.iter_mut().zip(self.d).zip(o.d) {
            *x = a * o.v + b * self.v;
        }
        Jet { v: self.v * o.v, d }
    }
}

impl Div for Jet {
    type Output = Jet;
    fn div(self, o: Jet) -> Jet {
        let v = self.v / o.v;
        let mut d = [0.0; N];
        for ((x, a), b) in d.iter_mut().zip(self.d).zip(o.d) {
            *x = (a - v * b) / o.v;
        }
        Jet { v, d }
    }
}

impl Neg for Jet {
    type Output = Jet;
    fn neg(self) -> Jet {
        self.map(-self.v, -1.0)
    }
}

impl Add<f64> for Jet {
    type Output = Jet;
    fn add(self, o: f64) -> Jet {
        Jet {
            v: self.v + o,
            d: self.d,
        }
    }
}

impl Sub<f64> for Jet {
    type Output = Jet;
    fn sub(self, o: f64) -> Jet {
        Jet {
            v: self.v - o,
            d: self.d,
        }
    }
}

impl Mul<f64> for Jet {
    type Output = Jet;
    fn mul(self, o: f64) -> Jet {
        self.map(self.v * o, o)
    }
}

impl Real for Jet {
    fn cst(v: f64) -> Self {
        Jet { v, d: [0.0; N] }
    }
    fn val(self) -> f64 {
        self.v
    }
    fn sqrt(self) -> Self {
        let r = self.v.sqrt();
        self.map(r, 0.5 / r)
    }
    fn sin(self) -> Self {
        let (s, c) = self.v.sin_cos();
        self.map(s, c)
    }
    fn cos(self) -> Self {
        let (s, c) = self.v.sin_cos();
        self.map(c, -s)
    }
}

/// Where a residual reads its unknowns.
pub(crate) trait Ctx {
    type S: Real;
    fn var(&mut self, col: usize) -> Self::S;
}

/// Values only.
pub(crate) struct Plain<'a>(pub &'a [f64]);

impl Ctx for Plain<'_> {
    type S = f64;
    fn var(&mut self, col: usize) -> f64 {
        self.0[col]
    }
}

/// Values with gradients: the first use of a column takes the next local slot.
pub(crate) struct Seed<'a> {
    x: &'a [f64],
    cols: [usize; N],
    len: usize,
}

impl<'a> Seed<'a> {
    pub fn new(x: &'a [f64]) -> Self {
        Seed {
            x,
            cols: [0; N],
            len: 0,
        }
    }

    /// The gradient of `j` as (column, value) pairs.
    pub fn scatter(&self, j: &Jet, out: &mut Vec<(usize, f64)>) {
        for k in 0..self.len {
            out.push((self.cols[k], j.d[k]));
        }
    }
}

impl Ctx for Seed<'_> {
    type S = Jet;
    fn var(&mut self, col: usize) -> Jet {
        let k = match self.cols[..self.len].iter().position(|&c| c == col) {
            Some(k) => k,
            None => {
                assert!(self.len < N, "a residual depends on more than {N} unknowns");
                self.cols[self.len] = col;
                self.len += 1;
                self.len - 1
            }
        };
        let mut d = [0.0; N];
        d[k] = 1.0;
        Jet { v: self.x[col], d }
    }
}

/// A scalar input: an unknown's column, or a value held fixed.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum Val {
    Var(usize),
    Const(f64),
}

impl Val {
    pub fn get<C: Ctx>(self, c: &mut C) -> C::S {
        match self {
            Val::Var(col) => c.var(col),
            Val::Const(v) => C::S::cst(v),
        }
    }

    pub fn value(self, x: &[f64]) -> f64 {
        match self {
            Val::Var(col) => x[col],
            Val::Const(v) => v,
        }
    }
}
