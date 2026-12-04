#!/usr/bin/env python
"""Train + export the SAR-native x2 super-resolution net (sar-sr-x2-l).

  # train (needs CUDA torch + rasterio — the `vision` pixi env)
  python tools/train_sar_sr.py train --chips /mnt/archive/nisar_breakup_2026/gcov \
      --ckpt /mnt/archive/nisar_breakup_2026/sar_sr/model.pt

  # export (needs onnx + onnxruntime — the `onnx-export` env, run with -I)
  onnx-python -I tools/train_sar_sr.py export \
      --ckpt /mnt/archive/nisar_breakup_2026/sar_sr/model.pt \
      --out app/public/models/sar-sr-x2-l.onnx

Self-supervised: there is no finer-than-native SAR to learn from, so the
pairs are made by multilooking. HR = native GCOV power box-filtered by b
(b in {1, 2}); LR = HR box-filtered 2x2 — the same power-domain box filter
SARdine's ROI extractor applies. The net maps LR dB -> HR dB.

What that buys, honestly: an L1 loss cannot predict a speckle realization,
so the output is the conditional median — sharper edges than interpolation,
smoother than a true single-look image. It recovers structure a 2x multilook
blurred; it does not add information the sensor never recorded.

The exported graph is self-contained (same rule as export_unet_onnx.py):
standardization, the validity mask and the dB -> linear-power conversion are
ONNX nodes. Output is linear power at 2x, 0 where the input was nodata.

Nodata reaches the graph as the finite sentinel NODATA (the manifest's
`sardine:nodata`; the backend substitutes it for NaN), never as NaN: on
ORT-web's WebGPU provider the IsNaN/IsInf/Where pattern returns garbage
(measured: every pixel read as 1.0), the same failure class as GLSL isnan().
The mask is therefore a plain Greater + multiply.
"""
import argparse, json, math, sys, time
from pathlib import Path

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F

# One fixed dB standardization for any polarization (co-pol sits above,
# cross-pol below; the net is trained on both).
MEAN, STD = -15.0, 8.0
SCALE = 2
NODATA = -9999.0  # dB sentinel; anything below NODATA_BELOW is nodata
NODATA_BELOW = -1000.0
# Rivers held out entirely: test chips share no site with training.
TEST_SITES = ('Copper_River', 'Kobuk_River', 'Kuparuk_River')


class ResBlock(nn.Module):
    def __init__(s, c):
        super().__init__()
        s.a = nn.Conv2d(c, c, 3, padding=1); s.b = nn.Conv2d(c, c, 3, padding=1)

    def forward(s, x):
        return x + s.b(F.relu(s.a(x)))


class SRNet(nn.Module):
    """EDSR-style: conv features -> PixelShuffle(2), added to a
    nearest-neighbour upsample of the input. Fully convolutional, no
    normalization layers, no Resize op (PixelShuffle only) so it runs on
    every ORT-web execution provider at any H/W."""

    def __init__(s, c=48, blocks=8):
        super().__init__()
        s.head = nn.Conv2d(1, c, 3, padding=1)
        s.body = nn.Sequential(*[ResBlock(c) for _ in range(blocks)])
        s.tail = nn.Conv2d(c, SCALE * SCALE, 3, padding=1)

    def forward(s, x):  # x: standardized dB, (N,1,h,w)
        f = s.head(x)
        f = f + s.body(f)
        base = F.pixel_shuffle(x.repeat(1, SCALE * SCALE, 1, 1), SCALE)  # nearest x2
        return base + F.pixel_shuffle(s.tail(f), SCALE)


class SRDeployable(nn.Module):
    """dB (NODATA sentinel) -> linear power at 2x. Pre/post baked into the
    graph; no NaN-testing ops (see module docstring)."""

    def __init__(s, net):
        super().__init__()
        s.net = net

    def forward(s, db):
        valid = (db > NODATA_BELOW).to(db.dtype)
        # clamp first so the sentinel is an ordinary number before the mask
        x = (torch.clamp(db, -60.0, 30.0) - MEAN) / STD * valid
        y = s.net(x) * STD + MEAN
        y = torch.clamp(y, -60.0, 30.0)
        power = torch.exp(y * (math.log(10.0) / 10.0))
        vup = F.pixel_shuffle(valid.repeat(1, SCALE * SCALE, 1, 1), SCALE)
        return power * vup


# ── training ────────────────────────────────────────────────────────────

def site_of(name):
    return name.split('__')[1].rsplit('_s', 1)[0]


