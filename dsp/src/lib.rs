//! StillMic DSP, compiled to `wasm32-unknown-unknown` and run inside the
//! AudioWorklet. Exposes a minimal C ABI so the worklet can drive it without
//! wasm-bindgen glue (the worklet scope has no `fetch`, `atob`, or modules
//! when loaded from a blob/data URL).
//!
//! Denoiser: RNNoise via the `nnnoiseless` crate. It processes fixed frames
//! of `FRAME_SIZE` (480) mono samples at 48 kHz, in i16 range.

use nnnoiseless::DenoiseState;

pub const FRAME_SIZE: usize = DenoiseState::FRAME_SIZE;

/// One denoiser instance plus its I/O buffers, so JS only needs one pointer.
pub struct Denoiser {
    state: Box<DenoiseState<'static>>,
    input: [f32; FRAME_SIZE],
    output: [f32; FRAME_SIZE],
}

impl Denoiser {
    pub fn new() -> Self {
        Self {
            state: DenoiseState::new(),
            input: [0.0; FRAME_SIZE],
            output: [0.0; FRAME_SIZE],
        }
    }

    /// Denoise `input` (Web Audio range, -1..1) into `output`.
    /// Returns RNNoise's voice-activity probability for the frame (0..1).
    pub fn process(&mut self, input: &[f32], output: &mut [f32]) -> f32 {
        for (dst, src) in self.input.iter_mut().zip(input) {
            *dst = src * 32768.0;
        }
        let vad = self.state.process_frame(&mut self.output, &self.input);
        for (dst, src) in output.iter_mut().zip(self.output.iter()) {
            *dst = src / 32768.0;
        }
        vad
    }
}

impl Default for Denoiser {
    fn default() -> Self {
        Self::new()
    }
}

// ---- C ABI for the worklet -------------------------------------------------

#[no_mangle]
pub extern "C" fn hm_frame_size() -> usize {
    FRAME_SIZE
}

#[no_mangle]
pub extern "C" fn hm_denoiser_new() -> *mut Denoiser {
    Box::into_raw(Box::new(Denoiser::new()))
}

/// # Safety
/// `ptr` must come from `hm_denoiser_new` and not be used afterwards.
#[no_mangle]
pub unsafe extern "C" fn hm_denoiser_free(ptr: *mut Denoiser) {
    if !ptr.is_null() {
        drop(Box::from_raw(ptr));
    }
}

/// Pointer to the denoiser's input frame (`FRAME_SIZE` f32). JS writes here.
///
/// # Safety
/// `ptr` must be a live pointer from `hm_denoiser_new`.
#[no_mangle]
pub unsafe extern "C" fn hm_denoiser_input(ptr: *mut Denoiser) -> *mut f32 {
    (*ptr).input.as_mut_ptr()
}

/// Pointer to the denoiser's output frame (`FRAME_SIZE` f32). JS reads here.
///
/// # Safety
/// `ptr` must be a live pointer from `hm_denoiser_new`.
#[no_mangle]
pub unsafe extern "C" fn hm_denoiser_output(ptr: *mut Denoiser) -> *mut f32 {
    (*ptr).output.as_mut_ptr()
}

