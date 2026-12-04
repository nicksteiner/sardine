#!/usr/bin/env python
"""Export Real-ESRGAN compact (realesr-general-x4v3) to ONNX for SARdine.

  curl -LO https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/realesr-general-x4v3.pth
  onnx-python -I tools/export_realesrgan_onnx.py \
      --ckpt realesr-general-x4v3.pth --out app/public/models/real-esrgan-x4.onnx

Weights: Xintao Wang et al., Real-ESRGAN (BSD-3-Clause), SRVGGNetCompact
64 feat x 32 conv, x4. Trained on OPTICAL photographs. On SAR it sharpens
and denoises convincingly and will also invent photo-like texture; the
output is a picture, not a measurement.

The graph treats its input as an IMAGE: one grey channel already scaled to
[0, 1] (the backend does the percentile stretch — manifest
`sardine:normalize` — and undoes it afterwards), copied to three channels,
run, averaged back to one, returned in [0, 1] at 4x. Nodata arrives as the
finite sentinel (manifest `sardine:nodata`), is masked with Greater +
multiply — no IsNaN/Where, which are wrong on ORT-web's WebGPU provider —
and comes back as -1.
"""
import argparse, hashlib, math, sys
from pathlib import Path

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F

SCALE = 4
NODATA = -9999.0
NODATA_BELOW = -1000.0


class SRVGGNetCompact(nn.Module):
    """Layer layout matches the released state_dict (body.0 … body.66)."""

    def __init__(s, feat=64, convs=32):
        super().__init__()
        body = [nn.Conv2d(3, feat, 3, 1, 1), nn.PReLU(feat)]
        for _ in range(convs):
            body += [nn.Conv2d(feat, feat, 3, 1, 1), nn.PReLU(feat)]
        body.append(nn.Conv2d(feat, 3 * SCALE * SCALE, 3, 1, 1))
        s.body = nn.ModuleList(body)

    def forward(s, x):
        out = x
        for layer in s.body: out = layer(out)
        out = F.pixel_shuffle(out, SCALE)
        # nearest x4 of the input without a Resize op
        base = F.pixel_shuffle(x.repeat_interleave(SCALE * SCALE, dim=1), SCALE)
        return out + base


class Deployable(nn.Module):
    def __init__(s, net):
        super().__init__()
        s.net = net

    def forward(s, img):
        valid = (img > NODATA_BELOW).to(img.dtype)
        # nodata -> mid-grey, so it does not ring into valid neighbours
        g = torch.clamp(img, 0.0, 1.0) * valid + 0.5 * (1.0 - valid)
        y = s.net(g.repeat(1, 3, 1, 1)).mean(dim=1, keepdim=True)
        y = torch.clamp(y, 0.0, 1.0)
        vup = F.pixel_shuffle(valid.repeat(1, SCALE * SCALE, 1, 1), SCALE)
        return y * vup - (1.0 - vup)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--ckpt', required=True); ap.add_argument('--out', required=True)
    args = ap.parse_args()

    net = SRVGGNetCompact()
    net.load_state_dict(torch.load(args.ckpt, map_location='cpu', weights_only=True)['params'], strict=True)
    model = Deployable(net).eval()
    out = Path(args.out); out.parent.mkdir(parents=True, exist_ok=True)

    torch.manual_seed(0)
    x = torch.rand(1, 1, 64, 64)
    x[0, :, :8, :8] = NODATA
    with torch.no_grad(): ref = model(x)
    torch.onnx.export(
        model, (x,), str(out), input_names=['image'], output_names=['enhanced'],
        dynamic_axes={'image': {0: 'n', 2: 'h', 3: 'w'}, 'enhanced': {0: 'n', 2: 'H', 3: 'W'}},
        opset_version=17, do_constant_folding=True, external_data=False,
    )

    import onnxruntime as ort
    sess = ort.InferenceSession(str(out), providers=['CPUExecutionProvider'])
    for xi, refi in ((x, ref), (None, None)):
        if xi is None:
            xi = torch.rand(1, 1, 48, 80)
            with torch.no_grad(): refi = model(xi)
        got = sess.run(['enhanced'], {'image': xi.numpy()})[0]
        if got.shape != tuple(refi.shape) or got.shape[3] != xi.shape[3] * SCALE:
            print(f'FAIL: output shape {got.shape}', file=sys.stderr); return 1
        dev = float(np.abs(got - refi.numpy()).max())
        print(f'{tuple(xi.shape[2:])} -> {got.shape[2:]}  max |torch - ort| = {dev:.3e}')
        if not np.isfinite(got).all() or dev > 1e-3:
            print('FAIL: torch and onnxruntime disagree', file=sys.stderr); return 1
    if (sess.run(['enhanced'], {'image': x.numpy()})[0][0, 0, :32, :32] != -1).any():
        print('FAIL: nodata block did not come back -1', file=sys.stderr); return 1

    sha = hashlib.sha256(out.read_bytes()).hexdigest()
    print(f'OK  {out}  {out.stat().st_size/1e6:.2f} MB  sha256 {sha}')
    return 0


if __name__ == '__main__':
    sys.exit(main())
