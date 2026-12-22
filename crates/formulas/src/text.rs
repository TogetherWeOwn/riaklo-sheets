//! Text in cells. A long formula result refers to the cells it joins instead
//! of copying them, so a sheet stays about as large as its inputs.

use std::borrow::Cow;
use std::rc::Rc;

use crate::eval::Held;
use crate::{Cell, FormulaError, Range};

const MAX_TEXT_BYTES: usize = 16 * 1024;
/// How much of its text a formula result copies before it refers to cells.
const MAX_COPIED_BYTES: usize = 1024;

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
    Cells(Range),
}

impl Text {
    fn len(&self) -> usize {
        match self {
            Self::Whole(text) => text.len(),
            Self::Joined(joined) => joined.len,
        }
    }

    pub(crate) fn whole<'a>(&self, lookup: &impl Fn(Cell) -> Option<&'a Held>) -> Rc<str> {
        match self {
            Self::Whole(text) => text.clone(),
            Self::Joined(joined) => joined.write(lookup).into(),
        }
    }
}

impl Joined {
    fn is_one_cell(&self) -> bool {
        matches!(self.parts[..], [Part::Cells(range)] if range.len() == 1)
    }

    fn texts<'s, 'a: 's, L: Fn(Cell) -> Option<&'a Held>>(
        &'s self,
        lookup: &'s L,
    ) -> impl Iterator<Item = Cow<'s, Text>> + use<'s, 'a, L> {
        self.parts.iter().flat_map(move |part| {
            let (text, range) = match part {
                Part::Text(text) => (Some(Cow::Borrowed(text)), None),
                Part::Cells(range) => (None, Some(*range)),
            };
            let cells = range.into_iter().flat_map(Range::cells);
            text.into_iter().chain(
                cells
                    .filter_map(lookup)
                    .map(|held| -> Cow<'s, Text> { text_of(held) }),
            )
        })
    }

    fn write<'a>(&self, lookup: &impl Fn(Cell) -> Option<&'a Held>) -> String {
        let mut whole = String::with_capacity(self.len);
        // Use an explicit stack because long chains must also work on wasm32.
        let mut stack = vec![self.texts(lookup)];
        while let Some(texts) = stack.last_mut() {
            match texts.next() {
                Some(Cow::Borrowed(Text::Joined(joined))) => stack.push(joined.texts(lookup)),
                Some(text) => whole.push_str(&text.whole(lookup)),
                None => {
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
        Held::Text(Text::Joined(joined)) if !joined.is_one_cell() => {
            Held::Text(Text::Joined(Rc::new(Joined {
                len: joined.len,
                parts: Box::new([Part::Cells(Range::new(cell, cell))]),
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

    pub(crate) fn range<'a>(
        &mut self,
        range: Range,
        lookup: &impl Fn(Cell) -> Option<&'a Held>,
    ) -> Result<(), FormulaError> {
        let start = self.len;
        let mut copy = String::new();
        for held in range.cells().filter_map(lookup) {
            if let Held::Error(error) = held {
                return Err(*error);
            }
            let text = text_of(held);
            self.grow(text.len())?;
            if self.copied + self.len - start <= MAX_COPIED_BYTES {
                copy.push_str(&text.whole(lookup));
            }
        }
        let added = self.len - start;
        if self.copied + added > MAX_COPIED_BYTES {
            self.parts.push(Part::Cells(range));
        } else if added > 0 {
            self.copied += added;
            self.parts.push(Part::Text(Text::Whole(copy.into())));
        }
        Ok(())
    }

    pub(crate) fn finish<'a>(self, lookup: &impl Fn(Cell) -> Option<&'a Held>) -> Text {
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
            Text::Whole(joined.write(lookup).into())
        }
    }
}
