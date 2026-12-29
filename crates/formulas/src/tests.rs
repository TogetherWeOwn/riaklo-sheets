use super::{FormulaError, Sheet, Value};

fn sheet(rows: u32, columns: u32, cells: &[(&str, &str)]) -> Sheet {
    let mut sheet = Sheet::new(rows, columns);
    for &(address, value) in cells {
        sheet.set(address, value).unwrap();
    }
    sheet.recalculate();
    sheet
}

fn assert_values(sheet: &Sheet, expected: &[(&str, Value)]) {
    for (address, value) in expected {
        assert_eq!(sheet.value(address).as_ref(), Ok(value), "cell {address}");
    }
}

#[test]
fn aggregates_rectangles_in_either_direction_and_mixed_arguments() {
    use Value::Number;

    let sheet = sheet(
        10,
        30,
        &[
            ("A1", "2"),
            ("A2", "4"),
            ("B2", "-6"),
            ("B9", "8"),
            ("A9", "text"),
            ("AA1", "12"),
            ("C1", "=SUM( b9 : a1 , 1, AA1)"),
            ("C2", "=AVERAGE(A1:B9)"),
            ("C3", "=min(A1:B9, 0)"),
            ("C4", "=MAX(A1:B9)"),
            ("C5", "=COUNT(A1:B9, 5)"),
            ("C6", "=A2"),
            ("C7", "=C1"),
            ("C8", "=SUM(A1,A1:A2,A2)"),
        ],
    );
    assert_values(
        &sheet,
        &[
            ("c1", Number(21.0)),
            ("C2", Number(2.0)),
            ("C3", Number(-6.0)),
            ("C4", Number(8.0)),
            ("C5", Number(5.0)),
            ("C6", Number(4.0)),
            ("C7", Number(21.0)),
            ("C8", Number(12.0)),
        ],
    );
}

#[test]
fn evaluates_nested_functions_and_spreadsheet_literals() {
    use Value::{Boolean, Number, Text};

    let sheet = sheet(
        13,
        4,
        &[
            ("A1", "-1.235"),
            ("A2", "Café"),
            (
                "B1",
                "=IF(AND(A1 < 0, OR(FALSE, 2)), ROUND(ABS(A1), 2), 1/0)",
            ),
            (
                "B2",
                "=IF(FALSE, 1/0, CONCAT(A2, \" says \"\"hi\"\" \", B1, TRUE))",
            ),
            ("B3", "=COUNTA(A1:A4, \"\", FALSE, ABS(-5))"),
            ("B4", "=CONCAT(A2:B1)"),
            ("B5", "=ROUND(-135, -1)"),
            ("B6", "=AND(TRUE, 0)"),
            ("B7", "=OR(FALSE, 0)"),
            ("B8", "=IF(5<>5, \"unused\")"),
            ("B9", "=1 - 2*3 + (8/4) + .5e+1"),
            ("B10", "=ROUND(1.005, 2)"),
            ("B11", "=ROUND(-1.005, 2)"),
            ("B12", "=ROUND(1e300, 30)"),
            ("B13", "=ROUND(-0.4, 0)"),
        ],
    );
    assert_values(
        &sheet,
        &[
            ("B1", Number(1.24)),
            ("B2", Text("Café says \"hi\" 1.24TRUE".into())),
            ("B3", Number(5.0)),
            ("B4", Text("-1.2351.24CaféCafé says \"hi\" 1.24TRUE".into())),
            ("B5", Number(-140.0)),
            ("B6", Boolean(false)),
            ("B7", Boolean(false)),
            ("B8", Boolean(false)),
            ("B9", Number(2.0)),
            ("B10", Number(1.01)),
            ("B11", Number(-1.01)),
            ("B12", Number(1e300)),
        ],
    );
    assert_eq!(sheet.value("B13").unwrap().to_string(), "0");
}

