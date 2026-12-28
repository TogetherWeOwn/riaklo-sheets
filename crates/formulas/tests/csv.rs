use sheet_formulas::csv::{export, import, CsvError, MAX_BYTES, MAX_COLUMNS, MAX_ROWS};

#[test]
fn round_trips_utf8_quoting_empty_cells_and_grid_shape() {
    let source = "\u{feff}plain,\"Café, \"\"tea\"\"\",\r\n\
                  \"line one\r\nline two\",\"\u{feff}inside\",🫖\r\n,,\r\n";
    let rows = import(source.as_bytes()).unwrap();
    assert_eq!(
        rows,
        [
            ["plain", "Café, \"tea\"", ""],
            ["line one\r\nline two", "\u{feff}inside", "🫖"],
            ["", "", ""]
        ]
    );
    let csv = export(&rows).unwrap();
    assert_eq!(csv, source.strip_prefix('\u{feff}').unwrap());
    assert_eq!(import(csv.as_bytes()).unwrap(), rows);

    let in_cell_bom = vec![vec!["\u{feff}inside".to_owned()]];
    assert_eq!(
        import(export(&in_cell_bom).unwrap().as_bytes()).unwrap(),
        in_cell_bom
    );
}

#[test]
fn accepts_common_line_endings_and_pads_ragged_rows_on_export() {
    let rows = import(b"x,\n\ny\rz,").unwrap();
    assert_eq!(rows, [vec!["x", ""], vec![""], vec!["y"], vec!["z", ""]]);
    assert_eq!(export(&rows).unwrap(), "x,\r\n,\r\ny,\r\nz,\r\n");
    assert_eq!(export(&import(b"").unwrap()).unwrap(), "");
}

#[test]
fn guards_each_formula_prefix_before_quoting() {
    let rows = vec![[
        "=SUM(2,3)",
        "+1",
        "-2",
        "@example",
        " \u{feff}=B2",
        "＝B2",
        "\ttext",
        "\r\n@note",
        "'=A1",
        "safe",
    ]
    .map(str::to_owned)
    .to_vec()];
    let csv = export(&rows).unwrap();
    assert_eq!(
        csv,
        "\"'=SUM(2,3)\",'+1,'-2,'@example,' \u{feff}=B2,'＝B2,'\ttext,\"'\r\n@note\",'=A1,safe\r\n"
    );
    let guarded = import(csv.as_bytes()).unwrap();
    assert_eq!(
        guarded[0],
        [
            "'=SUM(2,3)",
            "'+1",
            "'-2",
            "'@example",
            "' \u{feff}=B2",
            "'＝B2",
            "'\ttext",
            "'\r\n@note",
            "'=A1",
            "safe"
        ]
    );
    assert_eq!(export(&guarded).unwrap(), csv);
}

#[test]
fn rejects_bad_encoding_and_reports_quoted_field_coordinates() {
    assert_eq!(import(b"\xff"), Err(CsvError::Utf8));
    for field in ["\"open", "\"closed\"tail", "un\"quoted"] {
        let input = format!("one,two\r\nthree,{field}");
        assert_eq!(import(input.as_bytes()), Err(CsvError::Quotes(2, 2)));
    }
}

#[test]
fn reports_each_limit_and_accepts_the_boundaries() {
    assert_eq!(import(&vec![b'a'; MAX_BYTES + 1]), Err(CsvError::Size));
    let full = "x\r\n".repeat(MAX_ROWS);
    let rows = import(full.as_bytes()).unwrap();
    assert_eq!(rows.len(), MAX_ROWS);
    assert_eq!(export(&rows).unwrap(), full);
    assert_eq!(import(format!("{full}x").as_bytes()), Err(CsvError::Rows));
    let columns = ",".repeat(MAX_COLUMNS - 1);
    assert_eq!(import(columns.as_bytes()).unwrap()[0].len(), MAX_COLUMNS);
    assert_eq!(
        import(format!("{columns},").as_bytes()),
        Err(CsvError::Columns)
    );
    let unicode = "🫖".repeat(2048);
    assert!(import(unicode.as_bytes()).is_ok());
    assert_eq!(
        import(format!("{unicode}x").as_bytes()),
        Err(CsvError::CellLength)
    );
    let large_grid = vec![vec!["x".repeat(4096); MAX_COLUMNS]; 10];
    assert_eq!(export(&large_grid), Err(CsvError::Size));
}

#[test]
fn round_trips_one_mib_and_rejects_one_extra_byte_on_export() {
    let source = format!("{}\r\n", "é".repeat(2047)).repeat(256);
    assert_eq!(source.len(), MAX_BYTES);

    let mut rows = import(source.as_bytes()).unwrap();
    let csv = export(&rows).unwrap();
    assert_eq!(csv, source);
    assert_eq!(import(csv.as_bytes()).unwrap(), rows);

    rows[0][0].push('x');
    assert_eq!(export(&rows), Err(CsvError::Size));
}

#[test]
fn reserves_space_for_the_guard_in_exported_cells() {
    let field = format!("@{}", "🫖".repeat(2047));
    let expected = vec![vec![format!("'{field}")]];
    let encoded = export(&[vec![field.clone()]]).unwrap();
    assert_eq!(import(encoded.as_bytes()).unwrap(), expected);
    assert_eq!(
        export(&[vec![format!("{field}x")]]),
        Err(CsvError::GuardedCellLength)
    );
}
