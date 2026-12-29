/// A finite number: the double that a cell shows, and the exact number behind it.
///
/// A double cannot hold 0.23/7, so seven of those doubles do not add up to 0.23.
#[derive(Clone, Copy)]
pub(crate) struct Number {
    shown: f64,
    exact: Exact,
}

impl Number {
    pub(crate) const ZERO: Self = Self {
        shown: 0.0,
        exact: Exact::ZERO,
    };

    /// The `exact` result of an operation. When that has too many digits to keep, the
    /// result is `double` as it is shown. None when the number is too large.
    fn new(exact: Option<Exact>, double: f64) -> Option<Self> {
        let kept = exact.and_then(Exact::reduced).and_then(|exact| {
            let shown = exact.double()?;
            Some(Self { shown, exact })
        });
        let number = match kept {
            Some(number) => number,
            None => Self {
                shown: double,
                exact: Exact::written(&format!("{double:e}"))?,
            },
        };
        if number.shown == 0.0 {
            return Some(Self::ZERO);
        }
        number.shown.is_finite().then_some(number)
    }

    /// The number that `text` writes. None for other text and for a number that is too large.
    pub(crate) fn written(text: &str) -> Option<Self> {
        let double: f64 = text.parse().ok()?;
        double
            .is_finite()
            .then(|| Self::new(Exact::written(text), double))?
    }

    pub(crate) fn shown(self) -> f64 {
        self.shown
    }

    pub(crate) fn negated(self) -> Self {
        Self {
            shown: 0.0 - self.shown,
            exact: self.exact.negated(),
        }
    }

    pub(crate) fn plus(self, other: Self) -> Option<Self> {
        Self::new(self.exact.plus(other.exact), self.shown + other.shown)
    }

    pub(crate) fn times(self, other: Self) -> Option<Self> {
        Self::new(self.exact.times(other.exact), self.shown * other.shown)
    }

    /// The quotient by a number other than zero.
    pub(crate) fn over(self, other: Self) -> Option<Self> {
        Self::new(self.exact.over(other.exact), self.shown / other.shown)
    }

    /// The nearest number with this many decimal places. A tie goes away from zero.
    pub(crate) fn rounded(self, places: i32) -> Option<Self> {
        Self::new(Some(self.exact.rounded(places)), self.shown)
    }
}

impl From<usize> for Number {
    fn from(count: usize) -> Self {
        Self {
            shown: count as f64,
            exact: Exact {
                digits: count as i128,
                ..Exact::ZERO
            },
        }
    }
}

/// A running total. The doubles count only when the exact total has too many digits to keep.
#[derive(Clone, Copy)]
pub(crate) struct Total {
    exact: Option<Exact>,
    double: f64,
    lost: f64,
}

impl Total {
    pub(crate) const ZERO: Self = Self {
        exact: Some(Exact::ZERO),
        double: 0.0,
        lost: 0.0,
    };

    pub(crate) fn add(&mut self, number: &Number) {
        if let Some(total) = &mut self.exact {
            let alike =
                total.exponent == number.exact.exponent && total.divisor == number.exact.divisor;
            let digits = total.digits.checked_add(number.exact.digits);
            match digits.filter(|_| alike) {
                Some(digits) => total.digits = digits,
                None => self.exact = total.plus(number.exact),
            }
        }
        // Carry what each addition of doubles rounds away, so the total does not drift.
        let (total, number) = (self.double, number.shown);
        self.double += number;
        self.lost += if total.abs() >= number.abs() {
            total - self.double + number
        } else {
            number - self.double + total
        };
    }

    pub(crate) fn sum(self) -> Option<Number> {
        Number::new(self.exact, self.double + self.lost)
    }

    /// The total divided by a count other than zero.
    pub(crate) fn average(self, count: Number) -> Option<Number> {
        let exact = self.exact.and_then(|total| total.over(count.exact));
        Number::new(exact, self.sum()?.shown / count.shown)
    }
}

/// `digits` times ten to the `exponent`, divided by the positive `divisor`.
#[derive(Clone, Copy)]
struct Exact {
    digits: i128,
    exponent: i32,
    divisor: i128,
}

impl Exact {
    const ZERO: Self = Self {
        digits: 0,
        exponent: 0,
        divisor: 1,
    };

    /// The decimal that `number` writes. None when its digits do not fit.
    fn written(number: &str) -> Option<Self> {
        let (significand, exponent) = number.split_once(['e', 'E']).unwrap_or((number, "0"));
        let (whole, places) = significand.split_once('.').unwrap_or((significand, ""));
        Some(Self {
            digits: format!("{whole}{places}").parse().ok()?,
            exponent: i32::try_from(places.len())
                .ok()
                .and_then(|places| exponent.parse::<i32>().ok()?.checked_sub(places))?,
            divisor: 1,
        })
    }

    fn negated(self) -> Self {
        Self {
            digits: -self.digits,
            ..self
        }
    }

    fn plus(self, other: Self) -> Option<Self> {
        if self.digits == 0 {
            return Some(other);
        }
        if other.digits == 0 {
            return Some(self);
        }
        let exponent = self.exponent.min(other.exponent);
        if self.divisor == other.divisor {
            let digits = |term: Self| shifted(term.digits, term.exponent.abs_diff(exponent));
            return Some(Self {
                digits: digits(self)?.checked_add(digits(other)?)?,
                exponent,
                divisor: self.divisor,
            });
        }
        let shared = common_factor(self.divisor, other.divisor);
        let divisor = (self.divisor / shared).checked_mul(other.divisor)?;
        let digits = |term: Self| {
            10_i128
                .checked_pow(term.exponent.abs_diff(exponent))?
                .checked_mul(divisor / term.divisor)?
                .checked_mul(term.digits)
        };
        Some(Self {
            digits: digits(self)?.checked_add(digits(other)?)?,
            exponent,
            divisor,
        })
    }

