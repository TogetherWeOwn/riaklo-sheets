use std::cmp::Ordering;

use crate::number::{Number, Total};
use crate::parse::{Binary, Expr, Function};
use crate::{Cell, FormulaError, Value};

const MAX_CONCAT_BYTES: usize = 16 * 1024;

/// What a cell or a step of a formula holds: the value to show, and the number
/// that formulas calculate with when the value counts as one.
#[derive(Clone)]
pub(crate) struct Held {
    pub(crate) value: Value,
    number: Option<Number>,
}

impl From<Number> for Held {
    fn from(number: Number) -> Self {
        Self {
            value: Value::Number(number.shown()),
            number: Some(number),
        }
    }
}

impl From<bool> for Held {
    fn from(boolean: bool) -> Self {
        Self {
            value: Value::Boolean(boolean),
            number: Some(Number::from(usize::from(boolean))),
        }
    }
}

impl From<String> for Held {
    fn from(text: String) -> Self {
        Self {
            value: Value::Text(text),
            number: None,
        }
    }
}

impl From<FormulaError> for Held {
    fn from(error: FormulaError) -> Self {
        Self {
            value: Value::Error(error),
            number: None,
        }
    }
}

impl Held {
    const BLANK: Self = Self {
        value: Value::Blank,
        number: Some(Number::ZERO),
    };

    fn number(&self) -> Result<Number, FormulaError> {
        self.number.ok_or(FormulaError::Value)
    }

    fn truth(&self) -> Result<bool, FormulaError> {
        Ok(self.number()?.shown() != 0.0)
    }
}

type FormulaResult = Result<Held, FormulaError>;

pub(crate) fn literal(input: &str) -> Held {
    let trimmed = input.trim();
    if let Some(number) = Number::written(trimmed) {
        return number.into();
    }
    if trimmed.eq_ignore_ascii_case("TRUE") {
        return true.into();
    }
    if trimmed.eq_ignore_ascii_case("FALSE") {
        return false.into();
    }
    input.to_owned().into()
}

pub(crate) fn evaluate<'a>(expr: &Expr, lookup: &impl Fn(Cell) -> Option<&'a Held>) -> Held {
    eval(expr, lookup).unwrap_or_else(Held::from)
}

fn eval<'a>(expr: &Expr, lookup: &impl Fn(Cell) -> Option<&'a Held>) -> FormulaResult {
    match expr {
        Expr::Literal(held) => checked(held),
        Expr::Reference(cell) => reference(*cell, lookup),
        Expr::Range(_) => Err(FormulaError::Value),
        Expr::Negate(inner) => Ok(eval(inner, lookup)?.number()?.negated().into()),
        Expr::Binary(op, left, right) => binary(*op, eval(left, lookup)?, eval(right, lookup)?),
        Expr::Call(function, args) => call(*function, args, lookup),
    }
}

fn reference<'a>(cell: Cell, lookup: &impl Fn(Cell) -> Option<&'a Held>) -> FormulaResult {
    lookup(cell).map_or(Ok(Held::BLANK), checked)
}

fn checked(held: &Held) -> FormulaResult {
    match held.value {
        Value::Error(error) => Err(error),
        _ => Ok(held.clone()),
    }
}

fn finite(number: Option<Number>) -> FormulaResult {
    number.map(Held::from).ok_or(FormulaError::Value)
}

fn binary(op: Binary, left: Held, right: Held) -> FormulaResult {
    use Binary::*;

    match op {
        Add => finite(left.number()?.plus(right.number()?)),
        Subtract => finite(left.number()?.plus(right.number()?.negated())),
        Multiply => finite(left.number()?.times(right.number()?)),
        Divide => {
            let numerator = left.number()?;
            let denominator = right.number()?;
            if denominator.shown() == 0.0 {
                return Err(FormulaError::DivZero);
            }
            finite(numerator.over(denominator))
        }
        Equal | NotEqual | Less | LessEqual | Greater | GreaterEqual => {
            let ordering = match (&left.value, &right.value) {
                (Value::Text(a), Value::Text(b)) => Some(a.cmp(b)),
                (Value::Text(_), _) | (_, Value::Text(_)) => None,
                _ => {
                    let (left, right) = (left.number()?, right.number()?);
                    left.shown().partial_cmp(&right.shown())
                }
            };
            let result = match op {
                Equal => ordering == Some(Ordering::Equal),
                NotEqual => ordering != Some(Ordering::Equal),
                Less | LessEqual | Greater | GreaterEqual => {
                    let ordering = ordering.ok_or(FormulaError::Value)?;
                    match op {
                        Less => ordering.is_lt(),
                        LessEqual => ordering.is_le(),
                        Greater => ordering.is_gt(),
                        GreaterEqual => ordering.is_ge(),
                        _ => unreachable!(),
                    }
                }
                _ => unreachable!(),
            };
            Ok(result.into())
        }
    }
}

