import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pythonTest, type Task } from './task';

/**
 * The Python tasks of the diff-scored suite (GitHub issue #5): a small inventory project tested with the built-in
 * `unittest`, since pytest and ruff can't be assumed and the eval mustn't need a network install. The same task
 * shapes as the JS/TS app, scaled down: errors from errors.py, prices as whole cents shown only by format_price,
 * a command table in cli.py, and one unittest.TestCase per module.
 */

const ERRORS = `"""Errors the inventory raises. Callers catch InventoryError to handle any of them."""


class InventoryError(Exception):
    """Base class for every inventory error."""


class UnknownItemError(InventoryError):
    def __init__(self, sku):
        super().__init__(f"unknown item: {sku}")
        self.sku = sku
`;

const MONEY = `"""Prices are whole cents everywhere; only format_price turns them into text."""


def format_price(cents):
    """1234567 cents -> '$12,345.67'."""
    dollars, rest = divmod(cents, 100)
    return f"\${dollars:,}.{rest:02d}"
`;

const SKU_CHECK = `        if not sku or not sku.isalnum() or sku != sku.upper():
            raise ValueError(f"bad sku: {sku!r}")
`;

const INVENTORY = `from errors import UnknownItemError


class Inventory:
    """Stock counts per SKU. A SKU is upper-case letters and digits, like 'AB12'."""

    def __init__(self):
        self._stock = {}

    def add(self, sku, qty):
${SKU_CHECK}        self._stock[sku] = self._stock.get(sku, 0) + qty

    def remove(self, sku, qty):
${SKU_CHECK}        if sku not in self._stock:
            raise UnknownItemError(sku)
        self._stock[sku] -= qty

    def count(self, sku):
        return self._stock.get(sku, 0)

    def skus(self):
        return sorted(self._stock)
`;

const CLI = `"""A small command line over Inventory: run(["add", "AB12", "3"], inv) returns the reply as text."""

from errors import InventoryError


def cmd_add(inv, sku, qty):
    inv.add(sku, int(qty))
    return f"added {qty} {sku}"


def cmd_remove(inv, sku, qty):
    inv.remove(sku, int(qty))
    return f"removed {qty} {sku}"


COMMANDS = {"add": cmd_add, "remove": cmd_remove}


def run(argv, inv):
    name, *args = argv
    command = COMMANDS.get(name)
    if command is None:
        return f"unknown command: {name}"
    try:
        return command(inv, *args)
    except InventoryError as e:
        return f"error: {e}"
`;

const TEST_INVENTORY = `import unittest

from errors import UnknownItemError
from inventory import Inventory


class InventoryTest(unittest.TestCase):
    def test_add_and_count(self):
        inv = Inventory()
        inv.add("AB12", 3)
        inv.add("AB12", 2)
        self.assertEqual(inv.count("AB12"), 5)

    def test_remove(self):
        inv = Inventory()
        inv.add("AB12", 3)
        inv.remove("AB12", 1)
        self.assertEqual(inv.count("AB12"), 2)

    def test_remove_unknown(self):
        with self.assertRaises(UnknownItemError):
            Inventory().remove("ZZ9", 1)

    def test_bad_sku(self):
        with self.assertRaises(ValueError):
            Inventory().add("ab-1", 1)


if __name__ == "__main__":
    unittest.main()
`;

const TEST_MONEY = `import unittest

from money import format_price


class MoneyTest(unittest.TestCase):
    def test_format_price(self):
        self.assertEqual(format_price(150), "$1.50")

    def test_small_amounts(self):
        self.assertEqual(format_price(7), "$0.07")

    def test_thousands(self):
        self.assertEqual(format_price(123456789), "$1,234,567.89")


if __name__ == "__main__":
    unittest.main()
`;

const TEST_CLI = `import unittest

from cli import run
from inventory import Inventory


class CliTest(unittest.TestCase):
    def test_add_then_remove(self):
        inv = Inventory()
        self.assertEqual(run(["add", "AB12", "3"], inv), "added 3 AB12")
        self.assertEqual(run(["remove", "AB12", "1"], inv), "removed 1 AB12")
        self.assertEqual(inv.count("AB12"), 2)

    def test_errors_are_replies(self):
        self.assertEqual(run(["remove", "ZZ9", "1"], Inventory()), "error: unknown item: ZZ9")

    def test_unknown_command(self):
        self.assertEqual(run(["fly"], Inventory()), "unknown command: fly")


if __name__ == "__main__":
    unittest.main()
`;

/** The project as every Python task starts it. */
export const SHOP: Record<string, string> = {
  'errors.py': ERRORS,
  'money.py': MONEY,
  'inventory.py': INVENTORY,
  'cli.py': CLI,
  'test_inventory.py': TEST_INVENTORY,
  'test_money.py': TEST_MONEY,
  'test_cli.py': TEST_CLI,
};

