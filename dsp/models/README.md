# Third-party models

## gtcrn_simple.onnx
- Source: https://github.com/Xiaobin-Rong/gtcrn (`stream/onnx_models/gtcrn_simple.onnx`,
  commit 502ebfa), streaming GTCRN trained on DNS3.
- License: MIT, Copyright (c) 2024 Rong Xiaobin.
- Paper: "GTCRN: A Speech Enhancement Model Requiring Ultralow Computational
  Resources", ICASSP 2024.

`gtcrn_test_mix_16k.wav` / `gtcrn_test_enh_stream_16k.wav` are the upstream
streaming test input/output (same repo, `stream/test_wavs/`), used by the
unit test that checks our port against upstream.

## DeepFilterNet3
Not stored here: embedded by the `deep_filter` crate (libDF, MIT/Apache-2.0,
https://github.com/Rikorose/DeepFilterNet).
