//! Bench/quality probe: denoise raw f32 mono 48 kHz files with both models.
//! Usage: cargo run --release --features dfn3 --example bench -- noisy.f32 clean.f32
use hushmic_dsp::{dfn3::Dfn3, Denoiser, FRAME_SIZE};
use std::time::Instant;

fn read_f32(path: &str) -> Vec<f32> {
    std::fs::read(path).unwrap().chunks_exact(4).map(|b| f32::from_le_bytes(b.try_into().unwrap())).collect()
}

/// Mean energy (dB) of `x` over samples where the clean reference is silent / loud.
fn report(name: &str, x: &[f32], clean: &[f32], delay: usize, ms: f64) {
    let (mut noise_e, mut noise_n) = (0.0f64, 0usize);
    let (mut yc, mut cc) = (0.0f64, 0.0f64);
    for i in delay..x.len() {
        let c = clean[i - delay] as f64;
        let y = x[i] as f64;
        if c.abs() < 1e-6 { noise_e += y * y; noise_n += 1; }
        yc += y * c;
        cc += c * c;
    }
    // SI-SDR over the whole signal: target = alpha * clean, error = rest.
    let alpha = yc / cc;
    let (mut t_e, mut e_e) = (0.0f64, 0.0f64);
    for i in delay..x.len() {
        let t = alpha * clean[i - delay] as f64;
        t_e += t * t;
        e_e += (x[i] as f64 - t).powi(2);
    }
    println!(
        "{name:8} {ms:6.3} ms/frame | noise-only level {:7.1} dB | SI-SDR {:5.1} dB | gain {:+.1} dB",
        10.0 * (noise_e / noise_n as f64).log10(),
        10.0 * (t_e / e_e).log10(),
        20.0 * alpha.log10()
    );
}

fn best_delay(x: &[f32], clean: &[f32]) -> usize {
    (0..4000).step_by(10).max_by(|&a, &b| {
        let corr = |d: usize| (d..x.len()).map(|i| (x[i] * clean[i - d]) as f64).sum::<f64>();
        corr(a).partial_cmp(&corr(b)).unwrap()
    }).unwrap()
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let noisy = read_f32(&args[1]);
    let clean = read_f32(&args[2]);
    let frames = noisy.len() / FRAME_SIZE;
    let n = frames * FRAME_SIZE;
    report("input", &noisy[..n], &clean, 0, 0.0);

    let mut rn = Denoiser::new();
    let mut out = vec![0.0f32; n];
    let t = Instant::now();
    for f in 0..frames {
        let r = f * FRAME_SIZE..(f + 1) * FRAME_SIZE;
        rn.process(&noisy[r.clone()], &mut out[r]);
    }
    let ms = t.elapsed().as_secs_f64() * 1000.0 / frames as f64;
    let d = best_delay(&out, &clean);
    report("rnnoise", &out, &clean, d, ms);
    println!("         delay {d} samples ({:.1} ms)", d as f64 / 48.0);

    let mut df = Dfn3::new(100.0).unwrap();
    let t = Instant::now();
    for f in 0..frames {
        let r = f * FRAME_SIZE..(f + 1) * FRAME_SIZE;
        df.process(&noisy[r.clone()], &mut out[r]);
    }
    let ms = t.elapsed().as_secs_f64() * 1000.0 / frames as f64;
    let d = best_delay(&out, &clean);
    report("dfn3", &out, &clean, d, ms);
    println!("         delay {d} samples ({:.1} ms)", d as f64 / 48.0);
}