/// Denoise the frame in the input buffer (Web Audio range) into the output
/// buffer, in place. Returns voice-activity probability.
///
/// # Safety
/// `ptr` must be a live pointer from `hm_denoiser_new`.
#[no_mangle]
pub unsafe extern "C" fn hm_denoiser_process(ptr: *mut Denoiser) -> f32 {
    let d = &mut *ptr;
    for s in d.input.iter_mut() {
        *s *= 32768.0;
    }
    let vad = d.state.process_frame(&mut d.output, &d.input);
    for s in d.output.iter_mut() {
        *s /= 32768.0;
    }
    vad
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Deterministic pink noise (Paul Kellet filter over an LCG).
    struct Pink {
        seed: u32,
        b: [f32; 7],
    }

    impl Pink {
        fn next(&mut self) -> f32 {
            self.seed = self.seed.wrapping_mul(1664525).wrapping_add(1013904223);
            let w = (self.seed >> 8) as f32 / (1u32 << 24) as f32 * 2.0 - 1.0;
            let b = &mut self.b;
            b[0] = 0.99886 * b[0] + w * 0.0555179;
            b[1] = 0.99332 * b[1] + w * 0.0750759;
            b[2] = 0.96900 * b[2] + w * 0.1538520;
            b[3] = 0.86650 * b[3] + w * 0.3104856;
            b[4] = 0.55000 * b[4] + w * 0.5329522;
            b[5] = -0.7616 * b[5] - w * 0.0168980;
            let p = b.iter().sum::<f32>() + w * 0.5362;
            b[6] = w * 0.115926;
            p * 0.011 // ~ -34 dBFS RMS
        }
    }

    // Note: RNNoise's reduction on synthetic stationary noise varies a lot
    // with level (measured 5..46 dB for pink, 1..22 dB for white). This is a
    // regression check at one fixed, deterministic level, not a quality bar.
    #[test]
    fn suppresses_pink_noise() {
        let mut d = Denoiser::new();
        let mut pink = Pink { seed: 1, b: [0.0; 7] };
        let mut out = [0.0f32; FRAME_SIZE];
        let (mut in_energy, mut out_energy) = (0.0f64, 0.0f64);
        for frame in 0..500 {
            let input: Vec<f32> = (0..FRAME_SIZE).map(|_| pink.next()).collect();
            d.process(&input, &mut out);
            if frame >= 200 {
                // let the model adapt first
                in_energy += input.iter().map(|v| (*v as f64).powi(2)).sum::<f64>();
                out_energy += out.iter().map(|v| (*v as f64).powi(2)).sum::<f64>();
            }
        }
        let reduction_db = 10.0 * (out_energy / in_energy).log10();
        assert!(reduction_db < -10.0, "only {reduction_db:.1} dB reduction");
    }

    #[test]
    fn c_abi_matches_safe_api() {
        let mut safe = Denoiser::new();
        let ptr = hm_denoiser_new();
        let input: Vec<f32> = (0..FRAME_SIZE).map(|i| (i as f32 * 0.05).sin() * 0.3).collect();
        let mut expected = [0.0f32; FRAME_SIZE];
        unsafe {
            for _ in 0..5 {
                safe.process(&input, &mut expected);
                std::slice::from_raw_parts_mut(hm_denoiser_input(ptr), FRAME_SIZE).copy_from_slice(&input);
                hm_denoiser_process(ptr);
            }
            let got = std::slice::from_raw_parts(hm_denoiser_output(ptr), FRAME_SIZE);
            assert_eq!(got, &expected[..]);
            hm_denoiser_free(ptr);
        }
    }
}

// ---- tract-based models -------------------------------------------------------

// Inference needs no randomness: tract only links `rand` for ONNX random ops
// our models do not contain. The worklet has no entropy source to import, so
// fail loudly instead of faking randomness.
#[cfg(all(feature = "tract", target_arch = "wasm32"))]
fn no_entropy(_: &mut [u8]) -> Result<(), getrandom::Error> {
    Err(getrandom::Error::UNSUPPORTED)
}
#[cfg(all(feature = "tract", target_arch = "wasm32"))]
getrandom::register_custom_getrandom!(no_entropy);

#[cfg(feature = "gtcrn")]
pub mod gtcrn;

// ---- DeepFilterNet3 ("HD" mode) ---------------------------------------------

#[cfg(feature = "dfn3")]
pub mod dfn3 {
    //! DeepFilterNet3 via libDF's tract (pure-Rust ONNX) runtime, default
    //! model embedded. Same frame (hop) size as RNNoise: 480 samples at 48 kHz,
    //! samples in Web Audio range (-1..1).

    use df::tract::{DfParams, DfTract, RuntimeParams};
    use ndarray::{ArrayView2, ArrayViewMut2};

    pub struct Dfn3 {
        model: DfTract,
        hop: usize,
        input: Vec<f32>,
        output: Vec<f32>,
    }

    impl Dfn3 {
        /// `atten_lim_db`: maximum noise attenuation in dB (100 = unlimited).
        /// Lower values keep some background, which can sound more natural.
        pub fn new(atten_lim_db: f32) -> Result<Self, String> {
            // Thresholds match upstream's `deep-filter` CLI (-15/35/35 dB). The
            // library defaults (-10/30/20) skip the DF stage on many speech
            // frames: SI-SDR 5.6 dB vs 20.3 dB on our speech+noise fixture.
            let rp = RuntimeParams::default_with_ch(1)
                .with_atten_lim(atten_lim_db)
                .with_thresholds(-15.0, 35.0, 35.0)
                .with_mask_reduce(df::tract::ReduceMask::MAX);
            let model = DfTract::new(DfParams::default(), &rp).map_err(|e| e.to_string())?;
            let hop = model.hop_size;
            Ok(Self { model, hop, input: vec![0.0; hop], output: vec![0.0; hop] })
        }

