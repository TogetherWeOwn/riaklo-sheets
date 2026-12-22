#!/usr/bin/env python3
"""Compare crates/formulas with LibreOffice Calc on generated sheets.

Every formula runs in both engines, and so does each of its sub-expressions in a
trace cell. A difference is followed down to the first operation whose inputs agree
and whose result does not, and CAUSES names that operation. The run fails when a
difference has no name, so remove a cause here when the engine changes to match.

Needs LibreOffice Calc and its Python bridge (Ubuntu: libreoffice-calc python3-uno).
Usage: scripts/formula-agreement.py [--seed 1] [--sheets 10000]
"""
import argparse
import collections
import functools
import math
import multiprocessing
import operator
import os
import random
import re
import subprocess
import sys
import tempfile
import time
from decimal import Decimal
from fractions import Fraction

import uno
from com.sun.star.beans import PropertyValue

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ROWS = 6
DATA = "ABCD"
FORMULAS = "EF"
PER_DOCUMENT = 25
PRECEDENCE = {"=": 1, "<>": 1, "<": 1, "<=": 1, ">": 1, ">=": 1, "+": 2, "-": 2, "*": 3, "/": 3}
ARITHMETIC = {"+": operator.add, "-": operator.sub, "*": operator.mul, "/": operator.truediv}
NUMERIC = ["SUM", "AVERAGE", "MIN", "MAX", "COUNT", "COUNTA", "ROUND", "ABS"]
NUMBERS = """0 1 2 3 7 10 100 -1 -5 0.1 0.2 0.3 0.7 1.1 1.005 2.675 -1.005 0.285 1.15 19.99 99.995 2.5 -2.5
0.5 1e3 1.5e+2 .5 5. 1e-7 123456789.12 0.3333333333333333 9007199254740993 1e15 1e16 1e21 1e300 1e308
1.7976931348623157e308 1e-300 4999.995 0.615""".split()
RANGE_FUNCTIONS = {"SUM", "AVERAGE", "MIN", "MAX", "COUNT", "COUNTA", "AND", "OR", "CONCAT"}
TYPED_NUMBERS = NUMBERS + ["+5", "-0", " 7 ", "007", "1e400", "5e-324"]
TEXTS = ["apple", "Apple", "banana", "é", "a b", 'say "hi"', "12", "1e2", "-3", " ", "x,y", "TRUE"]
TYPED_TEXTS = ["apple", "Apple", "banana", "é", "a b", 'say "hi"', "3 apples", "x,y", "nan", "inf",
               "1,000", "$5", "50%", "(5)", "2024-01-02", "'12"]
# Limits need far more cells than a normal sheet, so 1 sheet in 100 gets one of these.
LONG_RANGE = f"A{ROWS + 1}:B{ROWS + 6000}"
OUTSIDE = "A10001"


