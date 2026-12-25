# Testing

## What to test

"Assert what the code's users can observe, so that the test fails when that behavior breaks and keeps passing when only the internals change." ([pstack](https://github.com/backnotprop/pstack/blob/main/skills/principle-test-behavior-not-implementation/SKILL.md))

After a change to `crates/formulas`, run `scripts/formula-agreement.py`. It compares 10,000 generated sheets with LibreOffice Calc. It fails on a difference that nobody has named, and on any number that exact fractions do not give for the typed numbers.