#[test]
fn never_shows_a_negative_zero() {
    let formulas = ["=-A2", "=A3*A1", "=A3/A1", "=MIN(A4)", "=CONCAT(-A3)"];
    let mut sheet = sheet(5, 2, &[("A1", "-5"), ("A3", "0"), ("A4", "-0")]);
    for (row, formula) in (1..).zip(formulas) {
        sheet.set(&format!("B{row}"), formula).unwrap();
    }
    sheet.recalculate();
    assert_eq!(sheet.value("A4").unwrap().to_string(), "0");
    for (row, formula) in (1..).zip(formulas) {
        let shown = sheet.value(&format!("B{row}")).unwrap().to_string();
        assert_eq!(shown, "0", "{formula}");
    }
}

#[test]
fn decimal_amounts_give_the_answers_of_decimal_arithmetic() {
    for (formula, expected) in [
        ("=SUM(492.53,713.58,-757.87)", "448.24"),
        ("=SUM(0.1,0.1,0.1,0.1,0.1,0.1,0.1,0.1,0.1,0.1)", "1"),
        ("=SUM(1e16,1,-1e16)", "1"),
        ("=AVERAGE(43,-446.34,-1414.06,1414.06)", "-100.835"),
        ("=ROUND(176.7*0.35,2)", "61.85"),
        ("=ROUND(-1.1*1.15,2)", "-1.27"),
        ("=ROUND(9007199254740991,0)", "9007199254740991"),
        ("=ROUND(1234567890123449,-2)", "1234567890123400"),
        ("=68.18+81.67=149.85", "TRUE"),
        ("=81.91+11.99<93.9", "FALSE"),
        ("=68.18+81.67-149.85", "0"),
        ("=-149.85+(68.18+81.67)", "0"),
        ("=SUM(68.18,81.67,-149.85)", "0"),
        ("=9007199254740991=9007199254740992", "FALSE"),
        ("=9007199254740992-9007199254740991", "1"),
        ("=1e-300=2e-300", "FALSE"),
        ("=ROUND(123456789012344.5,0)", "123456789012345"),
        ("=ROUND(1149457596488.355,2)", "1149457596488.36"),
        ("=ROUND(0.1234499999999996,4)", "0.1234"),
        ("=100000000000000+0.5-100000000000000", "0.5"),
        ("=SUM(100000000000000.25,-100000000000000,-0.25)", "0"),
        ("=1.1102230246251559=1.110223024625157", "FALSE"),
        ("=1.110223024625157=1.1102230246251559", "FALSE"),
        ("=1.1102230246251559<1.110223024625157", "TRUE"),
        ("=1.110223024625157>1.1102230246251559", "TRUE"),
        ("=9765625000000=9765624999999.99", "FALSE"),
        ("=9765624999999.99=9765625000000", "FALSE"),
        ("=10000000000000.01-10000000000000", "0.01"),
        ("=10000000000000-10000000000000.01", "-0.01"),
        ("=SUM(10000000000000.01,-10000000000000)", "0.01"),
        ("=AVERAGE(-10000000000000.01,10000000000000)", "-0.005"),
        ("=70000000000000.49=70000000000000.5", "FALSE"),
        ("=1000000000000000.25-1000000000000000", "0.25"),
        ("=SUM(0.01,0.03,0.03)", "0.07"),
        ("=ROUND(8105410.97*1.234567,2)", "10006672.9"),
        ("=ROUND(10000000000000.49,0)", "10000000000000"),
        ("=ROUND(-70000000000000.49,0)", "-70000000000000"),
        ("=ROUND(10000000000000.5,0)", "10000000000001"),
        ("=ROUND(0.49999999999999994,0)", "0"),
        ("=0.57/3=0.19", "TRUE"),
        ("=1/3*3", "1"),
        ("=1/3+1/3+1/3", "1"),
        ("=515.79/7*7", "515.79"),
        ("=1.1/3*3", "1.1"),
        ("=AVERAGE(909.2916213535203)", "909.2916213535203"),
        ("=1000000000000000/3*3", "1000000000000000"),
        ("=1-1/3=2/3", "TRUE"),
        ("=SUM(1/3,1/7,1/11,-1/7,-1/11,-1/3)", "0"),
        ("=SUM(0.03285714285714286,-0.23/7)=0", "FALSE"),
        ("=99999999999999.99/7*7=99999999999999.99", "TRUE"),
        ("=1/-3*-3", "1"),
        ("=ROUND(8746576452.32*1.047672,2)", "9163543244.95"),
        ("=9007199254740993+1/3e12", "9007199254740994"),
        ("=1e300/50=2e298", "TRUE"),
        ("=SUM(1e300,1,-1e300)", "1"),
        (
            "=-(-85070591730234615865843651857942052864/5)+1",
            "17014118346046924000000000000000000000",
        ),
        (
            "=ABS(-85070591730234615865843651857942052864/5)+1",
            "17014118346046924000000000000000000000",
        ),
        ("=1/(-85070591730234615865843651857942052864/5)<0", "TRUE"),
        (
            "=ROUND(12345678901.23/41098765432.17*45678901234.57/51234567890.13*67890123456.79/61098765432.11,2)",
            "0.3",
        ),
        (
            "=ROUND(-12345678901.23/41098765432.17*45678901234.57/51234567890.13*67890123456.79/61098765432.11,6)",
            "-0.297586",
        ),
    ] {
        let sheet = sheet(1, 1, &[("A1", formula)]);
        assert_eq!(
            sheet.value("A1").unwrap().to_string(),
            expected,
            "{formula}"
        );
    }
}

