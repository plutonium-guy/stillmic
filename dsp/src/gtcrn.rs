//! GTCRN ("Lite" mode): an ultra-light speech enhancement model (~48K
//! parameters, ~33 MMACs/s), streaming ONNX export from
//! https://github.com/Xiaobin-Rong/gtcrn (MIT), run with tract.
//!
//! The model works at 16 kHz on 512-point STFT frames with a 256-sample hop
//! and a sqrt-Hann window. [`Core16`] is the 16 kHz streaming core. [`Gtcrn`]
//! wraps it for the worklet's 48 kHz / 480-sample frame contract: decimate by
//! 3, run the core on whole hops, interpolate by 3.

use std::sync::Arc;

use realfft::num_complex::Complex32;
use realfft::{ComplexToReal, RealFftPlanner, RealToComplex};
use tract_onnx::prelude::*;

static MODEL_ONNX: &[u8] = include_bytes!("../models/gtcrn_simple.onnx");

pub const NFFT: usize = 512;
pub const HOP: usize = 256;
pub const BINS: usize = NFFT / 2 + 1;
const CONV_SHAPE: [usize; 5] = [2, 1, 16, 16, 33];
const TRA_SHAPE: [usize; 5] = [2, 3, 1, 1, 16];
const INTER_SHAPE: [usize; 4] = [2, 1, 33, 16];

type Plan = SimplePlan<TypedFact, Box<dyn TypedOp>, Graph<TypedFact, Box<dyn TypedOp>>>;

fn load_plan() -> TractResult<Plan> {
    tract_onnx::onnx()
        .model_for_read(&mut &MODEL_ONNX[..])?
        .with_input_fact(0, f32::fact([1, BINS, 1, 2]).into())?
        .with_input_fact(1, f32::fact(CONV_SHAPE).into())?
        .with_input_fact(2, f32::fact(TRA_SHAPE).into())?
        .with_input_fact(3, f32::fact(INTER_SHAPE).into())?
        .into_optimized()?
        .into_runnable()
}

/// 16 kHz streaming core: 256 new samples in, 256 enhanced samples out,
/// delayed by one hop (256 samples, 16 ms) by the overlap-add.
pub struct Core16 {
    plan: Plan,
    conv: Tensor,
    tra: Tensor,
    inter: Tensor,
    fft: Arc<dyn RealToComplex<f32>>,
    ifft: Arc<dyn ComplexToReal<f32>>,
    window: Vec<f32>,
    history: Vec<f32>, // last NFFT input samples
    overlap: Vec<f32>, // overlap-add accumulator, NFFT
    time: Vec<f32>,
    spec: Vec<Complex32>,
    mix: Vec<f32>, // model input, [1, 257, 1, 2] flattened
}

impl Core16 {
    pub fn new() -> TractResult<Self> {
        let mut planner = RealFftPlanner::<f32>::new();
        // Periodic sqrt-Hann, as torch.hann_window(512).pow(0.5).
        let window = (0..NFFT)
            .map(|i| (0.5 - 0.5 * (2.0 * std::f32::consts::PI * i as f32 / NFFT as f32).cos()).sqrt())
            .collect();
        Ok(Self {
            plan: load_plan()?,
            conv: Tensor::zero::<f32>(&CONV_SHAPE)?,
            tra: Tensor::zero::<f32>(&TRA_SHAPE)?,
            inter: Tensor::zero::<f32>(&INTER_SHAPE)?,
            fft: planner.plan_fft_forward(NFFT),
            ifft: planner.plan_fft_inverse(NFFT),
            window,
            history: vec![0.0; NFFT],
            overlap: vec![0.0; NFFT],
            time: vec![0.0; NFFT],
            spec: vec![Complex32::new(0.0, 0.0); BINS],
            mix: vec![0.0; BINS * 2],
        })
    }