        pub fn hop_size(&self) -> usize {
            self.hop
        }

        pub fn set_atten_lim(&mut self, db: f32) {
            self.model.set_atten_lim(db);
        }

        /// Denoise the internal input frame into the internal output frame.
        /// Returns the model's local SNR estimate for the frame (dB).
        pub fn process_internal(&mut self) -> f32 {
            let noisy = ArrayView2::from_shape((1, self.hop), &self.input[..]).expect("shape");
            let enh = ArrayViewMut2::from_shape((1, self.hop), &mut self.output[..]).expect("shape");
            match self.model.process(noisy, enh) {
                Ok(lsnr) => lsnr,
                Err(_) => {
                    // Never emit garbage: pass input through on model error.
                    self.output.copy_from_slice(&self.input);
                    f32::NAN
                }
            }
        }

        pub fn process(&mut self, input: &[f32], output: &mut [f32]) -> f32 {
            self.input.copy_from_slice(input);
            let lsnr = self.process_internal();
            output.copy_from_slice(&self.output);
            lsnr
        }
    }

    // C ABI for the worklet.

    #[no_mangle]
    pub extern "C" fn hm_dfn3_new(atten_lim_db: f32) -> *mut Dfn3 {
        match Dfn3::new(atten_lim_db) {
            Ok(d) => Box::into_raw(Box::new(d)),
            Err(_) => std::ptr::null_mut(),
        }
    }

    /// # Safety
    /// `ptr` must come from `hm_dfn3_new` and not be used afterwards.
    #[no_mangle]
    pub unsafe extern "C" fn hm_dfn3_free(ptr: *mut Dfn3) {
        if !ptr.is_null() {
            drop(Box::from_raw(ptr));
        }
    }

    /// # Safety
    /// `ptr` must be a live pointer from `hm_dfn3_new`.
    #[no_mangle]
    pub unsafe extern "C" fn hm_dfn3_hop_size(ptr: *mut Dfn3) -> usize {
        (*ptr).hop
    }

    /// # Safety
    /// `ptr` must be a live pointer from `hm_dfn3_new`.
    #[no_mangle]
    pub unsafe extern "C" fn hm_dfn3_input(ptr: *mut Dfn3) -> *mut f32 {
        (*ptr).input.as_mut_ptr()
    }

    /// # Safety
    /// `ptr` must be a live pointer from `hm_dfn3_new`.
    #[no_mangle]
    pub unsafe extern "C" fn hm_dfn3_output(ptr: *mut Dfn3) -> *mut f32 {
        (*ptr).output.as_mut_ptr()
    }

    /// # Safety
    /// `ptr` must be a live pointer from `hm_dfn3_new`.
    #[no_mangle]
    pub unsafe extern "C" fn hm_dfn3_process(ptr: *mut Dfn3) -> f32 {
        (*ptr).process_internal()
    }

    /// # Safety
    /// `ptr` must be a live pointer from `hm_dfn3_new`.
    #[no_mangle]
    pub unsafe extern "C" fn hm_dfn3_set_atten_lim(ptr: *mut Dfn3, db: f32) {
        (*ptr).set_atten_lim(db)
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn hop_is_480_and_suppresses_noise() {
            let mut d = Dfn3::new(100.0).expect("model loads");
            assert_eq!(d.hop_size(), 480);
            let mut seed: u32 = 99;
            let mut out = vec![0.0f32; 480];
            let (mut ie, mut oe) = (0.0f64, 0.0f64);
            let start = std::time::Instant::now();
            for frame in 0..300 {
                let input: Vec<f32> = (0..480)
                    .map(|_| {
                        seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
                        ((seed >> 8) as f32 / (1u32 << 24) as f32 * 2.0 - 1.0) * 0.05
                    })
                    .collect();
                d.process(&input, &mut out);
                if frame >= 100 {
                    ie += input.iter().map(|v| (*v as f64).powi(2)).sum::<f64>();
                    oe += out.iter().map(|v| (*v as f64).powi(2)).sum::<f64>();
                }
            }
            let ms = start.elapsed().as_secs_f64() * 1000.0 / 300.0;
            let red = 10.0 * (oe / ie).log10();
            eprintln!("DFN3 native: {ms:.2} ms/frame, white noise -31 dBFS reduction {red:.1} dB");
            assert!(red < -15.0, "only {red:.1} dB reduction");
        }
    }
}