def load_chips(root, n_train, n_test, seed):
    import rasterio
    from concurrent.futures import ThreadPoolExecutor
    rng = np.random.default_rng(seed)
    files = sorted(p.name for p in Path(root).glob('*.tif'))
    tr = [f for f in files if site_of(f) not in TEST_SITES]
    te = [f for f in files if site_of(f) in TEST_SITES]
    tr = list(rng.choice(tr, n_train, replace=False))
    te = list(rng.choice(te, n_test, replace=False))

    def read(f):
        with rasterio.open(Path(root) / f) as ds:
            a = ds.read(1).astype(np.float32)
        a[~(np.isfinite(a) & (a > 0))] = 0.0  # 0 = nodata from here on
        return a

    with ThreadPoolExecutor(16) as ex:
        return list(ex.map(read, tr)), list(ex.map(read, te)), tr, te


def sample(chips, rng, n, size):
    out = np.zeros((n, 1, size, size), np.float32)
    i = 0
    while i < n:
        a = chips[rng.integers(len(chips))]
        H, W = a.shape
        if H < size or W < size: continue
        y, x = rng.integers(H - size + 1), rng.integers(W - size + 1)
        c = a[y:y + size, x:x + size]
        if (c > 0).mean() < 0.5: continue
        k = rng.integers(4)
        c = np.rot90(c, k)
        if rng.random() < 0.5: c = c[:, ::-1]
        out[i, 0] = c; i += 1
    return out


def make_pair(native, b):
    """native power (0 = nodata) -> (LR dB with NaN, HR dB, loss mask)."""
    v = (native > 0).float()
    if b > 1:
        native = F.avg_pool2d(native, b); v = (F.avg_pool2d(v, b) == 1).float()
    hr = native; hv = v
    lr = F.avg_pool2d(hr, SCALE); lv = (F.avg_pool2d(hv, SCALE) == 1)
    lr_db = torch.where(lv, 10 * torch.log10(lr.clamp_min(1e-10)), torch.full_like(lr, float('nan')))
    hr_db = 10 * torch.log10(hr.clamp_min(1e-10))
    mask = hv * F.interpolate(lv.float(), scale_factor=SCALE, mode='nearest')
    return lr_db, hr_db, mask


def prep(lr_db):
    x = (lr_db - MEAN) / STD
    return torch.where(torch.isfinite(x), x, torch.zeros_like(x))


