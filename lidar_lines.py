"""Fit straight wall segments to the lidar map by RANSAC and print them in map metres.
The segments in data/measurements.json (references.mote_2026_08_02.segments) were read off
this output and matched to faces by hand."""
import os, subprocess
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
png = os.path.join(HERE, "data", "lidar", "map_raw.png")
raw = subprocess.run(["convert", png, "-colorspace", "gray", "-depth", "8", "gray:-"], capture_output=True, check=True).stdout
w, h, res = 236, 181, 0.05
g = np.frombuffer(raw, dtype=np.uint8).reshape(h, w)
occ = np.argwhere(g < 50)
pts = np.c_[occ[:, 1] * res, occ[:, 0] * res]
rng = np.random.default_rng(0)
rem = pts.copy()
lines = []
for _ in range(40):
    best = None
    for _ in range(4000):
        i, j = rng.choice(len(rem), 2, replace=False)
        p, q = rem[i], rem[j]; d = q - p; L = np.hypot(*d)
        if L < 0.6: continue
        n = np.array([-d[1], d[0]]) / L
        inl = np.abs((rem - p) @ n) < 0.04
        if inl.sum() > (best[0] if best else 8):
            t = (rem[inl] - p) @ d / L; o = np.argsort(t); ts = t[o]
            gaps = np.where(np.diff(ts) > 0.35)[0]; starts = np.r_[0, gaps + 1]; ends = np.r_[gaps, len(ts) - 1]
            k = np.argmax(ends - starts); run = np.where(inl)[0][o][starts[k]:ends[k] + 1]
            if len(run) > (best[0] if best else 8): best = (len(run), run)
    if not best or best[0] < 12: break
    P = rem[best[1]]; c = P.mean(0); u = np.linalg.svd(P - c)[2][0]; t = (P - c) @ u
    a, b = c + u * t.min(), c + u * t.max()
    lines.append((len(P), np.degrees(np.arctan2(u[1], u[0])) % 180, a, b))
    rem = np.delete(rem, best[1], axis=0)
for n, ang, a, b in sorted(lines, key=lambda l: l[2][0]):
    print(f"n={n:3d} ang={ang:6.1f}  ({a[0]:.2f},{a[1]:.2f}) -> ({b[0]:.2f},{b[1]:.2f})  len {np.hypot(*(b - a)):.2f}")