#[test]
fn equal_parts_in_separate_cells_add_back_to_the_amount() {
    for (amount, parts, half_in_cents) in [
        ("0.23", 7, "0.12"),
        ("-0.23", 7, "-0.12"),
        ("0.07", 3, "0.04"),
        ("8.05", 6, "4.03"),
        ("515.79", 11, "257.9"),
        ("1149457596488.35", 13, "574728798244.18"),
        ("9007199254740.93", 49, "4503599627370.47"),
        ("909.2916213535203", 7, "454.65"),
        ("0.2299999999999999", 7, "0.11"),
    ] {
        let mut sheet = Sheet::new(parts, 3);
        sheet.set("C1", amount).unwrap();
        for row in 1..=parts {
            let whole = if row % 2 == 0 { "C1" } else { amount };
            sheet
                .set(&format!("A{row}"), &format!("={whole}/{parts}"))
                .unwrap();
        }
        let sum = format!("SUM(A1:A{parts})");
        for (address, formula, expected) in [
            ("B1", format!("={sum}"), amount),
            ("B2", format!("={sum}=C1"), "TRUE"),
            ("B3", format!("=IF(B1={amount},\"paid\",\"short\")"), "paid"),
            ("B1", format!("=ROUND({sum}/2,2)"), half_in_cents),
            ("B2", format!("=A2*{parts}={amount}"), "TRUE"),
            ("B3", format!("=AVERAGE(A1:A{parts})=A1"), "TRUE"),
            ("B1", format!("=SUM(-{amount},A1:A{parts})"), "0"),
            ("B2", format!("=SUM(A2:A{parts})+A1-{amount}"), "0"),
        ] {
            sheet.set(address, &formula).unwrap();
            sheet.recalculate();
            let shown = sheet.value(address).unwrap().to_string();
            assert_eq!(
                shown, expected,
                "{formula}, A1:A{parts} is {amount}/{parts}"
            );
        }
    }
}

#[test]
fn a_negative_number_divided_until_its_digits_run_out_negates_to_a_positive_one() {
    let mut sheet = sheet(128, 2, &[("A1", "-1"), ("B1", "=-A128")]);
    for row in 2..=128 {
        sheet
            .set(&format!("A{row}"), &format!("=A{}/5", row - 1))
            .unwrap();
    }
    sheet.set("B2", "=IF(B1+1e-127>0,1,0)").unwrap();
    sheet.recalculate();
    assert_values(&sheet, &[("B2", Value::Number(1.0))]);
}

#[test]
fn counta_counts_formula_cells_with_blank_results() {
    let mut sheet = sheet(4, 3, &[("B1", "=A1"), ("C1", "=COUNTA(B1:B2,B1,A1)")]);
    assert_values(&sheet, &[("B1", Value::Blank), ("C1", Value::Number(2.0))]);

    sheet.set("B1", "").unwrap();
    assert_eq!(sheet.recalculate(), 2);
    assert_values(&sheet, &[("B1", Value::Blank), ("C1", Value::Number(0.0))]);
}

