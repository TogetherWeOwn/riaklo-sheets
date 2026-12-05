use crate::{Cell, Formula, FormulaError, Range, Value};

const MAX_FORMULA_BYTES: usize = 16 * 1024;
const MAX_NESTING: usize = 64;
const MAX_TERMS: usize = 256;
const MAX_REFERENCES: usize = 10_000;

pub(crate) enum Expr {
    Literal(Value),
    Reference(Cell),
    Range(Range),
    Negate(Box<Self>),
    Binary(Binary, Box<Self>, Box<Self>),
    Call(Function, Vec<Self>),
}

#[derive(Clone, Copy)]
pub(crate) enum Binary {
    Equal,
    NotEqual,
    Less,
    LessEqual,
    Greater,
    GreaterEqual,
    Add,
    Subtract,
    Multiply,
    Divide,
}

#[derive(Clone, Copy)]
pub(crate) enum Function {
    Sum,
    Average,
    Min,
    Max,
    Count,
    If,
    And,
    Or,
    Round,
    Abs,
    CountA,
    Concat,
}

impl Function {
    fn named(name: &str) -> Option<Self> {
        Some(match name.to_ascii_uppercase().as_str() {
            "SUM" => Self::Sum,
            "AVERAGE" => Self::Average,
            "MIN" => Self::Min,
            "MAX" => Self::Max,
            "COUNT" => Self::Count,
            "IF" => Self::If,
            "AND" => Self::And,
            "OR" => Self::Or,
            "ROUND" => Self::Round,
            "ABS" => Self::Abs,
            "COUNTA" => Self::CountA,
            "CONCAT" => Self::Concat,
            _ => return None,
        })
    }
}

pub(crate) fn formula(
    source: &str,
    address: impl Fn(&str) -> Result<Cell, FormulaError>,
) -> Result<Formula, FormulaError> {
    if source.len() > MAX_FORMULA_BYTES {
        return Err(FormulaError::Value);
    }
    let mut parser = Parser {
        rest: source,
        terms_left: MAX_TERMS,
        address,
    };
    let expression = parser.expression(1, 0)?;
    if !parser.rest.trim().is_empty() {
        return Err(FormulaError::Value);
    }
    let mut dependencies = Vec::new();
    collect_dependencies(&expression, &mut dependencies)?;
    dependencies.sort_unstable();
    dependencies.dedup();
    Ok(Formula {
        expression,
        dependencies,
    })
}

fn collect_dependencies(expr: &Expr, dependencies: &mut Vec<Cell>) -> Result<(), FormulaError> {
    match expr {
        Expr::Reference(cell) => add_dependency(*cell, dependencies)?,
        Expr::Range(range) => {
            for cell in range.cells() {
                add_dependency(cell, dependencies)?;
            }
        }
        Expr::Negate(inner) => collect_dependencies(inner, dependencies)?,
        Expr::Binary(_, left, right) => {
            collect_dependencies(left, dependencies)?;
            collect_dependencies(right, dependencies)?;
        }
        Expr::Call(_, args) => {
            for arg in args {
                collect_dependencies(arg, dependencies)?;
            }
        }
        Expr::Literal(_) => {}
    }
    Ok(())
}

fn add_dependency(cell: Cell, dependencies: &mut Vec<Cell>) -> Result<(), FormulaError> {
    if dependencies.len() == MAX_REFERENCES {
        return Err(FormulaError::Value);
    }
    dependencies.push(cell);
    Ok(())
}

struct Parser<'a, F> {
    rest: &'a str,
    terms_left: usize,
    address: F,
}

impl<'a, F: Fn(&str) -> Result<Cell, FormulaError>> Parser<'a, F> {
    fn expression(&mut self, min_precedence: u8, depth: usize) -> Result<Expr, FormulaError> {
        let mut left = self.primary(depth)?;
        while let Some((token, op, precedence)) = self.operator() {
            if precedence < min_precedence {
                break;
            }
            self.rest = &self.rest[token.len()..];
            let right = self.expression(precedence + 1, depth + 1)?;
            left = Expr::Binary(op, Box::new(left), Box::new(right));
        }
        Ok(left)
    }

    fn operator(&mut self) -> Option<(&'static str, Binary, u8)> {
        self.rest = self.rest.trim_start();
        use Binary::*;
        [
            ("<>", NotEqual, 1),
            ("<=", LessEqual, 1),
            (">=", GreaterEqual, 1),
            ("=", Equal, 1),
            ("<", Less, 1),
            (">", Greater, 1),
            ("+", Add, 2),
            ("-", Subtract, 2),
            ("*", Multiply, 3),
            ("/", Divide, 3),
        ]
        .into_iter()
        .find(|(token, _, _)| self.rest.starts_with(token))
    }