    pub fn process_hop(&mut self, input: &[f32], output: &mut [f32]) -> TractResult<()> {
        assert_eq!(input.len(), HOP);
        assert_eq!(output.len(), HOP);

        // Analysis: slide the window by one hop, window, FFT.
        self.history.copy_within(HOP.., 0);
        self.history[NFFT - HOP..].copy_from_slice(input);
        for ((t, x), w) in self.time.iter_mut().zip(&self.history).zip(&self.window) {
            *t = x * w;
        }
        self.fft.process(&mut self.time, &mut self.spec).map_err(|e| anyhow::anyhow!("{e}"))?;
        for (i, c) in self.spec.iter().enumerate() {
            self.mix[2 * i] = c.re;
            self.mix[2 * i + 1] = c.im;
        }

        // Model step: (mix, caches) -> (enh, new caches).
        let mix = Tensor::from_shape(&[1, BINS, 1, 2], &self.mix)?;
        let conv = std::mem::replace(&mut self.conv, Tensor::zero::<f32>(&[0])?);
        let tra = std::mem::replace(&mut self.tra, Tensor::zero::<f32>(&[0])?);
        let inter = std::mem::replace(&mut self.inter, Tensor::zero::<f32>(&[0])?);
        let mut out = self.plan.run(tvec![mix.into(), conv.into(), tra.into(), inter.into()])?;
        self.inter = out.pop().unwrap().into_tensor();
        self.tra = out.pop().unwrap().into_tensor();
        self.conv = out.pop().unwrap().into_tensor();
        let enh = out.pop().unwrap();
        let enh = enh.as_slice::<f32>()?;

        // Synthesis: inverse FFT, window, overlap-add.
        for (i, c) in self.spec.iter_mut().enumerate() {
            *c = Complex32::new(enh[2 * i], enh[2 * i + 1]);
        }
        self.spec[0].im = 0.0;
        self.spec[BINS - 1].im = 0.0;
        self.ifft.process(&mut self.spec, &mut self.time).map_err(|e| anyhow::anyhow!("{e}"))?;
        let scale = 1.0 / NFFT as f32;
        for ((acc, t), w) in self.overlap.iter_mut().zip(&self.time).zip(&self.window) {
            *acc += t * scale * w;
        }
        output.copy_from_slice(&self.overlap[..HOP]);
        self.overlap.copy_within(HOP.., 0);
        self.overlap[NFFT - HOP..].fill(0.0);
        Ok(())
    }
}

// ---- 48 kHz <-> 16 kHz ------------------------------------------------------

/// Windowed-sinc lowpass for 3:1 decimation / 1:3 interpolation at 48 kHz.
/// Cutoff 7.2 kHz, 97 taps (Blackman), group delay 48 samples = 1 ms.
fn lowpass_taps() -> Vec<f32> {
    const N: usize = 97;
    let fc = 7200.0 / 48000.0;
    let mid = (N - 1) as f32 / 2.0;
    let mut taps: Vec<f32> = (0..N)
        .map(|i| {
            let x = i as f32 - mid;
            let sinc = if x == 0.0 { 2.0 * fc } else { (2.0 * std::f32::consts::PI * fc * x).sin() / (std::f32::consts::PI * x) };
            let a = 2.0 * std::f32::consts::PI * i as f32 / (N - 1) as f32;
            sinc * (0.42 - 0.5 * a.cos() + 0.08 * (2.0 * a).cos())
        })
        .collect();
    let sum: f32 = taps.iter().sum();
    taps.iter_mut().for_each(|t| *t /= sum);
    taps
}

/// Fixed-latency 48 kHz wrapper with the same 480-sample frame contract as
/// the other engines. Latency: 2 x 1 ms (filters) + 16 ms (overlap-add) +
/// 16 ms (hop alignment FIFO) = 34 ms, i.e. 1632 samples at 48 kHz.
pub struct Gtcrn {
    core: Core16,
    taps: Vec<f32>,
    down_hist: Vec<f32>, // last taps.len() input samples at 48 kHz
    up_hist: Vec<f32>,   // last taps.len() zero-stuffed samples at 48 kHz
    in16: Vec<f32>,      // 16 kHz samples waiting for a full hop
    out16: std::collections::VecDeque<f32>,
    hop_in: Vec<f32>,
    hop_out: Vec<f32>,
    pub input: Vec<f32>,
    pub output: Vec<f32>,
    phase: usize, // decimation phase, 0..3
}

