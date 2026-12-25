//! In-memory spreadsheet calculation. Batch edits with [Sheet::set], then use
//! [Sheet::recalculate] to update the cached values of the affected cells.
//!
//! Formulas support case-insensitive A1 references, numbers, booleans,
//! double-quoted text, arithmetic, comparisons, and function calls. Ranges
//! visit cells in row order. Numeric aggregates skip blanks, text and
//! booleans, while COUNTA counts all occupied values, including errors.
//!
//! A cell shows a double but keeps the exact number behind it, so seven cells of
//! 0.23/7 add up to 0.23. It keeps the digits and the divisor in 127 bits each,
//! which is at least 38 digits. A result that needs more is calculated in doubles,
//! and the cell then keeps the decimal that it shows. ROUND rounds the exact number.
//! Comparisons use what cells show, so numbers that look the same are equal.
//!
//! IF evaluates the selected result only. Both branches still contribute
//! dependencies, so a circular reference through either branch is a cycle.
//! A formula can reference up to 10,000 cells. Formula length and CONCAT
//! output are capped at 16 KiB, and nesting and expression size are bounded.

pub mod csv;
mod eval;
mod number;
mod parse;

use std::collections::{HashMap, HashSet};
use std::fmt;
use std::str::FromStr;

use eval::Held;
use parse::Expr;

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
pub enum Value {
    Blank,
    Number(f64),
    Boolean(bool),
    Text(String),
    Error(FormulaError),
}

impl fmt::Display for Value {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Blank => Ok(()),
            Self::Number(number) => number.fmt(out),
            Self::Boolean(true) => out.write_str("TRUE"),
            Self::Boolean(false) => out.write_str("FALSE"),
            Self::Text(text) => out.write_str(text),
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

#[derive(Clone, Copy)]
struct Range {
    first: Cell,
    last: Cell,
}

impl Range {
    fn cells(self) -> impl Iterator<Item = Cell> {
        let rows = self.first.row.min(self.last.row)..=self.first.row.max(self.last.row);
        let columns =
            self.first.column.min(self.last.column)..=self.first.column.max(self.last.column);
        rows.flat_map(move |row| columns.clone().map(move |column| Cell { row, column }))
    }
}

struct Formula {
    expression: Expr,
    dependencies: Vec<Cell>,
}

/// A sheet of fixed dimensions with one-based, case-insensitive A1 addresses.
pub struct Sheet {
    rows: u32,
    columns: u32,
    formulas: HashMap<Cell, Formula>,
    literals: HashMap<Cell, Held>,
    values: HashMap<Cell, Held>,
    dependents: HashMap<Cell, HashSet<Cell>>,
    edited: HashSet<Cell>,
}

impl Sheet {
    pub fn new(rows: u32, columns: u32) -> Self {
        Self {
            rows,
            columns,
            formulas: HashMap::new(),
            literals: HashMap::new(),
            values: HashMap::new(),
            dependents: HashMap::new(),
            edited: HashSet::new(),
        }
    }

    /// Queue a cell edit. An empty input clears the cell. An input starting
    /// with `=` is a formula. Other inputs are numbers, booleans, or text.
    /// Formula errors appear as cell values after recalculation.
    pub fn set(&mut self, address: &str, input: &str) -> Result<(), FormulaError> {
        let cell = self.address(address)?;
        if let Some(previous) = self.formulas.remove(&cell) {
            for dependency in previous.dependencies {
                if let Some(followers) = self.dependents.get_mut(&dependency) {
                    followers.remove(&cell);
                    if followers.is_empty() {
                        self.dependents.remove(&dependency);
                    }
                }
            }
        }
        self.literals.remove(&cell);
        if let Some(source) = input.strip_prefix('=') {
            match parse::formula(source, |reference| self.address(reference)) {
                Ok(formula) => {
                    for &dependency in &formula.dependencies {
                        self.dependents.entry(dependency).or_default().insert(cell);
                    }
                    self.formulas.insert(cell, formula);
                }
                Err(error) => {
                    self.literals.insert(cell, error.into());
                }
            }
        } else if !input.is_empty() {
            self.literals.insert(cell, eval::literal(input));
        }
        self.edited.insert(cell);
        Ok(())
    }

