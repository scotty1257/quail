"""Money as text. Amounts arrive as float dollars and leave as text like '$1,234.50'."""


def to_cents(amount):
    """Dollars as a whole number of cents, rounded to the nearest cent: 19.999 -> 2000, 0.57 -> 57."""
    return round(amount * 100)


def group(digits):
    """Thousands separated by commas: '1234567' -> '1,234,567'."""
    parts = []
    while len(digits) > 3:
        parts.insert(0, digits[-3:])
        digits = digits[:-3]
    parts.insert(0, digits)
    return ",".join(parts)


def money(amount):
    """1234.5 -> '$1,234.50'; a negative amount gets a leading minus: '-$3.00'."""
    cents = to_cents(amount)
    sign = "-" if cents < 0 else ""
    dollars, rest = divmod(abs(cents), 100)
    return f"{sign}${group(str(dollars))}.{rest:02d}"


def parse_money(text):
    """The cents in text that money() wrote: '$1,234.50' -> 123450."""
    sign = -1 if text.startswith("-") else 1
    return sign * int(text.lstrip("-$").replace(",", "").replace(".", ""))