    fn times(self, other: Self) -> Option<Self> {
        Some(Self {
            digits: self.digits.checked_mul(other.digits)?,
            exponent: self.exponent + other.exponent,
            divisor: self.divisor.checked_mul(other.divisor)?,
        })
    }

    fn over(self, other: Self) -> Option<Self> {
        self.times(Self {
            digits: other.divisor * other.digits.signum(),
            exponent: -other.exponent,
            divisor: other.digits.abs(),
        })
    }

    fn rounded(self, places: i32) -> Self {
        let shift = self.exponent + places;
        let mut divisor = self.divisor.unsigned_abs();
        if shift < 0 {
            let scale = 10_u128.checked_pow(shift.unsigned_abs());
            // A divisor that does not fit is more than twice the digits.
            let Some(scaled) = scale.and_then(|scale| divisor.checked_mul(scale)) else {
                return Self::ZERO;
            };
            divisor = scaled;
        }
        let digits = self.digits.unsigned_abs();
        let (mut whole, mut rest) = (digits / divisor, digits % divisor);
        // Long division, because the digits times the power of ten can be too large.
        for _ in 0..shift {
            let tens = whole.checked_mul(10);
            let Some(tens) = tens.filter(|&tens| tens <= i128::MAX.unsigned_abs()) else {
                return self;
            };
            whole = tens;
            let tenth = rest;
            rest = 0;
            for _ in 0..10 {
                rest += tenth;
                if rest >= divisor {
                    rest -= divisor;
                    whole += 1;
                }
            }
        }
        let rounded = whole + u128::from(rest >= divisor - rest);
        i128::try_from(rounded).map_or(self, |digits| Self {
            digits: digits * self.digits.signum(),
            exponent: -places,
            divisor: 1,
        })
    }

    /// The same number in the fewest digits. A quotient that ends becomes a plain decimal.
    fn reduced(self) -> Option<Self> {
        if self.digits == 0 {
            return Some(Self::ZERO);
        }
        // i128::MIN has no opposite, so the digits grow without their sign.
        let mut reduced = Self {
            digits: self.digits.checked_abs()?,
            ..self
        };
        if self.divisor > 1 {
            let shared = common_factor(self.divisor, reduced.digits);
            reduced.digits /= shared;
            reduced.divisor /= shared;
            for (prime, other) in [(2, 5), (5, 2)] {
                while reduced.divisor % prime == 0 {
                    let Some(digits) = reduced.digits.checked_mul(other) else {
                        break;
                    };
                    reduced.digits = digits;
                    reduced.divisor /= prime;
                    reduced.exponent -= 1;
                }
            }
        }
        while reduced.digits % 10 == 0 {
            reduced.digits /= 10;
            reduced.exponent += 1;
        }
        reduced.digits *= self.digits.signum();
        Some(reduced)
    }

    /// The nearest double. None for a fraction whose power of ten does not fit.
    fn double(self) -> Option<f64> {
        let scale = 10_i128.checked_pow(self.exponent.unsigned_abs());
        let fraction = if self.exponent < 0 {
            let divisor = scale.and_then(|scale| self.divisor.checked_mul(scale));
            divisor.map(|divisor| (self.digits, divisor))
        } else {
            let digits = scale.and_then(|scale| self.digits.checked_mul(scale));
            digits.map(|digits| (digits, self.divisor))
        };
        let Some((digits, divisor)) = fraction else {
            let decimal = (self.divisor == 1).then(|| format!("{}e{}", self.digits, self.exponent));
            return decimal?.parse().ok();
        };
        let (size, divisor) = (digits.unsigned_abs(), divisor.unsigned_abs());
        if size < 1 << 53 && divisor < 1 << 53 {
            return Some(digits as f64 / divisor as f64);
        }
        let mut quotient = size / divisor;
        let mut rest = size % divisor;
        let mut bits = 0;
        // A double keeps 53 bits. With 64 bits and a last bit for the rest, the
        // conversion below rounds as if it had the whole quotient.
        while rest > 0 && quotient >> 64 == 0 {
            rest *= 2;
            quotient *= 2;
            if rest >= divisor {
                rest -= divisor;
                quotient += 1;
            }
            bits += 1;
        }
        let double = (quotient | u128::from(rest > 0)) as f64 / 2_f64.powi(bits);
        Some(double.copysign(digits as f64))
    }
}

/// `digits` with this many zeros after them. Two numbers of 64 bits multiply faster.
fn shifted(digits: i128, zeros: u32) -> Option<i128> {
    match (i64::try_from(digits), 10_i64.checked_pow(zeros)) {
        (Ok(digits), Some(scale)) => Some(i128::from(digits) * i128::from(scale)),
        _ => 10_i128.checked_pow(zeros)?.checked_mul(digits),
    }
}

fn common_factor(mut left: i128, mut right: i128) -> i128 {
    while left != 0 {
        (left, right) = (right % left, left);
    }
    right
}
