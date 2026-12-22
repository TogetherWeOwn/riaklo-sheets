//! In-memory spreadsheet calculation. Batch edits with [Sheet::set], then use
//! [Sheet::recalculate] to update the cached values of the affected cells.
//!
//! Formulas support case-insensitive A1 references, numbers, booleans,
//! double-quoted text, arithmetic, comparisons, and function calls. Ranges
//! visit cells in row order. Numeric aggregates skip blanks, text and
//! booleans, while COUNTA counts all occupied values, including errors.
//!
//! IF evaluates the selected result only. Both branches still contribute
//! dependencies, so a circular reference through either branch is a cycle.
//! A formula can reference up to 10,000 cells. Formula length and CONCAT
//! output are capped at 16 KiB, and nesting and expression size are bounded.

pub mod csv;
mod eval;
mod parse;
mod text;

use std::fmt;
use std::hash::{BuildHasherDefault, Hasher};
use std::rc::Rc;
use std::str::FromStr;

use parse::Expr;
use text::{CellValue, Text};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum FormulaError {
    DivZero,
    Ref,
    Value,
    Name,
    Cycle,
}

impl fmt::Display for FormulaError {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        out.write_str(match self {
            Self::DivZero => "#DIV/0!",
            Self::Ref => "#REF!",
            Self::Value => "#VALUE!",
            Self::Name => "#NAME?",
            Self::Cycle => "#CYCLE!",
        })
    }
}

impl std::error::Error for FormulaError {}

#[derive(Clone, Debug, PartialEq)]
pub enum Value<T = Rc<str>> {
    Blank,
    Number(f64),
    Boolean(bool),
    Text(T),
    Error(FormulaError),
}

impl<T> Value<T> {
    fn map_text<U>(&self, map: impl FnOnce(&T) -> U) -> Value<U> {
        match self {
            Self::Blank => Value::Blank,
            Self::Number(number) => Value::Number(*number),
            Self::Boolean(boolean) => Value::Boolean(*boolean),
            Self::Text(text) => Value::Text(map(text)),
            Self::Error(error) => Value::Error(*error),
        }
    }
}

impl<T: fmt::Display> fmt::Display for Value<T> {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Blank => Ok(()),
            Self::Number(number) => number.fmt(out),
            Self::Boolean(true) => out.write_str("TRUE"),
            Self::Boolean(false) => out.write_str("FALSE"),
            Self::Text(text) => text.fmt(out),
            Self::Error(error) => error.fmt(out),
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
struct Cell {
    row: u32,
    column: u32,
}

impl FromStr for Cell {
    type Err = FormulaError;

    fn from_str(address: &str) -> Result<Self, Self::Err> {
        let letters = address.trim_end_matches(|c: char| c.is_ascii_digit());
        let digits = &address[letters.len()..];
        if letters.is_empty() || digits.starts_with('0') {
            return Err(FormulaError::Ref);
        }
        let column = letters.bytes().try_fold(0_u32, |column, letter| {
            if !letter.is_ascii_alphabetic() {
                return None;
            }
            column
                .checked_mul(26)?
                .checked_add(u32::from(letter.to_ascii_uppercase() - b'A' + 1))
        });
        let row: u32 = digits.parse().map_err(|_| FormulaError::Ref)?;
        Ok(Self {
            row,
            column: column.ok_or(FormulaError::Ref)?,
        })
    }
}

/// Hashes rows and columns, which a sheet bounds, faster than the default.
#[derive(Default)]
struct PositionHasher(u64);

impl Hasher for PositionHasher {
    fn write(&mut self, bytes: &[u8]) {
        for &byte in bytes {
            self.write_u32(byte.into());
        }
    }

    fn write_u32(&mut self, number: u32) {
        self.0 = (self.0.rotate_left(5) ^ u64::from(number)).wrapping_mul(0x517c_c1b7_2722_0a95);
    }

    fn finish(&self) -> u64 {
        self.0.rotate_left(26)
    }
}

type HashMap<K, V> = std::collections::HashMap<K, V, BuildHasherDefault<PositionHasher>>;
type HashSet<K> = std::collections::HashSet<K, BuildHasherDefault<PositionHasher>>;

const RANGE_BLOCK_ROWS: u32 = 64;

/// Consecutive cells of one column.
#[derive(Eq, Hash, PartialEq)]
struct Block {
    rows: u32,
    index: u32,
    column: u32,
}

impl Block {
    fn holding(cell: Cell, rows: u32) -> Self {
        Self {
            rows,
            index: cell.row / rows,
            column: cell.column,
        }
    }
}

#[derive(Clone, Copy)]
struct Range {
    first: Cell,
    last: Cell,
}

impl Range {
    fn new(one: Cell, other: Cell) -> Self {
        Self {
            first: Cell {
                row: one.row.min(other.row),
                column: one.column.min(other.column),
            },
            last: Cell {
                row: one.row.max(other.row),
                column: one.column.max(other.column),
            },
        }
    }