#[test]
fn reports_and_propagates_typed_errors() {
    use FormulaError::{Cycle, DivZero, Name, Ref, Value as BadValue};
    use Value::{Error, Number};

    let mut sheet = sheet(
        8,
        4,
        &[
            ("A1", "=AVERAGE(D1:D4)"),
            ("A2", "=1 / -0"),
            ("A3", "=SUM(D1:E1)"),
            ("A4", "=MISSING(1)"),
            ("A5", "=ABS(\"no\")"),
            ("A6", "=A0"),
            ("A7", "=SUM(1e309)"),
            ("A8", "=A8"),
            ("B1", "=SUM(A1)"),
            ("B2", "=AND(FALSE, A3)"),
            ("B3", "=ROUND(1, 0.5)"),
            ("B4", "=ABS(1, 2)"),
            ("B5", "=SUM(1,)"),
            ("B6", "=D1:D3"),
            ("B7", "=IF(FALSE, E1, 7)"),
            ("B8", "=COUNTA(A1:A8)"),
            ("C1", "=IF(TRUE, 7, MISSING(1))"),
            ("C2", "=SUM(1e308, 1e308)"),
            ("C3", "=IF(TRUE, 7, 1e)"),
        ],
    );
    assert_values(
        &sheet,
        &[
            ("A1", Error(DivZero)),
            ("A2", Error(DivZero)),
            ("A3", Error(Ref)),
            ("A4", Error(Name)),
            ("A5", Error(BadValue)),
            ("A6", Error(Ref)),
            ("A7", Error(BadValue)),
            ("A8", Error(Cycle)),
            ("B1", Error(DivZero)),
            ("B2", Error(Ref)),
            ("B3", Error(BadValue)),
            ("B4", Error(BadValue)),
            ("B5", Error(BadValue)),
            ("B6", Error(BadValue)),
            ("B7", Number(7.0)),
            ("B8", Number(8.0)),
            ("C1", Number(7.0)),
            ("C2", Error(BadValue)),
            ("C3", Error(BadValue)),
        ],
    );
    assert_eq!(sheet.value("A01"), Err(Ref));
    assert_eq!(sheet.set("E1", "=1"), Err(Ref));
    assert_eq!(sheet.recalculate(), 0);
    for (error, display) in [
        (DivZero, "#DIV/0!"),
        (Ref, "#REF!"),
        (BadValue, "#VALUE!"),
        (Name, "#NAME?"),
        (Cycle, "#CYCLE!"),
    ] {
        assert_eq!(Error(error).to_string(), display);
    }
}

#[test]
fn recalculates_only_edited_cells_and_their_dependents() {
    use Value::{Blank, Number};

    let mut sheet = sheet(
        4,
        4,
        &[
            ("A1", "1"),
            ("B1", "=SUM(A1:A3,A1)"),
            ("C1", "=SUM(B1)"),
            ("D1", "=COUNT(A4)"),
        ],
    );
    assert_eq!(sheet.recalculate(), 0);

    // Inserting previously blank range members invalidates their readers.
    sheet.set("A2", "5").unwrap();
    sheet.set("A3", "2").unwrap();
    assert_values(&sheet, &[("A2", Blank), ("C1", Number(2.0))]);
    assert_eq!(sheet.recalculate(), 4);
    assert_values(&sheet, &[("B1", Number(9.0)), ("C1", Number(9.0))]);

    // Replacing a formula removes its previous reverse dependencies.
    sheet.set("B1", "=D1").unwrap();
    assert_eq!(sheet.recalculate(), 2);
    sheet.set("A2", "").unwrap();
    assert_eq!(sheet.recalculate(), 1);
    assert_values(&sheet, &[("A2", Blank), ("C1", Number(0.0))]);

    sheet.set("A4", "1").unwrap();
    assert_eq!(sheet.recalculate(), 4);
    assert_values(&sheet, &[("C1", Number(1.0))]);

    sheet.set("B1", "").unwrap();
    assert_eq!(sheet.recalculate(), 2);
    sheet.set("A4", "").unwrap();
    assert_eq!(sheet.recalculate(), 2);
    assert_values(&sheet, &[("B1", Blank), ("C1", Number(0.0))]);
}

