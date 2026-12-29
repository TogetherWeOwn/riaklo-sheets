//! Text crosses in one UTF-8 buffer. [text] makes room for the caller to write
//! an edit or an address, and [value] leaves the result of a cell there.

use std::cell::RefCell;

use sheet_formulas::csv::MAX_EXPORT_JSON;
use sheet_formulas::{Sheet, Value};

struct Grid {
    sheet: Sheet,
    text: Vec<u8>,
}

thread_local! {
    static GRID: RefCell<Grid> = RefCell::new(Grid { sheet: Sheet::new(0, 0), text: Vec::new() });
}

/// Replace the sheet with an empty one.
#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn start(rows: u32, columns: u32) {
    GRID.with_borrow_mut(|grid| grid.sheet = Sheet::new(rows, columns));
}

/// Resize the text to a number of bytes and return where it is.
#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn text(length: usize) -> *mut u8 {
    GRID.with_borrow_mut(|grid| {
        grid.text.resize(length, 0);
        grid.text.as_mut_ptr()
    })
}

/// Edit a cell. The text starts with its address, a line break and its new
/// input, which end at `length`.
#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn set(length: usize) {
    GRID.with_borrow_mut(|grid| {
        let edit = String::from_utf8_lossy(&grid.text[..length]);
        if let Some((address, input)) = edit.split_once('\n') {
            // The caller only edits cells that its sheet has.
            let _ = grid.sheet.set(address, input);
        }
    });
}

/// Calculate the edited cells and what depends on them. Return whether any
/// formula in the sheet has an error.
#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn calculate() -> bool {
    GRID.with_borrow_mut(|grid| {
        grid.sheet.recalculate();
        grid.sheet.has_errors()
    })
}

/// Replace the text, an address that ends at `length`, with what the cell
/// shows. Return its length, or minus its length when it is an error.
#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn value(length: usize) -> isize {
    GRID.with_borrow_mut(|grid| {
        let address = String::from_utf8_lossy(&grid.text[..length]);
        let value = grid.sheet.value(&address).unwrap_or(Value::Blank);
        grid.text = value.to_string().into_bytes();
        let shown = grid.text.len() as isize;
        if matches!(value, Value::Error(_)) {
            -shown
        } else {
            shown
        }
    })
}

/// The most JSON that the API accepts for the rows of a CSV export.
#[allow(unsafe_code)]
#[no_mangle]
pub extern "C" fn max_export_json() -> usize {
    MAX_EXPORT_JSON
}
