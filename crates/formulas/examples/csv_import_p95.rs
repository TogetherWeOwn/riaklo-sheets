use sheet_formulas::csv;
use std::error::Error;
use std::fmt::Write;
use std::hint::black_box;
use std::time::{Duration, Instant};

fn main() -> Result<(), Box<dyn Error>> {
    const SAMPLES: usize = 100;
    const BUDGET: Duration = Duration::from_millis(100);
    let mut fixture = String::new();
    for row in 1..=csv::MAX_ROWS {
        write!(
            fixture,
            "{row},\"Café, \"\"tea\"\"\",\"east\r\nwest\",active\r\n"
        )?;
    }
    let import = || -> Result<Vec<Vec<String>>, csv::CsvError> {
        let rows = csv::import(black_box(fixture.as_bytes()))?;
        assert_eq!(black_box(&rows).len(), csv::MAX_ROWS);
        Ok(rows)
    };
    for _ in 0..10 {
        black_box(import()?);
    }
    let mut samples = [Duration::ZERO; SAMPLES];
    for sample in &mut samples {
        let started = Instant::now();
        let rows = import()?;
        *sample = started.elapsed();
        black_box(rows);
    }
    samples.sort_unstable();
    let p95 = samples[(SAMPLES * 95).div_ceil(100) - 1];
    println!(
        "{} rows × 4 columns, {} bytes, {SAMPLES} samples, p95 {:.2?}, budget {:.0?}",
        csv::MAX_ROWS,
        fixture.len(),
        p95,
        BUDGET
    );
    assert!(p95 <= BUDGET);
    Ok(())
}
