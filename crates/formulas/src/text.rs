//! Text in cells. A long formula result refers to the cells it joins instead
//! of copying them, so a sheet stays about as large as its inputs.

use std::borrow::Cow;
use std::rc::Rc;

use crate::eval::Held;
use crate::values::Values;
use crate::{Cell, FormulaError, Range};

const MAX_TEXT_BYTES: usize = 16 * 1024;
/// How much of its text a formula result copies before it refers to cells.
const MAX_COPIED_BYTES: usize = 1024;
/// How many cells and parts to read again before it is worth keeping their text.
const MAX_READ_AGAIN: u64 = 256;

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
    Text(Text),
    Cell(Cell),
    Cells(Range),
}

impl Text {
    pub(crate) fn len(&self) -> usize {
        match self {
            Self::Whole(text) => text.len(),
            Self::Joined(joined) => joined.len,
        }
    }

    pub(crate) fn whole(&self, values: &Values) -> Rc<str> {
        let joined = match self {
            Self::Whole(text) => return text.clone(),
            Self::Joined(joined) => joined,
        };
        let cell = joined.one_cell();
        if let Some(kept) = cell.and_then(|cell| values.kept_text(cell)) {
            return kept;
        }
        let whole: Rc<str> = joined.write(values).into();
        if let Some(cell) = cell {
            values.keep_text(cell, whole.clone());
        }
        whole
    }
}

impl Joined {
    fn one_cell(&self) -> Option<Cell> {
        match self.parts[..] {
            [Part::Cell(cell)] => Some(cell),
            _ => None,
        }
    }

    fn reads(&self) -> u64 {
        let cells = |part: &Part| match part {
            Part::Text(_) | Part::Cell(_) => 1,
            Part::Cells(range) => range.len(),
        };
        self.parts.iter().map(cells).sum()
    }

    fn texts<'s>(
        &'s self,
        values: &'s Values,
    ) -> impl Iterator<Item = (Option<Cell>, Cow<'s, Text>)> {
        self.parts.iter().flat_map(move |part| {
            let (one, range) = match *part {
                Part::Text(ref text) => (Some((None, Cow::Borrowed(text))), None),
                Part::Cell(cell) => {
                    let held = values.get(cell);
                    (held.map(|held| (Some(cell), text_of(held))), None)
                }
                Part::Cells(range) => (None, Some(range)),
            };
            let cells = range.into_iter().flat_map(|range| values.filled(range));
            one.into_iter()
                .chain(cells.map(|(cell, held)| (Some(cell), text_of(held))))
        })
    }

    fn write(&self, values: &Values) -> String {
        let mut whole = String::with_capacity(self.len);
        let mut reads = 0;
        // Use an explicit stack because long chains must also work on wasm32.
        let mut stack = vec![(None, 0, self, self.texts(values))];
        while let Some((cell, start, joined, texts)) = stack.last_mut() {
            match texts.next() {
                Some((cell, Cow::Borrowed(Text::Joined(joined)))) => {
                    match cell.and_then(|cell| values.kept_text(cell)) {
                        Some(kept) => whole.push_str(&kept),
                        None => stack.push((cell, whole.len(), joined, joined.texts(values))),
                    }
                }
                Some((_, text)) => whole.push_str(&text.whole(values)),
                None => {
                    reads += joined.reads();
                    if let Some(cell) = cell.filter(|_| reads > MAX_READ_AGAIN) {
                        values.keep_text(cell, whole[*start..].into());
                        reads = 0;
                    }
                    stack.pop();
                }
            }
        }
        whole
    }
}

/// The text that a value adds to a longer one.
fn text_of(held: &Held) -> Cow<'_, Text> {
    match held {
        Held::Text(text) => Cow::Borrowed(text),
        other => {
            let shown = other.shown(|_| "".into()).to_string();
            Cow::Owned(Text::Whole(shown.into()))
        }
    }
}

/// What a formula holds after it reads a cell. Joined text refers to the cell,
/// so a chain of formulas never nests.
pub(crate) fn read(cell: Cell, held: &Held) -> Held {
    match held {
        Held::Text(Text::Joined(joined)) if joined.one_cell().is_none() => {
            Held::Text(Text::Joined(Rc::new(Joined {
                len: joined.len,
                parts: Box::new([Part::Cell(cell)]),
            })))
        }
        _ => held.clone(),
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

    pub(crate) fn value(&mut self, held: &Held) -> Result<(), FormulaError> {
        let text = text_of(held);
        self.grow(text.len())?;
        if text.len() > 0 {
            self.parts.push(Part::Text(text.into_owned()));
        }
        Ok(())
    }

    pub(crate) fn range(&mut self, range: Range, values: &Values) -> Result<(), FormulaError> {
        let start = self.len;
        let mut copy = String::new();
        for (_, held) in values.filled(range) {
            if let Held::Error(error) = held {
                return Err(*error);
            }
            let text = text_of(held);
            self.grow(text.len())?;
            if self.copied + self.len - start <= MAX_COPIED_BYTES {
                copy.push_str(&text.whole(values));
            }
        }
        let added = self.len - start;
        if self.copied + added > MAX_COPIED_BYTES {
            self.parts.push(if range.len() == 1 {
                Part::Cell(range.first)
            } else {
                Part::Cells(range)
            });
        } else if added > 0 {
            self.copied += added;
            self.parts.push(Part::Text(Text::Whole(copy.into())));
        }
        Ok(())
    }

    pub(crate) fn finish(self, values: &Values) -> Text {
        if let [Part::Text(text)] = &self.parts[..] {
            return text.clone();
        }
        let joined = Joined {
            len: self.len,
            parts: self.parts.into(),
        };
        if joined.len > MAX_COPIED_BYTES {
            Text::Joined(Rc::new(joined))
        } else {
            Text::Whole(joined.write(values).into())
        }
    }
}