    fn primary(&mut self, depth: usize) -> Result<Expr, FormulaError> {
        if depth == MAX_NESTING || self.terms_left == 0 {
            return Err(FormulaError::Value);
        }
        self.terms_left -= 1;
        if self.consume("+") {
            return Ok(Expr::Binary(
                Binary::Add,
                Box::new(Expr::Literal(Value::Number(0.0))),
                Box::new(self.primary(depth + 1)?),
            ));
        }
        if self.consume("-") {
            return Ok(Expr::Negate(Box::new(self.primary(depth + 1)?)));
        }
        if self.consume("(") {
            let expr = self.expression(1, depth + 1)?;
            self.expect(")")?;
            return Ok(expr);
        }
        if self.consume("\"") {
            return self.text();
        }

        match self.rest.as_bytes().first() {
            Some(b'0'..=b'9' | b'.') => self.number(),
            Some(b'A'..=b'Z' | b'a'..=b'z' | b'_') => self.identifier(depth),
            _ => Err(FormulaError::Value),
        }
    }

    fn text(&mut self) -> Result<Expr, FormulaError> {
        let mut text = String::new();
        loop {
            let (part, rest) = self.rest.split_once('"').ok_or(FormulaError::Value)?;
            text.push_str(part);
            self.rest = rest;
            // A doubled quote inside a string denotes a literal quote.
            if let Some(rest) = rest.strip_prefix('"') {
                text.push('"');
                self.rest = rest;
            } else {
                return Ok(Expr::Literal(Value::Text(text)));
            }
        }
    }

    fn number(&mut self) -> Result<Expr, FormulaError> {
        let start = self.rest;
        self.take_while(|ch| ch.is_ascii_digit());
        if let Some(rest) = self.rest.strip_prefix('.') {
            self.rest = rest;
            self.take_while(|ch| ch.is_ascii_digit());
        }
        if let Some(rest) = self.rest.strip_prefix(['e', 'E']) {
            self.rest = rest.strip_prefix(['+', '-']).unwrap_or(rest);
            self.take_while(|ch| ch.is_ascii_digit());
        }
        let number = start[..start.len() - self.rest.len()]
            .parse::<f64>()
            .map_err(|_| FormulaError::Value)?;
        let value = if number.is_finite() {
            Value::Number(number)
        } else {
            Value::Error(FormulaError::Value)
        };
        Ok(Expr::Literal(value))
    }

    fn identifier(&mut self, depth: usize) -> Result<Expr, FormulaError> {
        let token = self.take_while(identifier_char);
        if self.consume("(") {
            let mut args = Vec::new();
            if !self.consume(")") {
                loop {
                    args.push(self.expression(1, depth + 1)?);
                    if self.consume(")") {
                        break;
                    }
                    self.expect(",")?;
                }
            }
            return Ok(match Function::named(token) {
                Some(function) => Expr::Call(function, args),
                None => Expr::Literal(Value::Error(FormulaError::Name)),
            });
        }
        if self.consume(":") {
            self.rest = self.rest.trim_start();
            let end = self.take_while(identifier_char);
            return Ok(match ((self.address)(token), (self.address)(end)) {
                (Ok(first), Ok(last)) => Expr::Range(Range { first, last }),
                _ => Expr::Literal(Value::Error(FormulaError::Ref)),
            });
        }

        if token.eq_ignore_ascii_case("TRUE") {
            return Ok(Expr::Literal(Value::Boolean(true)));
        }
        if token.eq_ignore_ascii_case("FALSE") {
            return Ok(Expr::Literal(Value::Boolean(false)));
        }

        let digits = token.trim_start_matches(|ch: char| ch.is_ascii_alphabetic());
        if !digits.is_empty() && digits.bytes().all(|byte| byte.is_ascii_digit()) {
            return Ok(match (self.address)(token) {
                Ok(cell) => Expr::Reference(cell),
                Err(error) => Expr::Literal(Value::Error(error)),
            });
        }
        Ok(Expr::Literal(Value::Error(FormulaError::Name)))
    }

    fn consume(&mut self, token: &str) -> bool {
        self.rest = self.rest.trim_start();
        match self.rest.strip_prefix(token) {
            Some(rest) => {
                self.rest = rest;
                true
            }
            None => false,
        }
    }

    fn expect(&mut self, token: &str) -> Result<(), FormulaError> {
        self.consume(token).then_some(()).ok_or(FormulaError::Value)
    }

    fn take_while(&mut self, predicate: impl Fn(char) -> bool) -> &'a str {
        let end = self
            .rest
            .find(|ch| !predicate(ch))
            .unwrap_or(self.rest.len());
        let (token, rest) = self.rest.split_at(end);
        self.rest = rest;
        token
    }
}

fn identifier_char(ch: char) -> bool {
    ch.is_ascii_alphanumeric() || ch == '_'
}