#[test]
fn detects_cycle_members_through_ranges_and_recovers_after_an_edit() {
    use Value::{Error, Number};

    let mut sheet = sheet(
        4,
        6,
        &[
            ("A1", "1"),
            ("B1", "=SUM(A1:A2)"),
            ("C1", "=B1"),
            ("D1", "=IF(A1=1, 7, B1)"),
            ("E1", "=D1"),
            ("F1", "=SUM(F1:F2)"),
        ],
    );
    sheet.set("A2", "=B1").unwrap();
    assert_eq!(sheet.recalculate(), 5);
    assert_values(
        &sheet,
        &[
            ("A2", Error(FormulaError::Cycle)),
            ("B1", Error(FormulaError::Cycle)),
            ("C1", Error(FormulaError::Cycle)),
            ("D1", Number(7.0)),
            ("E1", Number(7.0)),
            ("F1", Error(FormulaError::Cycle)),
        ],
    );
    sheet.set("A1", "2").unwrap();
    assert_eq!(sheet.recalculate(), 6);
    assert_values(&sheet, &[("E1", Error(FormulaError::Cycle))]);
    sheet.set("A2", "3").unwrap();
    assert_eq!(sheet.recalculate(), 5);
    assert_values(
        &sheet,
        &[
            ("C1", Number(5.0)),
            ("D1", Number(5.0)),
            ("E1", Number(5.0)),
            ("F1", Error(FormulaError::Cycle)),
        ],
    );
}

#[test]
fn bounds_formula_expansion_and_concatenation() {
    let mut sheet = sheet(
        10_001,
        3,
        &[("B1", "=SUM(A1:A10000)"), ("B2", "=SUM(A1:A10001)")],
    );
    let nested = format!("={}1{}", "(".repeat(1_000), ")".repeat(1_000));
    sheet.set("B3", &nested).unwrap();
    sheet.set("A1", &"é".repeat(4096)).unwrap();
    sheet.set("C1", "=CONCAT(A1,A1)").unwrap();
    sheet.set("C2", "=CONCAT(C1,C1)").unwrap();
    sheet.set("C3", "=SUM(A1:A10000, A1)").unwrap();
    sheet.recalculate();
    let error = Value::Error(FormulaError::Value);
    assert_values(
        &sheet,
        &[
            ("B1", Value::Number(0.0)),
            ("B2", error.clone()),
            ("B3", error.clone()),
            ("C1", Value::Text("é".repeat(8192).into())),
            ("C2", error.clone()),
            ("C3", error),
        ],
    );
}

#[test]
fn long_text_is_whole_wherever_a_formula_reads_it() {
    use Value::{Boolean, Number, Text};

    let mut sheet = sheet(
        9,
        2,
        &[
            ("A1", "Café"),
            ("A3", "7"),
            ("B1", "=CONCAT(A1:A9, \"-\", A3)"),
            ("B2", "=B1"),
            ("B3", "=B2"),
            ("B4", "=CONCAT(IF(B1=B3, B3, 0), B1:B2, A2)"),
            ("B5", "=B4=CONCAT(B1, B2, B3)"),
            ("B6", "=B1<B4"),
            ("B7", "=COUNTA(B1:B4)"),
        ],
    );
    for middle in ["", "z", &"é".repeat(600), &"y".repeat(4000), ""] {
        sheet.set("A2", middle).unwrap();
        sheet.recalculate();
        let joined = format!("Café{middle}7-7");
        assert_values(
            &sheet,
            &[
                ("B1", Text(joined.as_str().into())),
                ("B3", Text(joined.as_str().into())),
                ("B4", Text((joined.repeat(3) + middle).into())),
                ("B5", Boolean(middle.is_empty())),
                ("B6", Boolean(true)),
                ("B7", Number(4.0)),
            ],
        );
    }
}

