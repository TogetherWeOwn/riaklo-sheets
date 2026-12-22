# Testing

## What to test

- **Proof is not a permanent test.** Every fix needs proof in the PR: a repro, a temporary test, a lane smoke, or before/after captures. Zero new tests is a valid outcome for a narrow fix.
- **Keep bar.** Commit a new test only when it catches a realistic regression that types, lint and existing tests miss, and either members would hit it or it guards confirmed saves, revisions, formula results, CSV import and export, or migrations.
- **Leave out:** what types guarantee, trivial logic, mock-call mirrors, exotic edges with harmless outcomes, copy and spacing tweaks, and dev tooling.
- **Extend before you add.** Add a row or assertion to an existing test before writing a new one; test at the lowest layer that fails on `main`.
- **No sleeps.** A test that needs a timeout or a retry to pass is wrong.
- **Formula results.** After a change to `crates/formulas`, run `scripts/formula-agreement.py`. It compares 10,000 generated sheets with LibreOffice Calc. It fails on a difference that nobody has named, and on any number that exact fractions do not give for the typed numbers.
