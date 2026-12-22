use std::cmp::Ordering;

use crate::parse::{Binary, Expr, Function};
use crate::{Cell, FormulaError, Value};

const MAX_CONCAT_BYTES: usize = 16 * 1024;

type FormulaResult = Result<Value, FormulaError>;

pub(crate) fn literal(input: &str) -> Value {
    let trimmed = input.trim();
    if let Ok(number) = trimmed.parse::<f64>() {
        if number.is_finite() {
            return Value::Number(without_negative_zero(number));
        }
    }
    if trimmed.eq_ignore_ascii_case("TRUE") {
        return Value::Boolean(true);
    }
    if trimmed.eq_ignore_ascii_case("FALSE") {
        return Value::Boolean(false);
    }
    Value::Text(input.to_owned())
}

pub(crate) fn evaluate<'a>(expr: &Expr, lookup: &impl Fn(Cell) -> Option<&'a Value>) -> Value {
    eval(expr, lookup).unwrap_or_else(Value::Error)
}

fn eval<'a>(expr: &Expr, lookup: &impl Fn(Cell) -> Option<&'a Value>) -> FormulaResult {
    match expr {
        Expr::Literal(value) => checked(value.clone()),
        Expr::Reference(cell) => reference(*cell, lookup),
        Expr::Range(_) => Err(FormulaError::Value),
        Expr::Negate(inner) => finite(-number(&eval(inner, lookup)?)?),
        Expr::Binary(op, left, right) => binary(*op, eval(left, lookup)?, eval(right, lookup)?),
        Expr::Call(function, args) => call(*function, args, lookup),
    }
}

fn reference<'a>(cell: Cell, lookup: &impl Fn(Cell) -> Option<&'a Value>) -> FormulaResult {
    checked(lookup(cell).unwrap_or(&Value::Blank).clone())
}

fn checked(value: Value) -> FormulaResult {
    match value {
        Value::Error(error) => Err(error),
        value => Ok(value),
    }
}

fn finite(number: f64) -> FormulaResult {
    if number.is_finite() {
        Ok(Value::Number(without_negative_zero(number)))
    } else {
        Err(FormulaError::Value)
    }
}

fn without_negative_zero(number: f64) -> f64 {
    number + 0.0
}

fn number(value: &Value) -> Result<f64, FormulaError> {
    match value {
        Value::Number(number) => Ok(*number),
        Value::Boolean(boolean) => Ok(f64::from(u8::from(*boolean))),
        Value::Blank => Ok(0.0),
        _ => Err(FormulaError::Value),
    }
}

/// Whether two amounts differ only past 15 significant digits, as 68.18+81.67 and
/// 149.85 do. Whole numbers are exact in a double, so they never count as close.
fn close(left: f64, right: f64) -> bool {
    (left.fract() != 0.0 || right.fract() != 0.0)
        && (left - right).abs() <= left.abs() * 1e-14
        && decimal(left) == decimal(right)
}

fn add(left: f64, right: f64) -> f64 {
    if close(left, -right) {
        0.0
    } else {
        left + right
    }
}

