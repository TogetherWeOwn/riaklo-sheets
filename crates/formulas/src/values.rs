//! What the cells of a sheet hold after a calculation.

use std::cell::RefCell;
use std::rc::Rc;

use crate::eval::Held;
use crate::{Block, Cell, HashMap, Range, RANGE_BLOCK_ROWS};

/// Recent and older texts each have room for 128 of the longest that a formula can make.
const MAX_RECENT_BYTES: usize = 2 * 1024 * 1024;

#[derive(Default)]
pub(crate) struct Values {
    held: HashMap<Cell, Held>,
    /// The rows of each block that add to a text, one bit each. A formula can
    /// then join a long range without a visit to every blank cell in it.
    filled: HashMap<Block, u64>,
    kept: RefCell<Kept>,
}

/// Long texts put together since the last calculation started. When the recent
/// ones run out of room, the older ones that nobody read since then go.
#[derive(Default)]
struct Kept {
    recent: HashMap<Cell, Rc<str>>,
    recent_bytes: usize,
    older: HashMap<Cell, Rc<str>>,
}

impl Kept {
    fn get(&mut self, cell: Cell) -> Option<Rc<str>> {
        if let Some(text) = self.recent.get(&cell) {
            return Some(text.clone());
        }
        let text = self.older.remove(&cell)?;
        self.insert(cell, text.clone());
        Some(text)
    }

    fn insert(&mut self, cell: Cell, text: Rc<str>) {
        if self.recent_bytes + text.len() > MAX_RECENT_BYTES {
            self.older = std::mem::take(&mut self.recent);
            self.recent_bytes = 0;
        }
        self.recent_bytes += text.len();
        if let Some(previous) = self.recent.insert(cell, text) {
            self.recent_bytes -= previous.len();
        }
    }
}

impl Values {
    pub(crate) fn get(&self, cell: Cell) -> Option<&Held> {
        self.held.get(&cell)
    }

    pub(crate) fn all(&self) -> impl Iterator<Item = &Held> {
        self.held.values()
    }

    pub(crate) fn set(&mut self, cell: Cell, held: Option<Held>) {
        let rows = self
            .filled
            .entry(Block::holding(cell, RANGE_BLOCK_ROWS))
            .or_default();
        let row = 1 << (cell.row % RANGE_BLOCK_ROWS);
        if held.as_ref().is_some_and(Held::adds_text) {
            *rows |= row;
        } else {
            *rows &= !row;
        }
        match held {
            Some(held) => self.held.insert(cell, held),
            None => self.held.remove(&cell),
        };
    }

    /// The cells of a range that add to a text, in row order.
    pub(crate) fn filled(&self, range: Range) -> impl Iterator<Item = (Cell, &Held)> {
        (range.first.row / RANGE_BLOCK_ROWS..=range.last.row / RANGE_BLOCK_ROWS)
            .flat_map(move |index| self.filled_rows(index * RANGE_BLOCK_ROWS, range))
            .filter(move |&cell| range.contains(cell))
            .filter_map(|cell| Some((cell, self.get(cell)?)))
    }

    fn filled_rows(&self, first: u32, range: Range) -> Vec<Cell> {
        let columns: Vec<_> = (range.first.column..=range.last.column)
            .filter_map(|column| {
                let block = Block::holding(Cell { row: first, column }, RANGE_BLOCK_ROWS);
                Some((column, *self.filled.get(&block)?))
            })
            .collect();
        let mut cells = Vec::new();
        let mut left = columns.iter().fold(0, |rows, (_, filled)| rows | filled);
        while left != 0 {
            let row = left.trailing_zeros();
            let filled = columns.iter().filter(|(_, filled)| filled >> row & 1 == 1);
            cells.extend(filled.map(|&(column, _)| Cell {
                row: first + row,
                column,
            }));
            left &= left - 1;
        }
        cells
    }

    pub(crate) fn kept_text(&self, cell: Cell) -> Option<Rc<str>> {
        self.kept.borrow_mut().get(cell)
    }

    pub(crate) fn keep_text(&self, cell: Cell, text: Rc<str>) {
        self.kept.borrow_mut().insert(cell, text);
    }

    /// Call this before cells change, because a kept text can include them.
    pub(crate) fn forget_texts(&mut self) {
        self.kept.take();
    }
}
