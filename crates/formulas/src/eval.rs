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

/// A number as the decimal it is written as: `digits` times ten to the `exponent`.
#[derive(Clone, Copy)]
struct Decimal {
    digits: i128,
    exponent: i32,
}

impl Decimal {
    const ZERO: Self = Self {
        digits: 0,
        exponent: 0,
    };

    /// None for a number that is not known to be a decimal. A rounded quotient such
    /// as 1/3 almost always takes 15 digits or more. So do cents on a large amount,
    /// and below 2^46 a double tells any two cents apart.
    fn new(number: f64) -> Option<Self> {
        let text = format!("{number:e}");
        let (digits, exponent) = text.split_once('e')?;
        let places = digits.split_once('.').map_or(0, |(_, places)| places.len());
        let exponent = exponent.parse::<i32>().ok()? - places as i32;
        let cents = exponent >= -2 && number.abs() < 2_f64.powi(46);
        let limit = if cents { 16 } else { 14 };
        (places < limit).then_some(Self {
            digits: digits.replace('.', "").parse().ok()?,
            exponent,
        })
    }

    /// Both digits at the smaller exponent, unless they are too far apart.
    fn aligned(self, other: Self) -> Option<(i128, i128, i32)> {
        let exponent = self.exponent.min(other.exponent);
        let digits = |decimal: Self| {
            let shift = decimal.exponent.abs_diff(exponent);
            10_i128.checked_pow(shift)?.checked_mul(decimal.digits)
        };
        Some((digits(self)?, digits(other)?, exponent))
    }

    fn plus(self, other: Self) -> Option<Self> {
        let (left, right, exponent) = self.aligned(other)?;
        Some(Self {
            digits: left.checked_add(right)?,
            exponent,
        })
    }

    fn times(self, other: Self) -> Self {
        Self {
            digits: self.digits * other.digits,
            exponent: self.exponent + other.exponent,
        }
    }

    /// The quotient when it ends, as 0.57/3 does. One that does not end stays
    /// binary, because 1.1/3*3 is then 1.1 and not 1.0999999999999999.
    fn over(self, other: Self) -> Option<f64> {
        let (left, right, _) = self.aligned(other)?;
        let quotient = left as f64 / right as f64;
        let (product, left, _) = Self::new(quotient)?.times(other).aligned(self)?;
        (product == left).then_some(quotient)
    }

    fn number(self) -> Option<f64> {
        format!("{}e{}", self.digits, self.exponent).parse().ok()
    }
}

fn add(left: f64, right: f64) -> f64 {
    let decimal = || Decimal::new(left)?.plus(Decimal::new(right)?)?.number();
    decimal().unwrap_or(left + right)
}

fn multiply(left: f64, right: f64) -> f64 {
    let decimal = || Decimal::new(left)?.times(Decimal::new(right)?).number();
    decimal().unwrap_or(left * right)
}

fn divide(left: f64, right: f64) -> f64 {
    let decimal = || Decimal::new(left)?.over(Decimal::new(right)?);
    decimal().unwrap_or(left / right)
}

fn binary(op: Binary, left: Value, right: Value) -> FormulaResult {
    use Binary::*;

    match op {
        Add => finite(add(number(&left)?, number(&right)?)),
        Subtract => finite(add(number(&left)?, -number(&right)?)),
        Multiply => finite(multiply(number(&left)?, number(&right)?)),
        Divide => {
            let numerator = number(&left)?;
            let denominator = number(&right)?;
            if denominator == 0.0 {
                return Err(FormulaError::DivZero);
            }
            finite(divide(numerator, denominator))
        }
        Equal | NotEqual | Less | LessEqual | Greater | GreaterEqual => {
            let ordering = match (&left, &right) {
                (Value::Text(a), Value::Text(b)) => Some(a.cmp(b)),
                (Value::Text(_), _) | (_, Value::Text(_)) => None,
                _ => number(&left)?.partial_cmp(&number(&right)?),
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
    let mut decimal = Some(Decimal::ZERO);
    visit_args(args, lookup, |value| {
        if let Value::Number(number) = value? {
            total = match function {
                Function::Min if count > 0.0 => number.min(total),
                Function::Max if count > 0.0 => number.max(total),
                Function::Min | Function::Max => number,
                Function::Sum | Function::Average => {
                    decimal = decimal.and_then(|total| total.plus(Decimal::new(number)?));
                    // Carry what each addition rounds away, so a total that is
                    // not decimal does not drift.
                    let sum: f64 = total + number;
                    lost += if total.abs() >= number.abs() {
                        total - sum + number
                    } else {
                        number - sum + total
                    };
                    sum
                }
                _ => total,
            };
            count += 1.0;
        }
        Ok(())
    })?;
    let sum = decimal.and_then(Decimal::number).unwrap_or(total + lost);
    match function {
        Function::Average if count == 0.0 => Err(FormulaError::DivZero),
        Function::Average => {
            let average = decimal.and_then(|total| total.over(Decimal::new(count)?));
            finite(average.unwrap_or(sum / count))
        }
        Function::Count => Ok(Value::Number(count)),
        Function::Sum => finite(sum),
        _ => finite(total),
    }
}

fn round(number: f64, places: i32) -> FormulaResult {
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
