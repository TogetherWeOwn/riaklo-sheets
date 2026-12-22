//! Evaluates sheets for `scripts/formula-agreement.py`. Each stdin line is
//! `sheet<TAB>address<TAB>input`, grouped by sheet. Each stdout line is
//! `sheet<TAB>address<TAB>type<TAB>value` for the same cells.
use sheet_formulas::{Sheet, Value};
use std::error::Error;
use std::io::{read_to_string, stdin, stdout, BufWriter, Write};

fn main() -> Result<(), Box<dyn Error>> {
    let input = read_to_string(stdin())?;
    let cells = input
        .lines()
        .map(|line| {
            let mut fields = line.splitn(3, '\t');
            let mut field = || fields.next().ok_or("expected three fields");
            Ok((field()?, field()?, field()?))
        })
        .collect::<Result<Vec<_>, &str>>()?;
    let mut out = BufWriter::new(stdout().lock());
    for cells in cells.chunk_by(|left, right| left.0 == right.0) {
        let mut sheet = Sheet::new(10_000, 702);
        for (_, address, input) in cells {
            sheet.set(address, input)?;
        }
        sheet.recalculate();
        for (id, address, _) in cells {
            let value = sheet.value(address)?;
            let kind = match value {
                Value::Blank => "blank",
                Value::Number(_) => "number",
                Value::Boolean(_) => "boolean",
                Value::Text(_) => "text",
                Value::Error(_) => "error",
            };
            writeln!(out, "{id}\t{address}\t{kind}\t{value}")?;
        }
    }
    Ok(out.flush()?)
}