fn binary(op: Binary, left: Value, right: Value) -> FormulaResult {
    use Binary::*;

    match op {
        Add => finite(add(number(&left)?, number(&right)?)),
        Subtract => finite(add(number(&left)?, -number(&right)?)),
        Multiply => finite(number(&left)? * number(&right)?),
        Divide => {
            let numerator = number(&left)?;
            let denominator = number(&right)?;
            if denominator == 0.0 {
                return Err(FormulaError::DivZero);
            }
            finite(numerator / denominator)
        }
        Equal | NotEqual | Less | LessEqual | Greater | GreaterEqual => {
            let ordering = match (&left, &right) {
                (Value::Text(a), Value::Text(b)) => Some(a.cmp(b)),
                (Value::Text(_), _) | (_, Value::Text(_)) => None,
                _ => {
                    let (left, right) = (number(&left)?, number(&right)?);
                    if close(left, right) {
                        Some(Ordering::Equal)
                    } else {
                        left.partial_cmp(&right)
                    }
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
            Ok(Value::Boolean(result))
        }
    }
}

fn call<'a>(
    function: Function,
    args: &[Expr],
    lookup: &impl Fn(Cell) -> Option<&'a Value>,
) -> FormulaResult {
    use Function::*;

    match (function, args) {
        (If, [condition, yes, no @ ..]) if no.len() <= 1 => {
            if number(&eval(condition, lookup)?)? != 0.0 {
                eval(yes, lookup)
            } else {
                no.first()
                    .map_or(Ok(Value::Boolean(false)), |expr| eval(expr, lookup))
            }
        }
        (Abs, [arg]) => finite(number(&eval(arg, lookup)?)?.abs()),
        (Round, [arg, digits]) => {
            let number_to_round = number(&eval(arg, lookup)?)?;
            let digits = number(&eval(digits, lookup)?)?;
            if !(-308.0..=308.0).contains(&digits) || digits.fract() != 0.0 {
                return Err(FormulaError::Value);
            }
            round(number_to_round, digits as i32)
        }
        (And | Or, [_, ..]) => {
            let and = matches!(function, And);
            let mut result = and;
            visit_args(args, lookup, |value| {
                let truth = number(&value?)? != 0.0;
                result = if and {
                    result && truth
                } else {
                    result || truth
                };
                Ok(())
            })?;
            Ok(Value::Boolean(result))
        }
        (CountA, _) => {
            let count: usize = args
                .iter()
                .map(|arg| match arg {
                    Expr::Range(range) => {
                        range.cells().filter(|&cell| lookup(cell).is_some()).count()
                    }
                    Expr::Reference(cell) => usize::from(lookup(*cell).is_some()),
                    _ => 1,
                })
                .sum();
            Ok(Value::Number(count as f64))
        }
        (Concat, _) => {
            let mut text = String::new();
            visit_args(args, lookup, |value| {
                let part = match value? {
                    Value::Text(text) => text,
                    other => other.to_string(),
                };
                if part.len() > MAX_CONCAT_BYTES - text.len() {
                    return Err(FormulaError::Value);
                }
                text.push_str(&part);
                Ok(())
            })?;
            Ok(Value::Text(text))
        }
        (Sum | Average | Min | Max | Count, _) => aggregate(function, args, lookup),
        _ => Err(FormulaError::Value),
    }
}

fn visit_args<'a>(
    args: &[Expr],
    lookup: &impl Fn(Cell) -> Option<&'a Value>,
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
    lookup: &impl Fn(Cell) -> Option<&'a Value>,
) -> FormulaResult {
    let mut count = 0.0;
    let mut total = 0.0;
    let mut lost = 0.0;
    visit_args(args, lookup, |value| {
        if let Value::Number(number) = value? {
            total = match function {
                Function::Min if count > 0.0 => number.min(total),
                Function::Max if count > 0.0 => number.max(total),
                Function::Min | Function::Max => number,
                Function::Sum | Function::Average => {
                    if close(total + lost, -number) {
                        lost = 0.0;
                        0.0
                    } else {
                        // Carry what each addition rounds away, so a total of
                        // decimal amounts does not drift.
                        let sum: f64 = total + number;
                        lost += if total.abs() >= number.abs() {
                            total - sum + number
                        } else {
                            number - sum + total
                        };
                        sum
                    }
                }
                _ => total,
            };
            count += 1.0;
        }
        Ok(())
    })?;
    total += lost;
    match function {
        Function::Average if count == 0.0 => Err(FormulaError::DivZero),
        Function::Average => finite(total / count),
        Function::Count => Ok(Value::Number(count)),
        _ => finite(total),
    }
}

/// The number at 15 significant digits, the most a double always keeps. It turns
/// 176.7*0.35, stored as 61.84499999999999, back into 61.845.
fn decimal(number: f64) -> f64 {
    format!("{number:.14e}").parse().unwrap_or(number)
}

fn round(number: f64, places: i32) -> FormulaResult {
    let keeps_15_digits = number.abs() < 10_f64.powi(15 - places);
    let number = if number.fract() != 0.0 && keeps_15_digits {
        decimal(number)
    } else {
        number
    };
    // Round the decimal significand so values such as 1.005 keep their
    // decimal tie instead of acquiring an error during binary scaling.
    let decimal = format!("{:e}", number.abs());
    let (significand, exponent) = decimal.split_once('e').expect("scientific notation");
    let digits = significand.replace('.', "");
    let exponent: i32 = exponent.parse().expect("scientific exponent");
    let drop = digits.len() as i32 - 1 - exponent - places;
    if drop <= 0 {
        return finite(number);
    }
    if drop > digits.len() as i32 {
        return finite(0.0);
    }
    let significand: u64 = digits.parse().expect("decimal significand");
    let divisor = 10_u64.pow(drop as u32);
    let rounded = (significand + divisor / 2) / divisor;
    if rounded == 0 {
        return finite(0.0);
    }
    let scaled: f64 = format!("{rounded}e{}", -places)
        .parse()
        .map_err(|_| FormulaError::Value)?;
    finite(scaled.copysign(number))
}