    fn cells(self) -> impl Iterator<Item = Cell> {
        (self.first.row..=self.last.row).flat_map(move |row| {
            (self.first.column..=self.last.column).map(move |column| Cell { row, column })
        })
    }

    fn blocks(self) -> impl Iterator<Item = Block> {
        let rows = if self.first == self.last {
            1
        } else {
            RANGE_BLOCK_ROWS
        };
        (self.first.row / rows..=self.last.row / rows).flat_map(move |index| {
            (self.first.column..=self.last.column).map(move |column| Block {
                rows,
                index,
                column,
            })
        })
    }

    fn contains(self, cell: Cell) -> bool {
        (self.first.row..=self.last.row).contains(&cell.row)
            && (self.first.column..=self.last.column).contains(&cell.column)
    }

    fn len(self) -> u64 {
        let rows = u64::from(self.last.row - self.first.row) + 1;
        let columns = u64::from(self.last.column - self.first.column) + 1;
        rows.saturating_mul(columns)
    }
}

struct Formula {
    expression: Expr,
    dependencies: Vec<Range>,
}

struct Dependent {
    range: Range,
    formula: Cell,
}

/// A sheet of fixed dimensions with one-based, case-insensitive A1 addresses.
pub struct Sheet {
    rows: u32,
    columns: u32,
    formulas: HashMap<Cell, Formula>,
    literals: HashMap<Cell, CellValue>,
    values: HashMap<Cell, CellValue>,
    dependents_by_block: HashMap<Block, Vec<Dependent>>,
    edited: HashSet<Cell>,
}

impl Sheet {
    pub fn new(rows: u32, columns: u32) -> Self {
        Self {
            rows,
            columns,
            formulas: HashMap::default(),
            literals: HashMap::default(),
            values: HashMap::default(),
            dependents_by_block: HashMap::default(),
            edited: HashSet::default(),
        }
    }

    /// Queue a cell edit. An empty input clears the cell. An input starting
    /// with `=` is a formula. Other inputs are numbers, booleans, or text.
    /// Formula errors appear as cell values after recalculation.
    pub fn set(&mut self, address: &str, input: &str) -> Result<(), FormulaError> {
        let cell = self.address(address)?;
        if let Some(previous) = self.formulas.remove(&cell) {
            for block in previous.dependencies.into_iter().flat_map(Range::blocks) {
                if let Some(dependents) = self.dependents_by_block.get_mut(&block) {
                    dependents.retain(|dependent| dependent.formula != cell);
                    if dependents.is_empty() {
                        self.dependents_by_block.remove(&block);
                    }
                }
            }
        }
        self.literals.remove(&cell);
        if let Some(source) = input.strip_prefix('=') {
            match parse::formula(source, |reference| self.address(reference)) {
                Ok(formula) => {
                    for &range in &formula.dependencies {
                        for block in range.blocks() {
                            self.dependents_by_block
                                .entry(block)
                                .or_default()
                                .push(Dependent {
                                    range,
                                    formula: cell,
                                });
                        }
                    }
                    self.formulas.insert(cell, formula);
                }
                Err(error) => {
                    self.literals.insert(cell, Value::Error(error));
                }
            }
        } else if !input.is_empty() {
            self.literals.insert(cell, eval::literal(input));
        }
        self.edited.insert(cell);
        Ok(())
    }

    /// Return the value as of the most recent recalculation.
    pub fn value(&self, address: &str) -> Result<Value, FormulaError> {
        let cell = self.address(address)?;
        Ok(self.values.get(&cell).map_or(Value::Blank, |value| {
            value.map_text(|text| match text {
                Text::Whole(text) => text.clone(),
                Text::Joined(_) => text.whole(&|cell| self.values.get(&cell)).into(),
            })
        }))
    }

    /// Whether any formula had an error in the most recent recalculation.
    pub fn has_errors(&self) -> bool {
        self.values
            .values()
            .any(|value| matches!(value, Value::Error(_)))
    }

