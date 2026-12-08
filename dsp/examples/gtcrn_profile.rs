//! Where does tract spend time on GTCRN? Usage: cargo run --release --features gtcrn --example gtcrn_profile
use std::collections::HashMap;
use std::time::Instant;
use tract_onnx::prelude::*;

fn main() -> TractResult<()> {
    let bytes = include_bytes!("../models/gtcrn_simple.onnx");
    let model = tract_onnx::onnx()
        .model_for_read(&mut &bytes[..])?
        .with_input_fact(0, f32::fact([1, 257, 1, 2]).into())?
        .with_input_fact(1, f32::fact([2, 1, 16, 16, 33]).into())?
        .with_input_fact(2, f32::fact([2, 3, 1, 1, 16]).into())?
        .with_input_fact(3, f32::fact([2, 1, 33, 16]).into())?
        .into_optimized()?;
    println!("optimized nodes: {}", model.nodes().len());
    let mut ops: HashMap<String, usize> = HashMap::new();
    for n in model.nodes() {
        *ops.entry(n.op().name().to_string()).or_default() += 1;
    }
    let mut v: Vec<_> = ops.into_iter().collect();
    v.sort_by(|a, b| b.1.cmp(&a.1));
    println!("{:?}", &v[..v.len().min(15)]);

    let plan = SimplePlan::new(model)?;
    let mut state = SimpleState::new(&plan)?;
    let inputs = || -> TractResult<TVec<TValue>> {
        Ok(tvec![
            Tensor::zero::<f32>(&[1, 257, 1, 2])?.into(),
            Tensor::zero::<f32>(&[2, 1, 16, 16, 33])?.into(),
            Tensor::zero::<f32>(&[2, 3, 1, 1, 16])?.into(),
            Tensor::zero::<f32>(&[2, 1, 33, 16])?.into(),
        ])
    };
    for _ in 0..20 { state.run(inputs()?)?; }
    let mut per_op: HashMap<String, f64> = HashMap::new();
    let runs = 100;
    let t = Instant::now();
    for _ in 0..runs {
        let mut last = Instant::now();
        state.run_plan_with_eval(inputs()?, |session, op_state, node, input| {
            let r = tract_core::plan::eval(session, op_state, node, input);
            let now = Instant::now();
            *per_op.entry(node.op().name().to_string()).or_default() += (now - last).as_secs_f64() * 1000.0;
            last = now;
            r
        })?;
    }
    println!("total {:.3} ms/run", t.elapsed().as_secs_f64() * 1000.0 / runs as f64);
    let mut v: Vec<_> = per_op.into_iter().collect();
    v.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap());
    for (op, ms) in v.iter().take(10) {
        println!("  {op:30} {:.3} ms/run", ms / runs as f64);
    }
    Ok(())
}