@torch.no_grad()
def evaluate(net, chips, dev, seed=7, n=512):
    """RMSE (dB) of model vs bicubic vs nearest on held-out sites, per base
    multilook b. Fully-valid crops only so the baselines are fair."""
    rng = np.random.default_rng(seed)
    res = {}
    for b in (1, 2):
        se = {'model': 0.0, 'bicubic': 0.0, 'nearest': 0.0}; cnt = 0
        for _ in range(n // 64):
            nat = torch.from_numpy(sample(chips, rng, 64, 128 * b)).to(dev)
            lr_db, hr_db, mask = make_pair(nat, b)
            x = prep(lr_db)
            preds = {
                'model': net(x) * STD + MEAN,
                'bicubic': F.interpolate(x, scale_factor=SCALE, mode='bicubic', align_corners=False) * STD + MEAN,
                'nearest': F.interpolate(x, scale_factor=SCALE, mode='nearest') * STD + MEAN,
            }
            for k, p in preds.items():
                se[k] += float((((p - hr_db) ** 2) * mask).sum())
            cnt += float(mask.sum())
        res[f'b{b}'] = {k: round(math.sqrt(v / cnt), 4) for k, v in se.items()}
    return res


def train(args):
    dev = 'cuda'
    torch.manual_seed(args.seed)
    t0 = time.time()
    tr, te, trn, ten = load_chips(args.chips, args.n_train, args.n_test, args.seed)
    print(f'loaded {len(tr)} train / {len(te)} test chips in {time.time()-t0:.0f}s', flush=True)
    net = SRNet().to(dev)
    print(f'params: {sum(p.numel() for p in net.parameters())/1e3:.0f}k', flush=True)
    opt = torch.optim.AdamW(net.parameters(), lr=args.lr, weight_decay=0)
    sched = torch.optim.lr_scheduler.OneCycleLR(opt, args.lr, total_steps=args.steps, pct_start=0.05)
    rng = np.random.default_rng(args.seed + 1)
    print('untrained:', evaluate(net, te, dev), flush=True)
    run = 0.0
    for step in range(1, args.steps + 1):
        b = 1 if rng.random() < 0.5 else 2
        nat = torch.from_numpy(sample(tr, rng, args.batch, 128 * b)).to(dev)
        lr_db, hr_db, mask = make_pair(nat, b)
        pred = net(prep(lr_db))
        loss = ((pred - (hr_db - MEAN) / STD).abs() * mask).sum() / mask.sum().clamp_min(1)
        opt.zero_grad(set_to_none=True); loss.backward()
        nn.utils.clip_grad_norm_(net.parameters(), 1.0)
        opt.step(); sched.step()
        run = loss.item() if step == 1 else 0.98 * run + 0.02 * loss.item()
        if step % 500 == 0:
            print(f'step {step:5d}  L1(norm) {run:.4f}  {time.time()-t0:.0f}s', flush=True)
        if step % 2000 == 0 or step == args.steps:
            net.eval(); print('  eval RMSE dB:', evaluate(net, te, dev), flush=True); net.train()
    net.eval()
    metrics = evaluate(net, te, dev)
    out = Path(args.ckpt); out.parent.mkdir(parents=True, exist_ok=True)
    torch.save(net.state_dict(), out)
    meta = {'metrics_rmse_db': metrics, 'steps': args.steps, 'batch': args.batch, 'seed': args.seed,
            'n_train_chips': len(tr), 'n_test_chips': len(te), 'test_sites': TEST_SITES,
            'mean': MEAN, 'std': STD, 'train_chips': trn, 'test_chips': ten}
    out.with_suffix('.json').write_text(json.dumps(meta, indent=1))
    print(f'saved {out}', flush=True)
    return 0


# ── export ──────────────────────────────────────────────────────────────

def export(args):
    net = SRNet(); net.load_state_dict(torch.load(args.ckpt, map_location='cpu', weights_only=True), strict=True)
    model = SRDeployable(net).eval()
    out = Path(args.out); out.parent.mkdir(parents=True, exist_ok=True)

    torch.manual_seed(0)
    x = torch.randn(1, 1, 128, 128) * 6.0 - 15.0
    x[0, :, :8, :8] = NODATA  # trace + verify the nodata path
    with torch.no_grad(): ref = model(x)

    torch.onnx.export(
        model, (x,), str(out), input_names=['db'], output_names=['power'],
        dynamic_axes={'db': {0: 'n', 2: 'h', 3: 'w'}, 'power': {0: 'n', 2: 'H', 3: 'W'}},
        opset_version=17, do_constant_folding=True,
        external_data=False,  # one href, one IndexedDB blob — no .onnx.data sidecar
    )

    import onnxruntime as ort
    sess = ort.InferenceSession(str(out), providers=['CPUExecutionProvider'])
    for xi, refi in ((x, ref), (None, None)):
        if xi is None:  # second size proves the dynamic axes
            xi = torch.randn(1, 1, 96, 160) * 6.0 - 15.0
            with torch.no_grad(): refi = model(xi)
        got = sess.run(['power'], {'db': xi.numpy()})[0]
        if got.shape != tuple(refi.shape) or got.shape[2] != xi.shape[2] * SCALE:
            print(f'FAIL: output shape {got.shape}', file=sys.stderr); return 1
        if not np.isfinite(got).all():
            print('FAIL: non-finite output', file=sys.stderr); return 1
        # compare in dB — power spans many decades
        a = 10 * np.log10(np.maximum(got, 1e-10)); r = 10 * np.log10(np.maximum(refi.numpy(), 1e-10))
        dev = float(np.abs(a - r).max())
        print(f'{tuple(xi.shape[2:])} -> {got.shape[2:]}  max |torch - ort| = {dev:.3e} dB')
        if dev > 1e-3:
            print('FAIL: torch and onnxruntime disagree', file=sys.stderr); return 1
    got = sess.run(['power'], {'db': x.numpy()})[0]
    if got[0, 0, :16, :16].any():
        print('FAIL: nodata block did not come back 0', file=sys.stderr); return 1

    import hashlib
    sha = hashlib.sha256(out.read_bytes()).hexdigest()
    print(f'OK  {out}  {out.stat().st_size/1e6:.2f} MB  sha256 {sha}')
    return 0


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest='cmd', required=True)
    t = sub.add_parser('train')
    t.add_argument('--chips', required=True); t.add_argument('--ckpt', required=True)
    t.add_argument('--n-train', type=int, default=500); t.add_argument('--n-test', type=int, default=80)
    t.add_argument('--steps', type=int, default=8000); t.add_argument('--batch', type=int, default=48)
    t.add_argument('--lr', type=float, default=5e-4); t.add_argument('--seed', type=int, default=1337)
    e = sub.add_parser('export')
    e.add_argument('--ckpt', required=True); e.add_argument('--out', required=True)
    args = ap.parse_args()
    return train(args) if args.cmd == 'train' else export(args)


if __name__ == '__main__':
    sys.exit(main())
