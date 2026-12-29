use std::cmp::Ordering;
use std::rc::Rc;

use crate::number::{Number, Total};
use crate::parse::{Binary, Expr, Function};
use crate::text::{read, Join, Text};
use crate::values::Values;
use crate::{Cell, FormulaError, Value};

/// What a cell or a step of a formula holds. A number keeps the exact number
/// behind the one that it shows, and long text can refer to other cells.
#[derive(Clone)]
pub(crate) enum Held {
    Blank,
    Number(Number),
    Boolean(bool),
    Text(Text),
    Error(FormulaError),
}

impl From<Number> for Held {
    fn from(number: Number) -> Self {
        Self::Number(number)
    }
}

impl From<bool> for Held {
    fn from(boolean: bool) -> Self {
        Self::Boolean(boolean)
    }
}

impl From<&str> for Held {
    fn from(text: &str) -> Self {
        Self::Text(Text::Whole(text.into()))
    }
}

impl From<FormulaError> for Held {
    fn from(error: FormulaError) -> Self {
        Self::Error(error)
    }
}

impl Held {
    /// An error counts, because it stops the formula that joins it.
    pub(crate) fn adds_text(&self) -> bool {
        match self {
            Self::Blank => false,
            Self::Text(text) => text.len() > 0,
            Self::Number(_) | Self::Boolean(_) | Self::Error(_) => true,
        }
    }

    fn number(&self) -> Result<Number, FormulaError> {
        match self {
            Self::Blank => Ok(Number::ZERO),
            Self::Number(number) => Ok(*number),
            Self::Boolean(boolean) => Ok(Number::from(usize::from(*boolean))),
            Self::Text(_) | Self::Error(_) => Err(FormulaError::Value),
        }
    }

    fn truth(&self) -> Result<bool, FormulaError> {
        Ok(self.number()?.shown() != 0.0)
    }

    pub(crate) fn shown(&self, whole: impl FnOnce(&Text) -> Rc<str>) -> Value {
        match self {
            Self::Blank => Value::Blank,
            Self::Number(number) => Value::Number(number.shown()),
            Self::Boolean(boolean) => Value::Boolean(*boolean),
            Self::Text(text) => Value::Text(whole(text)),
            Self::Error(error) => Value::Error(*error),
        }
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
    input.into()
}

pub(crate) fn evaluate(expr: &Expr, values: &Values) -> Held {
    eval(expr, values).unwrap_or_else(Held::from)
}

fn eval(expr: &Expr, values: &Values) -> FormulaResult {
    match expr {
        Expr::Literal(held) => checked(held).cloned(),
        Expr::Reference(cell) => reference(*cell, values),
        Expr::Range(_) => Err(FormulaError::Value),
        Expr::Negate(inner) => Ok(eval(inner, values)?.number()?.negated().into()),
        Expr::Binary(op, left, right) => {
            binary(*op, eval(left, values)?, eval(right, values)?, values)
        }
        Expr::Call(function, args) => call(*function, args, values),
    }
}

fn reference(cell: Cell, values: &Values) -> FormulaResult {
    values
        .get(cell)
        .map_or(Ok(Held::Blank), |held| Ok(read(cell, checked(held)?)))
}

fn checked(held: &Held) -> Result<&Held, FormulaError> {
    match held {
        Held::Error(error) => Err(*error),
        _ => Ok(held),
    }
}

fn finite(number: Option<Number>) -> FormulaResult {
    number.map(Held::from).ok_or(FormulaError::Value)
}

fn binary(op: Binary, left: Held, right: Held, values: &Values) -> FormulaResult {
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
            let ordering = match (&left, &right) {
                (Held::Text(a), Held::Text(b)) => Some(a.whole(values).cmp(&b.whole(values))),
                (Held::Text(_), _) | (_, Held::Text(_)) => None,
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

fn call(function: Function, args: &[Expr], values: &Values) -> FormulaResult {
    use Function::*;

    match (function, args) {
        (If, [condition, yes, no @ ..]) if no.len() <= 1 => {
            if eval(condition, values)?.truth()? {
                eval(yes, values)
            } else {
                no.first()
                    .map_or(Ok(false.into()), |expr| eval(expr, values))
            }
        }
        (Abs, [arg]) => {
            let number = eval(arg, values)?.number()?;
            Ok(if number.shown() < 0.0 {
                number.negated().into()
            } else {
                number.into()
            })
        }
        (Round, [arg, digits]) => {
            let number = eval(arg, values)?.number()?;
            let digits = eval(digits, values)?.number()?.shown();
            if !(-308.0..=308.0).contains(&digits) || digits.fract() != 0.0 {
                return Err(FormulaError::Value);
            }
            finite(number.rounded(digits as i32))
        }
        (And | Or, [_, ..]) => {
            let and = matches!(function, And);
            let mut result = and;
            visit_args(args, values, |held| {
                let truth = held.truth()?;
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
                    Expr::Range(range) => range
                        .cells()
                        .filter(|&cell| values.get(cell).is_some())
                        .count(),
                    Expr::Reference(cell) => usize::from(values.get(*cell).is_some()),
                    _ => 1,
                })
                .sum::<usize>();
            Ok(Number::from(count).into())
        }
        (Concat, _) => {
            let mut join = Join::default();
            for arg in args {
                match arg {
                    Expr::Range(range) => join.range(*range, values)?,
                    _ => join.value(&eval(arg, values)?)?,
                }
            }
            Ok(Held::Text(join.finish(values)))
        }
        (Sum | Average | Min | Max | Count, _) => aggregate(function, args, values),
        _ => Err(FormulaError::Value),
    }
}

fn visit_args(
    args: &[Expr],
    values: &Values,
    mut step: impl FnMut(&Held) -> Result<(), FormulaError>,
) -> Result<(), FormulaError> {
    for arg in args {
        match arg {
            Expr::Range(range) => {
                for cell in range.cells() {
                    step(values.get(cell).map_or(Ok(&Held::Blank), checked)?)?;
                }
            }
            _ => step(&eval(arg, values)?)?,
        }
    }
    Ok(())
}

fn aggregate(function: Function, args: &[Expr], values: &Values) -> FormulaResult {
    let mut count = 0_usize;
    let mut total = Total::ZERO;
    let mut picked: Option<Number> = None;
    visit_args(args, values, |held| {
        if let Held::Number(number) = held {
            count += 1;
            match function {
                Function::Min if picked.is_none_or(|least| number.shown() < least.shown()) => {
                    picked = Some(*number);
                }
                Function::Max if picked.is_none_or(|most| number.shown() > most.shown()) => {
                    picked = Some(*number);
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
