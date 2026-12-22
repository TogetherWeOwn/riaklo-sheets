//! Text crosses in one UTF-8 buffer. [text] makes room for the caller to write
//! an edit, and [calculate] and [calculate_export] leave the results there.

use std::cell::RefCell;
use std::collections::HashSet;
use std::ops::RangeInclusive;

use sheet_formulas::csv::MAX_EXPORT_JSON;
use sheet_formulas::{Sheet, Value};

struct Grid {
    sheet: Sheet,
    formulas: HashSet<String>,
    text: Vec<u8>,
}

impl Grid {
    fn new(rows: u32, columns: u32) -> Self {
        Self {
            sheet: Sheet::new(rows, columns),
            formulas: HashSet::new(),
            text: Vec::new(),
        }
    }

    /// Returns `None` once the quoted results are longer than `max_json`.
    fn write_results(&mut self, rows: RangeInclusive<u32>, max_json: usize) -> Option<usize> {
        let mut json = String::from("{\"results\":[");
        let mut json_left = max_json;
        let mut separator = "[";
        let mut has_errors = false;
        for address in &self.formulas {
            let Ok(value) = self.sheet.value(address) else {
                continue;
            };
            let error = matches!(value, Value::Error(_));
            has_errors |= error;
            let row = address.trim_start_matches(|c: char| c.is_ascii_alphabetic());
            if !matches!(row.parse(), Ok(row) if rows.contains(&row)) {
                continue;
            }
            json.push_str(separator);
            separator = ",[";
            push_quoted(&mut json, address);
            json.push_str(if error { ",{\"error\":" } else { "," });
            let start = json.len();
            push_quoted(&mut json, &value.to_string());
            json_left = json_left.checked_sub(json.len() - start)?;
            json.push_str(if error { "}]" } else { "]" });
        }
        json.push_str(&format!("],\"hasErrors\":{has_errors}}}"));
        self.text = json.into_bytes();
        Some(self.text.len())
    }
}

thread_local! {
    static GRID: RefCell<Grid> = RefCell::new(Grid::new(0, 0));
}

/// Replace the sheet with an empty one.
#[no_mangle]
pub extern "C" fn start(rows: u32, columns: u32) {
    GRID.set(Grid::new(rows, columns));
}

/// Resize the text to a number of bytes and return where it is.
#[no_mangle]
pub extern "C" fn text(length: usize) -> *mut u8 {
    GRID.with_borrow_mut(|grid| {
        grid.text.resize(length, 0);
        grid.text.as_mut_ptr()
    })
}

/// Edit a cell. The text starts with its address, a line break and its new
/// input, which end at `length`.
#[no_mangle]
pub extern "C" fn set(length: usize) {
    GRID.with_borrow_mut(|grid| {
        let edit = String::from_utf8_lossy(&grid.text[..length]);
        let Some((address, input)) = edit.split_once('\n') else {
            return;
        };
        let accepted = grid.sheet.set(address, input).is_ok();
        if accepted && input.starts_with('=') {
            grid.formulas.insert(address.to_owned());
        } else {
            grid.formulas.remove(address);
        }
    });
}

/// Calculate the edited cells and what depends on them. Leave
/// `{"results": [[address, result]], "hasErrors": boolean}` in the text and
/// return its length. A result is a string, or `{"error": string}`. `results`
/// has the formulas in a range of rows, and `hasErrors` covers every formula.
#[no_mangle]
pub extern "C" fn calculate(first_row: u32, last_row: u32) -> usize {
    GRID.with_borrow_mut(|grid| {
        grid.sheet.recalculate();
        grid.write_results(first_row..=last_row, usize::MAX)
            .expect("unlimited results")
    })
}

/// Calculate every row, as [calculate] does. Return 0 when the results alone
/// need more JSON than a CSV export accepts, and stop before holding more.
#[no_mangle]
pub extern "C" fn calculate_export() -> usize {
    GRID.with_borrow_mut(|grid| {
        grid.sheet.recalculate_within(MAX_EXPORT_JSON)?;
        grid.write_results(1..=u32::MAX, MAX_EXPORT_JSON)
    })
    .unwrap_or(0)
}

/// Append a JSON string, escaped as `JSON.stringify` does.
fn push_quoted(json: &mut String, text: &str) {
    json.push('"');
    for c in text.chars() {
        match c {
            '"' | '\\' => json.extend(['\\', c]),
            '\n' => json.push_str("\\n"),
            '\r' => json.push_str("\\r"),
            '\t' => json.push_str("\\t"),
            '\u{8}' => json.push_str("\\b"),
            '\u{c}' => json.push_str("\\f"),
            '\0'..='\x1f' => json.push_str(&format!("\\u{:04x}", u32::from(c))),
            _ => json.push(c),
        }
    }
    json.push('"');
}