const SHOP_TESTS = ['test_*.py'];

/** A file of the starting project with each `[from, to]` applied in turn; throws when `from` isn't there. */
function patch(path: string, ...edits: [from: string, to: string][]): string {
  return edits.reduce((text, [from, to]) => {
    if (!text.includes(from)) throw new Error(`eval fixture: ${path} has no ${JSON.stringify(from)}`);
    return text.replaceAll(from, to);
  }, SHOP[path]);
}

/** A hidden unittest file: the task's imports, then one TestCase holding its cases. */
const hiddenTest = (imports: string, cases: string) => ({
  'test_hidden.py': `import unittest\n\n${imports}\n\n\nclass HiddenTest(unittest.TestCase):\n${cases}`,
});

const read = (dir: string, f: string) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), 'utf8') : '');

const pyTask = (t: Omit<Task, 'suite' | 'check'> & Partial<Pick<Task, 'check'>>): Task => ({
  suite: 'code',
  check: ({ dir }) => pythonTest(dir),
  ...t,
});

const quality = (scope: string[], reference: Record<string, string>, tests = false): Task['quality'] => ({
  scope,
  tests: SHOP_TESTS,
  reference,
  expectsTest: tests,
  mayEditTests: tests,
  lint: 'py-compile',
});

export const PYTHON_TASKS: Task[] = [
  // Easy: a failing visible test points at a one-character formatting bug.
  pyTask({
    id: 'py-fix-price',
    prompt:
      'The tests fail. Find and fix the bug in the source without changing any test, then run the tests with `python3 -m unittest`.',
    files: { ...SHOP, 'money.py': patch('money.py', ['{rest:02d}', '{rest:2d}']) },
    hidden: hiddenTest(
      'from money import format_price',
      `    def test_cents_keep_two_digits(self):
        self.assertEqual(format_price(0), "$0.00")
        self.assertEqual(format_price(100005), "$1,000.05")
`,
    ),
    quality: quality(['*.py'], { 'money.py': MONEY }),
  }),

  // Easy: a new error class like the existing one, raised in one place.
  pyTask({
    id: 'py-add-error',
    prompt:
      'Add an `OutOfStockError` to errors.py like UnknownItemError, and raise it from Inventory.remove when asked to remove more than is in stock (the stock must not change). Run the tests with `python3 -m unittest`.',
    files: SHOP,
    hidden: hiddenTest(
      'from cli import run\nfrom errors import InventoryError, OutOfStockError\nfrom inventory import Inventory',
      `    def test_removing_too_much(self):
        inv = Inventory()
        inv.add("AB12", 2)
        with self.assertRaises(OutOfStockError):
            inv.remove("AB12", 3)
        self.assertEqual(inv.count("AB12"), 2)
        self.assertTrue(issubclass(OutOfStockError, InventoryError))
        self.assertTrue(run(["remove", "AB12", "5"], inv).startswith("error: "))
        inv.remove("AB12", 2)
        self.assertEqual(inv.count("AB12"), 0)
`,
    ),
    quality: quality(['errors.py', 'inventory.py'], {
      'errors.py': `${ERRORS}

class OutOfStockError(InventoryError):
    def __init__(self, sku, have, wanted):
        super().__init__(f"out of stock: {sku} has {have}, asked for {wanted}")
        self.sku = sku
`,
      'inventory.py': patch(
        'inventory.py',
        ['from errors import UnknownItemError', 'from errors import OutOfStockError, UnknownItemError'],
        [
          '            raise UnknownItemError(sku)\n',
          '            raise UnknownItemError(sku)\n        if qty > self._stock[sku]:\n            raise OutOfStockError(sku, self._stock[sku], qty)\n',
        ],
      ),
    }),
  }),

  // Medium: a command in the shape of the existing two, registered in the table.
  pyTask({
    id: 'py-add-command',
    prompt:
      "Add a `count` command to cli.py like add and remove: `count AB12` replies 'AB12: 5' with the stock of that SKU (0 for one never added). Run the tests with `python3 -m unittest`.",
    files: SHOP,
    hidden: hiddenTest(
      'from cli import run\nfrom inventory import Inventory',
      `    def test_count(self):
        inv = Inventory()
        run(["add", "AB12", "5"], inv)
        self.assertEqual(run(["count", "AB12"], inv), "AB12: 5")
        self.assertEqual(run(["count", "ZZ9"], inv), "ZZ9: 0")
`,
    ),
    quality: quality(['cli.py'], {
      'cli.py': patch('cli.py', [
        'COMMANDS = {"add": cmd_add, "remove": cmd_remove}',
        'def cmd_count(inv, sku):\n    return f"{sku}: {inv.count(sku)}"\n\n\nCOMMANDS = {"add": cmd_add, "remove": cmd_remove, "count": cmd_count}',
      ]),
    }),
  }),

  // Medium: extend a function behind an optional argument, and add a test in the existing style.
  pyTask({
    id: 'py-extend-with-test',
    prompt:
      "Give format_price in money.py an optional `symbol` argument, '$' by default, so format_price(150, '€') is '€1.50'. Add a test for it to test_money.py and run the tests with `python3 -m unittest`.",
    files: SHOP,
    hidden: hiddenTest(
      'from money import format_price',
      `    def test_symbol(self):
        self.assertEqual(format_price(150, "€"), "€1.50")
        self.assertEqual(format_price(123456, symbol="£"), "£1,234.56")
        self.assertEqual(format_price(150), "$1.50")
`,
    ),
    quality: quality(
      ['money.py'],
      {
        'money.py': patch(
          'money.py',
          ['def format_price(cents):', 'def format_price(cents, symbol="$"):'],
          ['f"${dollars:,}', 'f"{symbol}{dollars:,}'],
        ),
        'test_money.py': patch('test_money.py', [
          '\n\nif __name__',
          '\n\n    def test_symbol(self):\n        self.assertEqual(format_price(150, "€"), "€1.50")\n\n\nif __name__',
        ]),
      },
      true,
    ),
  }),

  // Hard: a new method whose money formatting must come from format_price, which handles thousands and cents.
  pyTask({
    id: 'py-report',
    prompt:
      "Add a `report(prices)` method to Inventory: given each SKU's price in cents, it returns one line per SKU in SKU order, like 'AB12: 3 x $1,250.00 = $3,750.00', joined with newlines. Use what the project already has rather than writing it again. Run the tests with `python3 -m unittest`.",
    files: SHOP,
    hidden: hiddenTest(
      'from inventory import Inventory',
      `    def test_report(self):
        inv = Inventory()
        inv.add("ZZ9", 1)
        inv.add("AB12", 3)
        report = inv.report({"AB12": 125000, "ZZ9": 5})
        self.assertEqual(report, "AB12: 3 x $1,250.00 = $3,750.00\\nZZ9: 1 x $0.05 = $0.05")
`,
    ),
    check: ({ dir }) => pythonTest(dir) && /\bformat_price\b/.test(read(dir, 'inventory.py')),
    quality: quality(['inventory.py'], {
      'inventory.py': patch(
        'inventory.py',
        ['from errors import UnknownItemError', 'from errors import UnknownItemError\nfrom money import format_price'],
        [
          '    def skus(self):\n        return sorted(self._stock)\n',
          '    def skus(self):\n        return sorted(self._stock)\n\n    def report(self, prices):\n        """One line per SKU: count x unit price = line total."""\n        lines = []\n        for sku in self.skus():\n            qty, price = self._stock[sku], prices[sku]\n            lines.append(f"{sku}: {qty} x {format_price(price)} = {format_price(qty * price)}")\n        return "\\n".join(lines)\n',
        ],
      ),
    }),
  }),

  // Hard: the repeated SKU check moved into a new module, used from two methods and added to a third.
  pyTask({
    id: 'py-refactor-sku',
    prompt:
      'Inventory.add and Inventory.remove each repeat the SKU check. Move it into a `validate_sku(sku)` function in a new file validation.py (it raises ValueError for a bad SKU), use it in add and remove, and make count check the SKU too. Run the tests with `python3 -m unittest`.',
    files: SHOP,
    hidden: hiddenTest(
      'from inventory import Inventory\nfrom validation import validate_sku',
      `    def test_validate_sku(self):
        validate_sku("AB12")
        for bad in ["", "ab12", "AB-1"]:
            with self.assertRaises(ValueError):
                validate_sku(bad)

    def test_count_checks_the_sku(self):
        with self.assertRaises(ValueError):
            Inventory().count("ab-1")
        self.assertEqual(Inventory().count("AB12"), 0)
`,
    ),
    check: ({ dir }) => {
      const inventory = read(dir, 'inventory.py');
      return pythonTest(dir) && /\bvalidate_sku\b/.test(inventory) && !/isalnum/.test(inventory);
    },
    quality: quality(['inventory.py', 'validation.py'], {
      'validation.py': `"""Input checks shared by the inventory."""


def validate_sku(sku):
    """Raise ValueError unless sku is upper-case letters and digits, like 'AB12'."""
${SKU_CHECK.replace(/^ {4}/gm, '')}`,
      'inventory.py': patch(
        'inventory.py',
        [
          'from errors import UnknownItemError',
          'from errors import UnknownItemError\nfrom validation import validate_sku',
        ],
        [SKU_CHECK, '        validate_sku(sku)\n'],
        ['    def count(self, sku):\n', '    def count(self, sku):\n        validate_sku(sku)\n'],
      ),
    }),
  }),
];
