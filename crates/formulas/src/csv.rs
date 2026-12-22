//! Bounded UTF-8 CSV conversion for sheet grids.
use std::fmt;

pub const MAX_BYTES: usize = 1024 * 1024;
pub const MAX_ROWS: usize = 10_000;
pub const MAX_COLUMNS: usize = 26;
/// The most JSON that an export accepts for its rows. JSON can escape a byte
/// as six bytes. Allow room for the array delimiters and empty fields of a
/// full grid.
pub const MAX_EXPORT_JSON: usize = 6 * MAX_BYTES + 4 * MAX_ROWS * MAX_COLUMNS;
const MAX_CELL_LENGTH: usize = 4096;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum CsvError {
    Size,
    Rows,
    Columns,
    CellLength,
    GuardedCellLength,
    Utf8,
    Quotes(usize, usize),
}

impl fmt::Display for CsvError {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Size => out.write_str("CSV files can be up to 1 MiB."),
            Self::Rows => out.write_str("CSV files can contain up to 10,000 rows."),
            Self::Columns => out.write_str("CSV files can contain up to 26 columns."),
            Self::CellLength => {
                out.write_str("CSV cells can contain up to 4,096 UTF-16 code units.")
            }
            Self::GuardedCellLength => out.write_str(
                "Shorten cells that start like formulas to 4,095 UTF-16 code units before exporting.",
            ),
            Self::Utf8 => out.write_str("Choose a CSV file encoded as UTF-8."),
            Self::Quotes(row, column) => {
                write!(out, "Fix the CSV quotation at row {row}, column {column}.")
            }
        }
    }
}

impl std::error::Error for CsvError {}

#[derive(Clone, Copy, PartialEq)]
enum Field {
    Start,
    Unquoted,
    Quoted,
    Closed,
}

fn cell_fits(field: &str, limit: usize) -> bool {
    field.len() <= limit || field.encode_utf16().count() <= limit
}

/// Read RFC 4180 fields and CRLF records, also accepting LF and CR records.
/// The first record is data, and an initial UTF-8 BOM is ignored.
pub fn import(bytes: &[u8]) -> Result<Vec<Vec<String>>, CsvError> {
    if bytes.len() > MAX_BYTES {
        return Err(CsvError::Size);
    }
    let text = std::str::from_utf8(bytes).map_err(|_| CsvError::Utf8)?;
    let mut chars = text
        .strip_prefix('\u{feff}')
        .unwrap_or(text)
        .chars()
        .peekable();
    let mut rows = Vec::new();
    let mut row = Vec::new();

    while chars.peek().is_some() {
        if rows.len() == MAX_ROWS {
            return Err(CsvError::Rows);
        }
        if row.len() == MAX_COLUMNS {
            return Err(CsvError::Columns);
        }
        let mut field = String::new();
        let mut state = Field::Start;
        let mut next_field = false;
        while let Some(c) = chars.next() {
            match (state, c) {
                (Field::Start, '"') => state = Field::Quoted,
                (Field::Quoted, '"') if chars.next_if_eq(&'"').is_some() => field.push('"'),
                (Field::Quoted, '"') => state = Field::Closed,
                (Field::Quoted, _) => field.push(c),
                (_, ',') => {
                    next_field = true;
                    break;
                }
                (_, '\r' | '\n') => {
                    if c == '\r' {
                        chars.next_if_eq(&'\n');
                    }
                    break;
                }
                (Field::Closed, _) | (_, '"') => {
                    return Err(CsvError::Quotes(rows.len() + 1, row.len() + 1));
                }
                _ => {
                    field.push(c);
                    state = Field::Unquoted;
                }
            }
        }
        if state == Field::Quoted {
            return Err(CsvError::Quotes(rows.len() + 1, row.len() + 1));
        }
        if !cell_fits(&field, MAX_CELL_LENGTH) {
            return Err(CsvError::CellLength);
        }
        row.push(field);
        if next_field && chars.peek().is_none() {
            if row.len() == MAX_COLUMNS {
                return Err(CsvError::Columns);
            }
            row.push(String::new());
        } else if next_field {
            continue;
        }
        rows.push(std::mem::take(&mut row));
    }

    Ok(rows)
}

fn needs_guard(field: &str) -> bool {
    field.starts_with(['\t', '\r', '\n'])
        || field
            .trim_start_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
            .starts_with(['=', '+', '-', '@', '＝', '＋', '－', '＠'])
}

/// Write rectangular RFC 4180 records with CRLF delimiters. Prefix
/// formula-like cells with an apostrophe before applying CSV quoting.
pub fn export(rows: &[Vec<String>]) -> Result<String, CsvError> {
    if rows.len() > MAX_ROWS {
        return Err(CsvError::Rows);
    }
    let columns = rows.iter().map(Vec::len).max().unwrap_or(0).max(1);
    if columns > MAX_COLUMNS {
        return Err(CsvError::Columns);
    }
    let mut output = String::new();
    for row in rows {
        for column in 0..columns {
            if column != 0 {
                output.push(',');
            }
            let field = row.get(column).map_or("", String::as_str);
            let guarded = needs_guard(field);
            if !cell_fits(field, MAX_CELL_LENGTH - usize::from(guarded)) {
                return Err(if guarded {
                    CsvError::GuardedCellLength
                } else {
                    CsvError::CellLength
                });
            }
            let quoted = field.contains([',', '"', '\r', '\n']) || field.starts_with('\u{feff}');
            if quoted {
                output.push('"');
            }
            if guarded {
                output.push('\'');
            }
            if quoted {
                for (index, part) in field.split('"').enumerate() {
                    if index != 0 {
                        output.push_str("\"\"");
                    }
                    output.push_str(part);
                }
                output.push('"');
            } else {
                output.push_str(field);
            }
            if output.len() + 2 > MAX_BYTES {
                return Err(CsvError::Size);
            }
        }
        output.push_str("\r\n");
    }
    Ok(output)
}