fn call<'a>(
    function: Function,
    args: &[Expr],
    lookup: &impl Fn(Cell) -> Option<&'a Held>,
) -> FormulaResult {
    use Function::*;

    match (function, args) {
        (If, [condition, yes, no @ ..]) if no.len() <= 1 => {
            if eval(condition, lookup)?.truth()? {
                eval(yes, lookup)
            } else {
                no.first()
                    .map_or(Ok(false.into()), |expr| eval(expr, lookup))
            }
        }
        (Abs, [arg]) => {
            let number = eval(arg, lookup)?.number()?;
            Ok(if number.shown() < 0.0 {
                number.negated().into()
            } else {
                number.into()
            })
        }
        (Round, [arg, digits]) => {
            let number = eval(arg, lookup)?.number()?;
            let digits = eval(digits, lookup)?.number()?.shown();
            if !(-308.0..=308.0).contains(&digits) || digits.fract() != 0.0 {
                return Err(FormulaError::Value);
            }
            finite(number.rounded(digits as i32))
        }
        (And | Or, [_, ..]) => {
            let and = matches!(function, And);
            let mut result = and;
            visit_args(args, lookup, |held| {
                let truth = held?.truth()?;
                result = if and {
                    result && truth
                } else {
                    result || truth
                };
                Ok(())
            })?;
            Ok(result.into())
        }
        (CountA, _) => {
            let count = args
                .iter()
                .map(|arg| match arg {
                    Expr::Range(range) => {
                        range.cells().filter(|&cell| lookup(cell).is_some()).count()
                    }
                    Expr::Reference(cell) => usize::from(lookup(*cell).is_some()),
                    _ => 1,
                })
                .sum::<usize>();
            Ok(Number::from(count).into())
        }
        (Concat, _) => {
            let mut text = String::new();
            visit_args(args, lookup, |held| {
                let part = match held?.value {
                    Value::Text(text) => text,
                    other => other.to_string(),
                };
                if part.len() > MAX_CONCAT_BYTES - text.len() {
                    return Err(FormulaError::Value);
                }
                text.push_str(&part);
                Ok(())
            })?;
            Ok(text.into())
        }
        (Sum | Average | Min | Max | Count, _) => aggregate(function, args, lookup),
        _ => Err(FormulaError::Value),
    }
}

fn visit_args<'a>(
    args: &[Expr],
    lookup: &impl Fn(Cell) -> Option<&'a Held>,
    mut step: impl FnMut(FormulaResult) -> Result<(), FormulaError>,
) -> Result<(), FormulaError> {
    for arg in args {
        match arg {
            Expr::Range(range) => {
                for cell in range.cells() {
                    step(reference(cell, lookup))?;
                }
            }
            _ => step(eval(arg, lookup))?,
        }
    }
    Ok(())
}

fn aggregate<'a>(
    function: Function,
    args: &[Expr],
    lookup: &impl Fn(Cell) -> Option<&'a Held>,
) -> FormulaResult {
    let mut count = 0_usize;
    let mut total = Total::ZERO;
    let mut picked: Option<Number> = None;
    visit_args(args, lookup, |held| {
        let held = held?;
        if let (Value::Number(_), Some(number)) = (held.value, held.number) {
            count += 1;
            match function {
                Function::Min if picked.is_none_or(|least| number.shown() < least.shown()) => {
                    picked = Some(number);
                }
                Function::Max if picked.is_none_or(|most| number.shown() > most.shown()) => {
                    picked = Some(number);
                }
                Function::Sum | Function::Average => total.add(number),
                _ => {}
            }
        }
        Ok(())
    })?;
    let count = Number::from(count);
    match function {
        Function::Average if count.shown() == 0.0 => Err(FormulaError::DivZero),
        Function::Average => finite(total.average(count)),
        Function::Count => Ok(count.into()),
        Function::Sum => finite(total.sum()),
        _ => Ok(picked.unwrap_or(Number::ZERO).into()),
    }
}