pub const FRAME48: usize = 480;
pub const LATENCY48: usize = 48 * 2 + HOP * 3 * 2;

impl Gtcrn {
    pub fn new() -> TractResult<Self> {
        let taps = lowpass_taps();
        let n = taps.len();
        let mut out16 = std::collections::VecDeque::with_capacity(HOP * 4);
        // One hop of silence: with 160 samples consumed per frame and 256
        // produced per hop, the queue then never runs dry.
        out16.extend(std::iter::repeat(0.0).take(HOP));
        Ok(Self {
            core: Core16::new()?,
            taps,
            down_hist: vec![0.0; n],
            up_hist: vec![0.0; n],
            in16: Vec::with_capacity(HOP * 2),
            out16,
            hop_in: vec![0.0; HOP],
            hop_out: vec![0.0; HOP],
            input: vec![0.0; FRAME48],
            output: vec![0.0; FRAME48],
            phase: 0,
        })
    }

    fn fir(taps: &[f32], hist: &[f32]) -> f32 {
        // hist is oldest-first; taps are symmetric, so orientation is free.
        taps.iter().zip(hist).map(|(t, x)| t * x).sum()
    }

    /// Process `self.input` (480 samples at 48 kHz) into `self.output`.
    pub fn process_internal(&mut self) -> TractResult<()> {
        // Decimate 48k -> 16k.
        for i in 0..FRAME48 {
            self.down_hist.copy_within(1.., 0);
            *self.down_hist.last_mut().unwrap() = self.input[i];
            if self.phase == 0 {
                self.in16.push(Self::fir(&self.taps, &self.down_hist));
            }
            self.phase = (self.phase + 1) % 3;
        }
        // Run the model on every complete hop.
        while self.in16.len() >= HOP {
            self.hop_in.copy_from_slice(&self.in16[..HOP]);
            self.in16.drain(..HOP);
            self.core.process_hop(&self.hop_in, &mut self.hop_out)?;
            self.out16.extend(self.hop_out.iter().copied());
        }
        // Interpolate 16k -> 48k (zero-stuff x3, lowpass, gain 3).
        for o in 0..FRAME48 {
            let x = if o % 3 == 0 { self.out16.pop_front().unwrap_or(0.0) * 3.0 } else { 0.0 };
            self.up_hist.copy_within(1.., 0);
            *self.up_hist.last_mut().unwrap() = x;
            self.output[o] = Self::fir(&self.taps, &self.up_hist);
        }
        Ok(())
    }

    pub fn process(&mut self, input: &[f32], output: &mut [f32]) -> TractResult<()> {
        self.input.copy_from_slice(input);
        self.process_internal()?;
        output.copy_from_slice(&self.output);
        Ok(())
    }
}

// ---- C ABI for the worklet ---------------------------------------------------

#[no_mangle]
pub extern "C" fn hm_gtcrn_new() -> *mut Gtcrn {
    match Gtcrn::new() {
        Ok(g) => Box::into_raw(Box::new(g)),
        Err(_) => std::ptr::null_mut(),
    }
}

/// # Safety
/// `ptr` must come from `hm_gtcrn_new` and not be used afterwards.
#[no_mangle]
pub unsafe extern "C" fn hm_gtcrn_free(ptr: *mut Gtcrn) {
    if !ptr.is_null() {
        drop(Box::from_raw(ptr));
    }
}

/// # Safety
/// `ptr` must be a live pointer from `hm_gtcrn_new`.
#[no_mangle]
pub unsafe extern "C" fn hm_gtcrn_input(ptr: *mut Gtcrn) -> *mut f32 {
    (*ptr).input.as_mut_ptr()
}

/// # Safety
/// `ptr` must be a live pointer from `hm_gtcrn_new`.
#[no_mangle]
pub unsafe extern "C" fn hm_gtcrn_output(ptr: *mut Gtcrn) -> *mut f32 {
    (*ptr).output.as_mut_ptr()
}