    /// Return the value as of the most recent recalculation.
    pub fn value(&self, address: &str) -> Result<&Value, FormulaError> {
        Ok(self
            .values
            .get(&self.address(address)?)
            .map_or(&Value::Blank, |held| &held.value))
    }

    /// Recalculate the edited cells and their transitive dependents. Returns
    /// the number of cells processed, including blanks and cells in cycles.
    pub fn recalculate(&mut self) -> usize {
        let mut dirty = std::mem::take(&mut self.edited);
        let mut queue: Vec<_> = dirty.iter().copied().collect();
        let mut next = 0;
        while let Some(&cell) = queue.get(next) {
            for &follower in self.dependents.get(&cell).into_iter().flatten() {
                if dirty.insert(follower) {
                    queue.push(follower);
                }
            }
            next += 1;
        }

        let mut pending = HashMap::with_capacity(dirty.len());
        let mut ready = Vec::new();
        for &cell in &dirty {
            let count = self
                .dependencies(cell)
                .iter()
                .filter(|dependency| dirty.contains(dependency))
                .count();
            if count == 0 {
                ready.push(cell);
            } else {
                pending.insert(cell, count);
            }
        }
        self.evaluate_ready(&mut ready, &mut pending);

        if !pending.is_empty() {
            // Set the cycle members first so downstream formulas can still
            // evaluate normally, including an IF that skips a cyclic input.
            let cycles = self.cyclic_cells(&pending);
            for &cell in &cycles {
                pending.remove(&cell);
                self.values.insert(cell, FormulaError::Cycle.into());
            }
            for cell in cycles {
                self.release_followers(cell, &mut ready, &mut pending);
            }
            self.evaluate_ready(&mut ready, &mut pending);
            debug_assert!(pending.is_empty());
        }
        dirty.len()
    }

    fn address(&self, address: &str) -> Result<Cell, FormulaError> {
        let cell: Cell = address.parse()?;
        if cell.row > self.rows || cell.column > self.columns {
            return Err(FormulaError::Ref);
        }
        Ok(cell)
    }

    fn dependencies(&self, cell: Cell) -> &[Cell] {
        self.formulas
            .get(&cell)
            .map_or(&[], |formula| &formula.dependencies)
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
        for follower in self.dependents.get(&cell).into_iter().flatten() {
            if let Some(remaining) = pending.get_mut(follower) {
                *remaining -= 1;
                if *remaining == 0 {
                    pending.remove(follower);
                    ready.push(*follower);
                }
            }
        }
    }

    fn cyclic_cells(&self, pending: &HashMap<Cell, usize>) -> Vec<Cell> {
        // Kosaraju's algorithm on the unresolved graph. Use explicit stacks
        // because long chains and cycles must also work on wasm32.
        let mut seen = HashSet::new();
        let mut finished = Vec::new();
        let mut stack = Vec::new();
        for &root in pending.keys() {
            if !seen.insert(root) {
                continue;
            }
            stack.push((root, self.dependencies(root).iter()));
            while let Some((cell, dependencies)) = stack.last_mut() {
                if let Some(&dependency) = dependencies.next() {
                    if pending.contains_key(&dependency) && seen.insert(dependency) {
                        stack.push((dependency, self.dependencies(dependency).iter()));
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
                for follower in self.dependents.get(&cell).into_iter().flatten() {
                    if seen.remove(follower) {
                        stack.push(*follower);
                    }
                }
            }
            if component.len() > 1 || self.dependencies(root).contains(&root) {
                cycles.append(&mut component);
            }
            component.clear();
        }
        cycles
    }
}

#[cfg(test)]
mod tests;
