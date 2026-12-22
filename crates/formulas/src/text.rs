//! Text in cells. A long formula result refers to the cells it joins instead
//! of copying them, so a sheet stays about as large as its inputs.

use std::borrow::Cow;
use std::rc::Rc;

use crate::{Cell, FormulaError, Range, Value};

const MAX_TEXT_BYTES: usize = 16 * 1024;
/// How much of its text a formula result copies before it refers to cells.
const MAX_COPIED_BYTES: usize = 1024;

pub(crate) type CellValue = Value<Text>;

#[derive(Clone)]
pub(crate) enum Text {
    Whole(Rc<str>),
    Joined(Rc<Joined>),
}

/// Every formula that holds this text depends on the cells in it, so they
/// cannot change before the text is replaced.
pub(crate) struct Joined {
    len: usize,
    parts: Box<[Part]>,
}

enum Part {
    Value(CellValue),
    Cells(Range),
}

impl Text {
    fn len(&self) -> usize {
        match self {
            Self::Whole(text) => text.len(),
            Self::Joined(joined) => joined.len,
        }
    }

    pub(crate) fn whole<'s, 'a: 's>(
        &'s self,
        lookup: &impl Fn(Cell) -> Option<&'a CellValue>,
    ) -> Cow<'s, str> {
        match self {
            Self::Whole(text) => Cow::Borrowed(text),
            Self::Joined(joined) => Cow::Owned(joined.write(lookup)),
        }
    }
}

impl Joined {
    fn is_one_cell(&self) -> bool {
        matches!(self.parts[..], [Part::Cells(range)] if range.len() == 1)
    }

    fn values<'s, 'a: 's, L: Fn(Cell) -> Option<&'a CellValue>>(
        &'s self,
        lookup: &'s L,
    ) -> impl Iterator<Item = &'s CellValue> + use<'s, 'a, L> {
        self.parts.iter().flat_map(move |part| {
            let (value, range) = match part {
                Part::Value(value) => (Some(value), None),
                Part::Cells(range) => (None, Some(*range)),
            };
            let cells = range.into_iter().flat_map(Range::cells);
            let in_cells = cells
                .filter_map(lookup)
                .map(|value| -> &'s CellValue { value });
            value.into_iter().chain(in_cells)
        })
    }

    fn write<'a>(&self, lookup: &impl Fn(Cell) -> Option<&'a CellValue>) -> String {
        let mut text = String::with_capacity(self.len);
        // Use an explicit stack because long chains must also work on wasm32.
        let mut stack = vec![self.values(lookup)];
        while let Some(values) = stack.last_mut() {
            match values.next() {
                Some(Value::Text(Text::Whole(part))) => text.push_str(part),
                Some(Value::Text(Text::Joined(part))) => stack.push(part.values(lookup)),
                Some(value) => text.push_str(&without_text(value)),
                None => {
                    stack.pop();
                }
            }
        }
        text
    }
}

fn without_text(value: &CellValue) -> String {
    value.map_text(|_| "").to_string()
}

/// What a formula holds after it reads a cell. Joined text refers to the cell,
/// so a chain of formulas never nests.
pub(crate) fn read(cell: Cell, value: &CellValue) -> CellValue {
    match value {
        Value::Text(Text::Joined(joined)) if !joined.is_one_cell() => {
            Value::Text(Text::Joined(Rc::new(Joined {
                len: joined.len,
                parts: Box::new([Part::Cells(Range::new(cell, cell))]),
            })))
        }
        _ => value.clone(),
    }
}

/// Joins values as CONCAT does.
#[derive(Default)]
pub(crate) struct Join {
    len: usize,
    copied: usize,
    parts: Vec<Part>,
}

impl Join {
    fn grow(&mut self, len: usize) -> Result<(), FormulaError> {
        if len > MAX_TEXT_BYTES - self.len {
            return Err(FormulaError::Value);
        }
        self.len += len;
        Ok(())
    }

    pub(crate) fn value(&mut self, value: CellValue) -> Result<(), FormulaError> {
        let text = match value {
            Value::Text(text) => text,
            other => Text::Whole(without_text(&other).into()),
        };
        self.grow(text.len())?;
        if text.len() > 0 {
            self.parts.push(Part::Value(Value::Text(text)));
        }
        Ok(())
    }

    pub(crate) fn range<'a>(
        &mut self,
        range: Range,
        lookup: &impl Fn(Cell) -> Option<&'a CellValue>,
    ) -> Result<(), FormulaError> {
        let start = self.len;
        let mut copy = String::new();
        for value in range.cells().filter_map(lookup) {
            let number;
            let (len, whole) = match value {
                Value::Error(error) => return Err(*error),
                Value::Text(Text::Whole(text)) => (text.len(), &**text),
                Value::Text(Text::Joined(joined)) => (joined.len, ""),
                other => {
                    number = without_text(other);
                    (number.len(), &*number)
                }
            };
            self.grow(len)?;
            if self.copied + self.len - start <= MAX_COPIED_BYTES {
                copy.push_str(whole);
            }
        }
        let added = self.len - start;
        if self.copied + added > MAX_COPIED_BYTES {
            self.parts.push(Part::Cells(range));
        } else if added > 0 {
            self.copied += added;
            self.parts
                .push(Part::Value(Value::Text(Text::Whole(copy.into()))));
        }
        Ok(())
    }

    pub(crate) fn finish<'a>(self, lookup: &impl Fn(Cell) -> Option<&'a CellValue>) -> Text {
        if let [Part::Value(Value::Text(text))] = &self.parts[..] {
            return text.clone();
        }
        let joined = Joined {
            len: self.len,
            parts: self.parts.into(),
        };
        if joined.len > MAX_COPIED_BYTES {
            Text::Joined(Rc::new(joined))
        } else {
            Text::Whole(joined.write(lookup).into())
        }
    }
}