#[test]
fn a_long_range_joins_its_cells_in_row_order() {
    let mut sheet = sheet(
        300,
        4,
        &[
            ("B3", "b"),
            ("A64", "=C1"),
            ("C64", "d"),
            ("A64", "c"),
            ("C130", "g"),
            ("A130", "=B3=B3"),
            ("B130", "=CONCAT(C1)"),
            ("C1", "a"),
            ("A300", "7"),
            ("D1", "=CONCAT(C300:A1)"),
        ],
    );
    assert_values(&sheet, &[("D1", Value::Text("abcdTRUEag7".into()))]);
    for (address, input, joined) in [
        ("C1", "", "bcdTRUEg7"),
        ("C64", "=C1", "bcTRUEg7"),
        ("C64", "=B3", "bcbTRUEg7"),
    ] {
        sheet.set(address, input).unwrap();
        sheet.recalculate();
        assert_values(&sheet, &[("D1", Value::Text(joined.into()))]);
    }
    sheet.set("C130", "=1/0").unwrap();
    sheet.recalculate();
    assert_values(&sheet, &[("D1", Value::Error(FormulaError::DivZero))]);
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn compares_long_text_again_without_joining_it_again() {
    use std::time::{Duration, Instant};
    use Value::Boolean;

    const BUDGET: Duration = Duration::from_secs(2);

    let start = Instant::now();
    let long = "x".repeat(1100);
    let mut sheet = sheet(10_000, 6, &[("A1", &long), ("A9000", "y")]);
    for (column, start) in [("B", "D1"), ("C", "D2")] {
        let mut above = start.to_owned();
        for row in 1..=14 {
            let cell = format!("{column}{row}");
            let formula = format!("=CONCAT({above},A1:A9999)");
            sheet.set(&cell, &formula).unwrap();
            above = cell;
        }
    }
    for row in 1..=250 {
        sheet.set(&format!("E{row}"), "=B14=C14").unwrap();
        sheet.set(&format!("F{row}"), "=B14<C14").unwrap();
    }
    for first in ["", "z", ""] {
        sheet.set("D2", first).unwrap();
        sheet.recalculate();
        let same = first.is_empty();
        assert_values(&sheet, &[("E250", Boolean(same)), ("F250", Boolean(!same))]);
    }
    let elapsed = start.elapsed();
    println!("1,500 comparisons of 15 KB texts took {elapsed:.2?}");
    assert!(elapsed <= BUDGET, "took {elapsed:.2?}, budget {BUDGET:.2?}");
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn recalculates_10_000_cells_within_p95_budget() {
    use std::time::{Duration, Instant};

    const CELLS: u32 = 10_000;
    const WARMUPS: u32 = 3;
    const SAMPLES: usize = 40;
    const BUDGET: Duration = Duration::from_millis(100);

    let mut sheet = Sheet::new(CELLS, 1);
    sheet.set("A1", "0").unwrap();
    for row in 2..=CELLS {
        sheet
            .set(&format!("A{row}"), &format!("=SUM(A{},1)", row - 1))
            .unwrap();
    }
    assert_eq!(sheet.recalculate(), CELLS as usize);

    let mut samples = Vec::with_capacity(SAMPLES);
    for sample in 1..=WARMUPS + SAMPLES as u32 {
        sheet.set("A1", &sample.to_string()).unwrap();
        let start = Instant::now();
        let recalculated = sheet.recalculate();
        let elapsed = start.elapsed();
        assert_eq!(recalculated, CELLS as usize);
        assert_values(
            &sheet,
            &[("A10000", Value::Number(f64::from(sample + CELLS - 1)))],
        );
        if sample > WARMUPS {
            samples.push(elapsed);
        }
    }

    samples.sort_unstable();
    let p95 = samples[(SAMPLES * 95).div_ceil(100) - 1];
    let report = format!(
        "10,000-cell recalculation p95 {:.2} ms across {SAMPLES} samples (budget {} ms)",
        p95.as_secs_f64() * 1_000.0,
        BUDGET.as_millis()
    );
    println!("{report}");
    assert!(p95 <= BUDGET, "{report}");
}