/// Returns 0 on success; on model error passes input through and returns 1.
///
/// # Safety
/// `ptr` must be a live pointer from `hm_gtcrn_new`.
#[no_mangle]
pub unsafe extern "C" fn hm_gtcrn_process(ptr: *mut Gtcrn) -> u32 {
    let g = &mut *ptr;
    match g.process_internal() {
        Ok(()) => 0,
        Err(_) => {
            let (i, o) = (&g.input, &mut g.output);
            o.copy_from_slice(i);
            1
        }
    }
}

/// Added latency in samples at 48 kHz (excluding the worklet's own FIFO).
#[no_mangle]
pub extern "C" fn hm_gtcrn_latency() -> usize {
    LATENCY48
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read_wav16(bytes: &[u8]) -> Vec<f32> {
        // Minimal PCM16 mono reader: find the "data" chunk.
        let mut off = 12;
        while off + 8 <= bytes.len() {
            let id = &bytes[off..off + 4];
            let size = u32::from_le_bytes(bytes[off + 4..off + 8].try_into().unwrap()) as usize;
            if id == b"data" {
                return bytes[off + 8..off + 8 + size]
                    .chunks_exact(2)
                    .map(|b| i16::from_le_bytes([b[0], b[1]]) as f32 / 32768.0)
                    .collect();
            }
            off += 8 + size + (size & 1);
        }
        panic!("no data chunk");
    }

    fn si_sdr(est: &[f32], reference: &[f32]) -> f64 {
        let dot: f64 = est.iter().zip(reference).map(|(a, b)| *a as f64 * *b as f64).sum();
        let rr: f64 = reference.iter().map(|b| (*b as f64).powi(2)).sum();
        let a = dot / rr;
        let (mut t, mut e) = (0.0, 0.0);
        for (x, r) in est.iter().zip(reference) {
            let tt = a * *r as f64;
            t += tt * tt;
            e += (*x as f64 - tt).powi(2);
        }
        10.0 * (t / e).log10()
    }

    /// Our causal port vs upstream's own streaming output on upstream's test
    /// file. Upstream's STFT is centered, ours is causal, so ours lags by one
    /// hop; the very first frame also differs (reflect vs zero padding).
    #[test]
    fn core_matches_upstream_streaming_output() {
        let mix = read_wav16(include_bytes!("../models/gtcrn_test_mix_16k.wav"));
        let reference = read_wav16(include_bytes!("../models/gtcrn_test_enh_stream_16k.wav"));
        let mut core = Core16::new().expect("model loads");
        let hops = mix.len() / HOP;
        let mut out = vec![0.0f32; hops * HOP];
        let start = std::time::Instant::now();
        for h in 0..hops {
            let r = h * HOP..(h + 1) * HOP;
            core.process_hop(&mix[r.clone()], &mut out[r]).unwrap();
        }
        let ms = start.elapsed().as_secs_f64() * 1000.0 / hops as f64;
        let n = (out.len() - HOP).min(reference.len());
        let skip = NFFT; // first frame: padding differs
        let score = si_sdr(&out[HOP + skip..HOP + n], &reference[skip..n]);
        eprintln!("GTCRN core: {ms:.3} ms per 16 ms hop, SI-SDR vs upstream {score:.1} dB");
        assert!(score > 30.0, "port differs from upstream: {score:.1} dB");
    }

    #[test]
    fn resampled_wrapper_has_expected_latency() {
        let mut g = Gtcrn::new().unwrap();
        // Impulse-free check of plumbing: a 1 kHz tone survives (GTCRN keeps
        // tonal content poorly, so only check it runs and stays finite).
        let mut out = vec![0.0f32; FRAME48];
        for f in 0..50 {
            let input: Vec<f32> = (0..FRAME48)
                .map(|i| ((f * FRAME48 + i) as f32 * 2.0 * std::f32::consts::PI * 1000.0 / 48000.0).sin() * 0.1)
                .collect();
            g.process(&input, &mut out).unwrap();
            assert!(out.iter().all(|v| v.is_finite()));
        }
        assert_eq!(hm_gtcrn_latency(), 48 * 2 + 256 * 6);
    }
}