    /// Recalculate the edited cells and their transitive dependents. Returns
    /// the number of cells processed, including blanks and cells in cycles.
    pub fn recalculate(&mut self) -> usize {
        let mut dirty = self.edited.clone();
        let mut queue: Vec<_> = dirty.iter().copied().collect();
        let mut pending = HashMap::default();
        let mut next = 0;
        while let Some(&cell) = queue.get(next) {
            for follower in self.followers_by_range(cell) {
                *pending.entry(follower).or_insert(0) += 1;
                if dirty.insert(follower) {
                    queue.push(follower);
                }
            }
            next += 1;
        }

        let recalculated = queue.len();
        let mut ready = queue;
        ready.retain(|cell| !pending.contains_key(cell));
        self.evaluate_ready(&mut ready, &mut pending);

        if !pending.is_empty() {
            // Set the cycle members first so downstream formulas can still
            // evaluate normally, including an IF that skips a cyclic input.
            let cycles = self.cyclic_cells(&pending);
            for &cell in &cycles {
                pending.remove(&cell);
                self.values.insert(cell, Value::Error(FormulaError::Cycle));
            }
            for cell in cycles {
                self.release_followers(cell, &mut ready, &mut pending);
            }
            self.evaluate_ready(&mut ready, &mut pending);
            debug_assert!(pending.is_empty());
        }
        self.edited.clear();
        recalculated
    }

    fn address(&self, address: &str) -> Result<Cell, FormulaError> {
        let cell: Cell = address.parse()?;
        if cell.row > self.rows || cell.column > self.columns {
            return Err(FormulaError::Ref);
        }
        Ok(cell)
    }

    fn dependencies(&self, cell: Cell) -> impl Iterator<Item = Cell> + '_ {
        self.formulas
            .get(&cell)
            .into_iter()
            .flat_map(|formula| formula.dependencies.iter().flat_map(|range| range.cells()))
    }

    fn followers_by_range(&self, cell: Cell) -> impl Iterator<Item = Cell> + '_ {
        [1, RANGE_BLOCK_ROWS]
            .into_iter()
            .filter_map(move |rows| self.dependents_by_block.get(&Block::holding(cell, rows)))
            .flatten()
            .filter(move |dependent| dependent.range.contains(cell))
            .map(|dependent| dependent.formula)
    }

    fn evaluate_ready(&mut self, ready: &mut Vec<Cell>, pending: &mut HashMap<Cell, usize>) {
        while let Some(cell) = ready.pop() {
            if let Some(formula) = self.formulas.get(&cell) {
                let value = eval::evaluate(&formula.expression, &|cell| self.values.get(&cell));
                self.values.insert(cell, value);
            } else if let Some(value) = self.literals.get(&cell) {
                self.values.insert(cell, value.clone());
            } else {
                self.values.remove(&cell);
            }
            self.release_followers(cell, ready, pending);
        }
    }

    fn release_followers(
        &self,
        cell: Cell,
        ready: &mut Vec<Cell>,
        pending: &mut HashMap<Cell, usize>,
    ) {
        for follower in self.followers_by_range(cell) {
            if let Some(remaining) = pending.get_mut(&follower) {
                *remaining -= 1;
                if *remaining == 0 {
                    pending.remove(&follower);
                    ready.push(follower);
                }
            }
        }
    }

    fn cyclic_cells(&self, pending: &HashMap<Cell, usize>) -> Vec<Cell> {
        // Kosaraju's algorithm on the unresolved graph. Use explicit stacks
        // because long chains and cycles must also work on wasm32.
        let mut seen = HashSet::default();
        let mut finished = Vec::new();
        let mut stack = Vec::new();
        for &root in pending.keys() {
            if !seen.insert(root) {
                continue;
            }
            stack.push((root, self.dependencies(root)));
            while let Some((cell, dependencies)) = stack.last_mut() {
                if let Some(dependency) = dependencies.next() {
                    if pending.contains_key(&dependency) && seen.insert(dependency) {
                        stack.push((dependency, self.dependencies(dependency)));
                    }
                } else {
                    finished.push(*cell);
                    stack.pop();
                }
            }
        }

        let mut cycles = Vec::new();
        let mut component = Vec::new();
        let mut stack = Vec::new();
        for root in finished.into_iter().rev() {
            if !seen.remove(&root) {
                continue;
            }
            stack.push(root);
            while let Some(cell) = stack.pop() {
                component.push(cell);
                for follower in self.followers_by_range(cell) {
                    if seen.remove(&follower) {
                        stack.push(follower);
                    }
                }
            }
            if component.len() > 1 || self.followers_by_range(root).any(|cell| cell == root) {
                cycles.append(&mut component);
            }
            component.clear();
        }
        cycles
    }
}

#[cfg(test)]
mod tests;