@functools.cache
def column(index):
    return (column(index // 26 - 1) if index > 25 else "") + chr(65 + index % 26)


# A formula is a tree of tuples: (kind, ...) with child trees after the fixed fields.
class Generator:
    def __init__(self, seed):
        self.random = random.Random(seed)

    def number(self, typed=False):
        r = self.random
        return r.choice([
            lambda: r.choice(TYPED_NUMBERS if typed else NUMBERS),
            lambda: str(r.randint(0, 50)),
            lambda: f"{r.randint(-99999 if typed else 0, 99999) / 100}",
            lambda: repr(r.uniform(-1000 if typed else 0, 1000)),
        ])()

    def reference(self):
        r = self.random
        if r.random() < 0.02:
            return ("ref", r.choice([OUTSIDE, "A0"]))
        return ("ref", r.choice(DATA * 4 + FORMULAS) + str(r.randint(1, ROWS)))

    def range(self):
        r = self.random
        columns, rows = r.choices(DATA, k=2), r.choices(range(1, ROWS + 1), k=2)
        return ("range", f"{columns[0]}{rows[0]}:{columns[1]}{rows[1]}")

    def tree(self, depth, want):
        r = self.random
        if r.random() < 0.1:
            want = r.choice(["number", "boolean", "text"])
        pick = r.random()
        if depth == 0 or pick < 0.15:
            if pick < 0.08 or depth == 0 and r.random() < 0.6:
                return self.reference()
            if want == "number":
                return ("number", self.number().lstrip("-"))
            if want == "boolean":
                return ("boolean", r.choice(["TRUE", "FALSE"]))
            return ("text", r.choice(TEXTS + [""]))
        if pick < 0.20:
            return ("paren", self.tree(depth - 1, want))
        if pick < 0.22:
            return r.choice([
                ("call", "NOPE", self.tree(depth - 1, want)),
                ("name", "total"),
                self.range(),
                ("call", "SUM", self.tree(depth - 1, want), ("missing",)),
                ("call", "ABS", self.tree(depth - 1, want), ("number", "2")),
                ("call", r.choice(NUMERIC + ["AND", "OR", "CONCAT", "IF"])),
            ])
        if pick < 0.25 and want != "text":
            return self.money(want)
        if pick < 0.32:
            branches = [self.tree(depth - 1, want) for _ in range(r.choice([1, 2, 2, 2]))]
            return ("call", "IF", self.tree(depth - 1, "boolean"), *branches)
        if want == "text":
            return ("call", "CONCAT", *self.arguments(depth, r.choice(["text", "number"])))
        if want == "boolean":
            if r.random() < 0.4:
                return ("call", r.choice(["AND", "OR"]), *self.arguments(depth, "boolean"))
            side = r.choice(["number", "number", "text", "boolean"])
            operator = r.choice(["=", "<>", "<", "<=", ">", ">="])
            return ("binary", operator, self.tree(depth - 1, side), self.tree(depth - 1, side))
        if pick < 0.38:
            return (r.choice(["negate", "plus"]), self.tree(depth - 1, want))
        if pick < 0.68:
            return ("binary", r.choice("+-*/"), self.tree(depth - 1, want), self.tree(depth - 1, want))
        name = r.choice(NUMERIC)
        if name == "ABS":
            return ("call", name, self.tree(depth - 1, want))
        if name == "ROUND":
            digits = r.choice(["0", "1", "2", "2", "2", "3", "15", "30", "0.5"])
            digits = ("number", digits) if r.random() < 0.8 else ("negate", ("number", digits))
            return ("call", name, self.tree(depth - 1, want), digits)
        return ("call", name, *self.arguments(depth, want))

    def money(self, want):
        """Decimal amounts whose exact answer is known to a member with a calculator."""
        r = self.random
        first, second = r.randint(1, 20000), r.randint(1, 20000)
        left, right, total = (("number", f"{cents / 100:.2f}")
                              for cents in (first, second, first + second))
        if want == "boolean":
            return ("binary", r.choice(["=", "<>", "<", ">="]), ("binary", "+", left, right), total)
        if r.random() < 0.5:
            return ("binary", "-", ("binary", "+", left, right), total)
        rate = r.choice(["0.5", "0.05", "0.075", "0.35", "1.1", "1.15"])
        return ("call", "ROUND", ("binary", "*", left, ("number", rate)), ("number", "2"))

    def limit(self, cells):
        one = ("number", "1")
        kind = self.random.randrange(4)
        if kind == 0:
            return ("call", "SUM", ("range", LONG_RANGE))
        if kind == 1:
            return functools.reduce(lambda tree, _: ("paren", tree), range(70), one)
        if kind == 2:
            return functools.reduce(lambda tree, _: ("binary", "+", tree, one), range(260), one)
        cells["A1"] = "x" * 4000
        return ("call", "CONCAT", *[("ref", "A1")] * 5)

    def arguments(self, depth, want):
        r = self.random
        return [self.range() if r.random() < 0.5 else self.tree(depth - 1, want)
                for _ in range(r.choice([1, 1, 2, 2, 3]))]

    def sheet(self):
        r = self.random
        cells = {}
        for name in DATA:
            for row in range(1, ROWS + 1):
                pick = r.random()
                if pick < 0.6:
                    cells[f"{name}{row}"] = self.number(typed=True)
                elif pick < 0.72:
                    cells[f"{name}{row}"] = r.choice(TYPED_TEXTS)
                elif pick < 0.78:
                    cells[f"{name}{row}"] = r.choice(["TRUE", "FALSE", "true"])
                elif pick < 0.81:
                    cells[f"{name}{row}"] = self.tree(1, "number")
        for name in FORMULAS:
            for row in range(1, ROWS + 1):
                cells[f"{name}{row}"] = self.tree(r.randint(1, 4), r.choice(["number"] * 3 + ["boolean", "text"]))
        if r.random() < 0.01:
            cells["E1"] = self.limit(cells)
        return cells


LEAVES = {"number", "boolean", "text", "ref", "range", "missing", "name"}


def children(node):
    return [part for part in node[1:] if isinstance(part, tuple)]


def render(node, calc=False):
    kind = node[0]
    if kind == "text":
        return '"' + node[1].replace('"', '""') + '"'
    if kind == "boolean":
        return node[1] + ("()" if calc else "")
    if kind == "missing":
        return ""
    parts = [render(child, calc) for child in children(node)]
    if kind == "paren":
        return f"({parts[0]})"
    if kind in ("negate", "plus"):
        inner = f"({parts[0]})" if node[1][0] == "binary" else parts[0]
        return ("-" if kind == "negate" else "+") + inner
    if kind == "binary":
        for side, child in enumerate(node[2:]):
            if child[0] == "binary" and PRECEDENCE[child[1]] < PRECEDENCE[node[1]] + side:
                parts[side] = f"({parts[side]})"
        return node[1].join(parts)
    if kind == "call":
        return f"{node[1]}({(';' if calc else ',').join(parts)})"
    return node[1]


class Sheet:
    """Cell inputs, plus one trace cell for each sub-expression of each formula."""

    def __init__(self, seed, index):
        self.name = f"{seed}/{index}"
        self.cells = Generator(self.name).sheet()
        self.trees = {address: cell for address, cell in self.cells.items() if isinstance(cell, tuple)}
        self.traces = {}
        used = collections.Counter()
        for address, tree in self.trees.items():
            row = address[1:]
            stack = children(tree)
            while stack:
                node = stack.pop()
                stack += children(node)
                if node[0] not in LEAVES:
                    self.traces[id(node)] = trace = column(8 + used[row]) + row
                    self.cells[trace] = node
                    used[row] += 1
        self.width = 8 + max(used.values(), default=0)

    def input(self, address, calc=False):
        cell = self.cells.get(address, "")
        return "=" + render(cell, calc) if isinstance(cell, tuple) else cell


def evaluate_ours(sheets):
    lines = [f"{index}\t{address}\t{sheet.input(address)}\n"
             for index, sheet in enumerate(sheets) for address in sheet.cells]
    done = subprocess.run([os.path.join(ROOT, "target/release/examples/evaluate_sheets")],
                          input="".join(lines), capture_output=True, text=True, check=True)
    values = [{} for _ in sheets]
    for line in done.stdout.split("\n")[:-1]:
        index, address, kind, value = line.split("\t", 3)
        values[int(index)][address] = (kind, value if kind != "number" else float(value))
    return values


class Calc:
    def __enter__(self):
        self.profile = tempfile.TemporaryDirectory()
        pipe = f"formula-agreement-{os.getpid()}"
        self.process = subprocess.Popen(
            ["soffice", "--headless", "--norestore", f"-env:UserInstallation=file://{self.profile.name}",
             f"--accept=pipe,name={pipe};urp;"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        local = uno.getComponentContext()
        resolver = local.ServiceManager.createInstanceWithContext("com.sun.star.bridge.UnoUrlResolver", local)
        for attempt in range(300):
            try:
                context = resolver.resolve(f"uno:pipe,name={pipe};urp;StarOffice.ComponentContext")
                break
            except Exception:
                if attempt == 299 or self.process.poll() is not None:
                    raise
                time.sleep(0.1)
        self.desktop = context.ServiceManager.createInstanceWithContext("com.sun.star.frame.Desktop", context)
        return self

    def __exit__(self, *_):
        try:
            self.desktop.terminate()
        except Exception:
            pass
        self.process.wait(30)
        self.profile.cleanup()

    def evaluate(self, sheets):
        hidden = PropertyValue("Hidden", 0, True, 0)
        document = self.desktop.loadComponentFromURL("private:factory/scalc", "_blank", 0, (hidden,))
        document.enableAutomaticCalculation(False)
        logical = document.NumberFormats.getStandardFormat(1024, uno.createUnoStruct("com.sun.star.lang.Locale"))
        blocks = []
        for index, sheet in enumerate(sheets):
            document.Sheets.insertNewByName(f"S{index}", index)
            tab = document.Sheets.getByIndex(index)
            block = tab.getCellRangeByPosition(0, 0, sheet.width - 1, ROWS - 1)
            names = [[f"{column(c)}{r + 1}" for c in range(sheet.width)] for r in range(ROWS)]
            block.setFormulaArray(tuple(tuple(sheet.input(a, calc=True) for a in row) for row in names))
            for address, cell in sheet.cells.items():
                if isinstance(cell, str) and cell.upper() in ("TRUE", "FALSE"):
                    tab.getCellRangeByName(address).NumberFormat = logical
            blocks.append((tab, block, names))
        document.calculateAll()
        results = []
        for sheet, (tab, block, names) in zip(sheets, blocks):
            values = {}
            for row, data in zip(names, block.getDataArray()):
                for address, value in zip(row, data):
                    if address not in sheet.cells:
                        continue
                    if isinstance(value, str):
                        values[address] = ("text", value)
                    elif value is None:
                        cell = tab.getCellRangeByName(address)
                        values[address] = ("error", cell.getError())
                    elif value in (0, 1) and tab.getCellRangeByName(address).NumberFormat == logical:
                        values[address] = ("boolean", "TRUE" if value else "FALSE")
                    else:
                        # Calc never shows the sign of a zero.
                        values[address] = ("number", value + 0.0)
            results.append(values)
        document.close(True)
        return results


ERRORS = {"#DIV/0!": 532, "#REF!": 524, "#VALUE!": 519, "#NAME?": 525, "#CYCLE!": 522}
BLANK = ("blank", "")

# Cause: what the engine does, then what Calc does.
CAUSES = {
    # Product choices.
    "blank reference": ("stays blank", "becomes 0"),
    "blank in AND or OR": ("counts as FALSE", "is skipped, #VALUE! when nothing is left"),
    "text in AND or OR": ("#VALUE!", "is skipped"),
    "blank compared with text": ("never equal, #VALUE! for < and >", 'equals ""'),
    "text compared with a number": ("#VALUE! for < and >", "text sorts after numbers"),
    "text order": ("by code point, case-sensitive", "by language, ignoring case"),
    "text used as a number": ("#VALUE!", "converts text that looks like a number"),
    "text argument in a total": ("is skipped", "converts it or returns an error"),
    "boolean in a total": ("is skipped", "counts as 1 or 0"),
    "boolean joined to text": ("TRUE", "1"),
    "number joined to text": ("all digits, never an exponent", "15 digits, exponent when long"),
    "error in COUNT": ("returns the error", "is not counted"),
    "unary plus": ("converts to a number", "changes nothing"),
    "number shown as a boolean": ("a number", "TRUE or FALSE when an input was a boolean"),
    "ROUND to a fractional digit count": ("#VALUE!", "drops the fraction"),
    "range where one value is expected": ("#VALUE!", "picks the cell in the same row or column"),
    "cycle": ("#CYCLE! when the text refers back to the cell", "only when it evaluates that input"),
    "wrong number of arguments": ("#VALUE!, or 0 for an empty total", "Err:508 or Err:511, even in an unused IF branch"),
    "unknown function": ("#NAME? without reading its arguments", "an error in its arguments first, or #NAME? for the whole formula"),
    "empty argument": ("#VALUE!", "reads it as 0 or blank"),
    "result too large": ("#VALUE!", "#NUM!"),
    "two errors in one operation": ("the leftmost error", "the error it meets first"),
    "reference to row 0": ("#REF!", "#NAME?"),
    "reference outside the sheet": ("#REF!", "a larger sheet, so a blank cell"),
    "size limit": ("#VALUE!", "a larger limit"),
    "typed number format": ("keeps 1,000 $5 50% (5) and dates as text", "reads a number"),
    "typed apostrophe": ("keeps it", "drops it and stores text"),
    # Calc is the one that is off.
    "Calc keeps binary noise": ("the decimal answer, 0.3 for 0.1+0.2", "the binary answer, 0.30000000000000004"),
    "Calc drops a small remainder": ("what is left, 0.01 for 10000000000000.01-10000000000000", "0"),
    "Calc rounds the last digit": ("the correctly rounded result", "one unit off in the last digit"),
    "Calc number range": ("keeps 5e-324, and 1e400 as text", "reads 0 and 1.797e308"),
}


def agree(ours, theirs):
    if ours[0] == "error":
        return theirs == ("error", ERRORS[ours[1]])
    return ours == theirs and repr(ours[1]) == repr(theirs[1])


def range_cells(reference):
    first, last = reference.split(":")
    columns, rows = sorted([first[0], last[0]]), sorted([int(first[1:]), int(last[1:])])
    return [f"{chr(c)}{row}" for row in range(rows[0], min(rows[1], ROWS) + 1)
            for c in range(ord(columns[0]), ord(columns[1]) + 1)]


def nodes(tree):
    yield tree
    for child in children(tree):
        yield from nodes(child)


def miscounted(node):
    low, high = {"ABS": (1, 1), "ROUND": (2, 2), "IF": (2, 3)}.get(node[1], (1, 99))
    return node[0] == "call" and not low <= len(node) - 2 <= high


def joined(values, text):
    """Whether text is the engine's own printing of values, one after another."""
    for kind, value in values:
        plain = format(Decimal(repr(value)), "f").removesuffix(".0") if kind == "number" else value
        part, text = text[:len(plain)], text[len(plain):]
        # Rust and Python can print a different last digit for the same number.
        if part != plain and not (
                kind == "number" and re.fullmatch(r"-?\d+(\.\d+)?", part) and float(part) == value):
            return False
    return not text


def exact(numbers):
    """Numbers as the decimals they are written as."""
    return [Fraction(repr(number)) for number in numbers]


def decimal_totals(name, numbers):
    """SUM or AVERAGE as a decimal. An average that does not end divides the rounded total."""
    count = len(numbers) if name == "AVERAGE" else 1
    return float(sum(exact(numbers)) / count), float(sum(exact(numbers))) / count


def total(name, numbers):
    if name == "COUNT":
        return float(len(numbers))
    if name in ("MIN", "MAX"):
        return {"MIN": min, "MAX": max}[name](numbers, default=0.0)
    try:
        return math.fsum(numbers) / (len(numbers) if name == "AVERAGE" else 1)
    except OverflowError:
        return math.inf


class Comparison:
    def __init__(self, sheet, ours, calc):
        self.sheet, self.ours, self.calc = sheet, ours, calc

    def differs(self, address):
        return address in self.sheet.cells and not agree(self.ours[address], self.calc[address])

    def on_cycle(self, start):
        seen, stack = set(), [start]
        while stack:
            for node in nodes(self.sheet.cells[stack.pop()]):
                for address in range_cells(node[1]) if node[0] == "range" else [node[1]] if node[0] == "ref" else []:
                    if address == start:
                        return True
                    if address not in seen and isinstance(self.sheet.cells.get(address), tuple):
                        seen.add(address)
                        stack.append(address)
        return False

    def values(self, node):
        """What the engine passes to an operation for one operand."""
        kind = node[0]
        if kind == "number":
            return [("number", float(node[1]))]
        if kind in ("text", "boolean"):
            return [node]
        if kind == "name":
            return [("error", "#NAME?")]
        addresses = range_cells(node[1]) if kind == "range" else [node[1] if kind == "ref" else self.sheet.traces[id(node)]]
        return [self.ours.get(address, BLANK) for address in addresses]

    def explain(self, address, seen=()):
        """The cause of a difference, and the operation where it starts."""
        node, ours, calc = self.sheet.cells[address], self.ours[address], self.calc[address]
        if isinstance(node, str):
            cause = ("typed apostrophe" if node[0] == "'" else
                     "Calc number range" if ours in (("text", "1e400"), ("number", 5e-324)) else
                     "typed number format" if ours == ("text", node) and calc[0] == "number" else None)
            return cause, f"{node}: {ours[1]!r}, {calc[1]!r}"
        operands = [node] if node[0] in ("ref", "range") else children(node)
        shown = [[value for _, value in self.values(operand)] for operand in operands if operand[0] != "missing"]
        example = f"={render(node)} with {shown}: {ours[1]!r}, {calc[1]!r}"
        invalid = ours == ("error", "#VALUE!")
        if ours == ("error", "#CYCLE!") and self.on_cycle(address):
            return "cycle", example
        if invalid and calc[0] != "error":
            size = sum(part[0] in ("number", "text", "ref") for part in nodes(node))
            depth, inner = 0, node
            while inner[0] == "paren":
                depth, inner = depth + 1, inner[1]
            if ("range", LONG_RANGE) in nodes(node) or size > 256 or depth >= 64 or len(str(calc[1])) > 16384:
                return "size limit", example
        if invalid and any(part[0] == "missing" for part in nodes(node)):
            return "empty argument", example
        if node[0] == "call" and node[1] == "NOPE" or calc == ("error", 525) and any(
                part[:2] == ("call", "NOPE") for part in nodes(node)):
            return "unknown function", example
        if miscounted(node) or calc in (("error", 508), ("error", 511)) and any(map(miscounted, nodes(node))):
            return "wrong number of arguments", example
        if node[0] == "call" and node[1] == "IF" and operands[0][0] != "range":
            (kind, value), = self.values(operands[0])
            if kind in ("number", "boolean", "blank"):
                chosen = value == "TRUE" if kind == "boolean" else bool(value)
                operands = operands[:1] + (operands[1:2] if chosen else operands[2:])
        scalar = node[0] != "call" or node[1] not in RANGE_FUNCTIONS
        for operand in operands:
            if operand[0] == "range" and scalar:
                return "range where one value is expected", example
            if operand[0] == "ref" and operand[1] in (OUTSIDE, "A0"):
                return "reference outside the sheet" if operand[1] == OUTSIDE else "reference to row 0", example
            inputs = (range_cells(operand[1]) if operand[0] == "range" else [operand[1]] if operand[0] == "ref"
                      else [] if operand[0] in LEAVES else [self.sheet.traces[id(operand)]])
            for source in inputs:
                if source in seen:
                    return None, example
                if self.differs(source):
                    return self.explain(source, (*seen, address))
        return self.name(node, operands, ours, calc), example

    def name(self, node, operands, ours, calc):
        """Name an operation whose inputs agree and whose result does not."""
        name = node[1] if node[0] in ("call", "binary") else node[0]
        values = [value for operand in operands for value in self.values(operand)]
        kinds = {kind for kind, _ in values}
        numbers = [value for kind, value in values if kind == "number"]
        invalid = ours == ("error", "#VALUE!")
        both_numbers = ours[0] == calc[0] == "number"
        near = functools.partial(math.isclose, rel_tol=1e-14, abs_tol=1e-15 * sum(map(abs, numbers)))
        if ours[0] == "number" and calc == ("boolean", {0: "FALSE", 1: "TRUE"}.get(ours[1])):
            return "number shown as a boolean"
        if invalid and calc == ("error", 503):
            return "result too large"
        if ours == BLANK and calc == ("number", 0):
            return "blank reference"
        if name in ("AND", "OR"):
            if invalid and "text" in kinds:
                return "text in AND or OR"
            truths = [value == "TRUE" if kind == "boolean" else bool(value) for kind, value in values]
            if "blank" in kinds and ours == ("boolean", str((all if name == "AND" else any)(truths)).upper()):
                return "blank in AND or OR"
        if any(part[0] == "plus" and self.values(part[1]) == [BLANK] for operand in operands for part in nodes(operand)):
            return "unary plus"
        if name == "plus" and kinds & {"text", "boolean", "blank"}:
            return "unary plus"
        if name == "COUNT" and ours[0] == "error" and calc[0] == "number":
            return "error in COUNT"
        if name in ("SUM", "AVERAGE", "MIN", "MAX", "COUNT") and "error" not in kinds:
            expected = total(name, numbers) if numbers or name != "AVERAGE" else None
            if expected is None or ours[0] == "number" and near(ours[1], expected):
                if "text" in kinds:
                    return "text argument in a total"
                if "boolean" in kinds:
                    counted = numbers + [float(value == "TRUE") for kind, value in values if kind == "boolean"]
                    result = float(calc[1] == "TRUE") if calc[0] == "boolean" else calc[1]
                    if near(result, total(name, counted)):
                        return "boolean in a total"
                elif near(calc[1], expected) and (
                        ours[1] == expected or name in ("SUM", "AVERAGE") and ours[1] in decimal_totals(name, numbers)):
                    return "Calc rounds the last digit"
        if name in ARITHMETIC and node[0] == "binary" and both_numbers and kinds <= {"number", "boolean", "blank"}:
            sides = [value if kind == "number" else float(value == "TRUE") for kind, value in values]
            decimal, binary = float(ARITHMETIC[name](*exact(sides))), ARITHMETIC[name](*sides)
            if ours[1] == decimal and calc[1] == binary:
                return "Calc keeps binary noise"
            if name in "+-" and calc[1] == 0 and ours[1] in (decimal, binary) and abs(binary) < abs(sides[0]) * 2**-48:
                return "Calc drops a small remainder"
        if name in PRECEDENCE and node[0] == "binary":
            if PRECEDENCE[name] == 1 and "text" in kinds:
                if kinds == {"text"}:
                    (_, left), (_, right) = values
                    expected = {"=": left == right, "<>": left != right, "<": left < right, "<=": left <= right,
                                ">": left > right, ">=": left >= right}[name]
                    return "text order" if ours == ("boolean", str(expected).upper()) else None
                if invalid or ours == {"=": ("boolean", "FALSE"), "<>": ("boolean", "TRUE")}.get(name):
                    return "blank compared with text" if "blank" in kinds else "text compared with a number"
        if name == "ROUND" and invalid and values[-1][0] == "number" and values[-1][1] % 1:
            return "ROUND to a fractional digit count"
        if name == "ROUND" and len(numbers) == 2:
            if both_numbers and ours[1] == numbers[0] and math.isclose(ours[1], calc[1], rel_tol=1e-14):
                return "Calc rounds the last digit"
        if name == "CONCAT" and ours[0] == calc[0] == "text" and joined(values, ours[1]):
            digits = [("text", str(int(value == "TRUE"))) if kind == "boolean" else (kind, value) for kind, value in values]
            return ("boolean joined to text" if joined(digits, calc[1]) else
                    "number joined to text" if "number" in kinds else None)
        if invalid and "text" in kinds and name in ("negate", "plus", "ABS", "ROUND", "IF", *"+-*/"):
            return "text used as a number"
        if ours[0] == calc[0] == "error" and ("text" in kinds or len({v for k, v in values if k == "error"}) > 1):
            return "two errors in one operation"
        if any(child[0] == "range" and not (part[0] == "call" and part[1] in RANGE_FUNCTIONS)
               for operand in operands for part in nodes(operand) for child in children(part)):
            return "range where one value is expected"
        return None


def compare(names):
    sheets = [Sheet(*name) for name in names]
    found = []
    with Calc() as calc:
        for start in range(0, len(sheets), PER_DOCUMENT):
            batch = sheets[start:start + PER_DOCUMENT]
            for sheet, ours, theirs in zip(batch, evaluate_ours(batch), calc.evaluate(batch)):
                comparison = Comparison(sheet, ours, theirs)
                for address in sheet.trees:
                    if comparison.differs(address):
                        found.append((*comparison.explain(address), f"{sheet.name}!{address}"))
    return sum(len(sheet.trees) for sheet in sheets), found


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--seed", type=int, default=1)
    parser.add_argument("--sheets", type=int, default=10000)
    options = parser.parse_args()
    subprocess.run(["cargo", "build", "-q", "--release", "-p", "sheet-formulas", "--example", "evaluate_sheets"],
                   cwd=ROOT, check=True)
    names = [(options.seed, index) for index in range(options.sheets)]
    workers = min(4, os.cpu_count())
    with multiprocessing.Pool(workers) as pool:
        results = pool.map(compare, [names[start::workers] for start in range(workers)], 1)
    cells = sum(count for count, _ in results)
    differences = [difference for _, found in results for difference in found]
    causes = collections.defaultdict(list)
    for cause, example, where in differences:
        causes[cause].append((len(example), example, where))
    print(f"seed {options.seed}: {options.sheets} sheets, {cells} formula cells, {len(differences)} differ, "
          f"{len(causes.get(None, []))} without a named cause")
    for cause, examples in sorted(causes.items(), key=lambda item: -len(item[1])):
        ours, calc = CAUSES.get(cause, ("", ""))
        print(f"\n{len(examples):6} {cause}. Ours: {ours}. Calc: {calc}." if cause else f"\n{len(examples):6} NO NAME")
        for _, example, where in sorted(examples)[:1 if cause else 20]:
            print(f"       {where} {example}")
    return None in causes


if __name__ == "__main__":
    sys.exit(main())
