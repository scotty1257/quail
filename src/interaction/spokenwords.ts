/**
 * Words written short, as they are said: addresses, titles, units and Latin abbreviations. A wrong expansion is worse
 * than a missed one, so anything that could mean two things ("5 in", "Yes, OK") stays as it was written. The rules run
 * on one block of plain text whose code and citations are single private-use characters (spokentext.ts), which no rule
 * here takes for a letter.
 */

// ——— Names ———

const STATES: Record<string, string> = {
  AL: 'Alabama',
  AK: 'Alaska',
  AZ: 'Arizona',
  AR: 'Arkansas',
  CA: 'California',
  CO: 'Colorado',
  CT: 'Connecticut',
  DE: 'Delaware',
  DC: 'D C',
  FL: 'Florida',
  GA: 'Georgia',
  HI: 'Hawaii',
  ID: 'Idaho',
  IL: 'Illinois',
  IN: 'Indiana',
  IA: 'Iowa',
  KS: 'Kansas',
  KY: 'Kentucky',
  LA: 'Louisiana',
  ME: 'Maine',
  MD: 'Maryland',
  MA: 'Massachusetts',
  MI: 'Michigan',
  MN: 'Minnesota',
  MS: 'Mississippi',
  MO: 'Missouri',
  MT: 'Montana',
  NE: 'Nebraska',
  NV: 'Nevada',
  NH: 'New Hampshire',
  NJ: 'New Jersey',
  NM: 'New Mexico',
  NY: 'New York',
  NC: 'North Carolina',
  ND: 'North Dakota',
  OH: 'Ohio',
  OK: 'Oklahoma',
  OR: 'Oregon',
  PA: 'Pennsylvania',
  RI: 'Rhode Island',
  SC: 'South Carolina',
  SD: 'South Dakota',
  TN: 'Tennessee',
  TX: 'Texas',
  UT: 'Utah',
  VT: 'Vermont',
  VA: 'Virginia',
  WA: 'Washington',
  WV: 'West Virginia',
  WI: 'Wisconsin',
  WY: 'Wyoming',
};
const STATE = Object.keys(STATES).join('|');

/** The first two digits of each state's ZIP codes: "Error AL 10234" is no address, as Alabama's begin with 35 or 36. */
const ZIP_STARTS: Record<string, string> = {
  AL: '35 36',
  AK: '99',
  AZ: '85 86',
  AR: '71 72',
  CA: '90 91 92 93 94 95 96',
  CO: '80 81',
  CT: '06',
  DE: '19',
  DC: '20 56',
  FL: '32 33 34',
  GA: '30 31 39',
  HI: '96',
  ID: '83',
  IL: '60 61 62',
  IN: '46 47',
  IA: '50 51 52',
  KS: '66 67',
  KY: '40 41 42',
  LA: '70 71',
  ME: '03 04',
  MD: '20 21',
  MA: '01 02 05',
  MI: '48 49',
  MN: '55 56',
  MS: '38 39',
  MO: '63 64 65',
  MT: '59',
  NE: '68 69',
  NV: '88 89',
  NH: '03',
  NJ: '07 08',
  NM: '87 88',
  NY: '00 06 10 11 12 13 14',
  NC: '27 28',
  ND: '58',
  OH: '43 44 45',
  OK: '73 74',
  OR: '97',
  PA: '15 16 17 18 19',
  RI: '02',
  SC: '29',
  SD: '57',
  TN: '37 38',
  TX: '73 75 76 77 78 79 88',
  UT: '84',
  VT: '05',
  VA: '20 22 23 24',
  WA: '98 99',
  WV: '24 25 26',
  WI: '53 54',
  WY: '82 83',
};

/** Codes that are also words or other abbreviations: after "in Tulsa" too, the clause must end with them. */
const WORDLIKE = new Set(['OK', 'IN', 'OR', 'ME', 'HI', 'ID', 'AR', 'CT', 'GA', 'MD', 'PA']);
/** Codes that also stand after a person's name. */
const DEGREES = new Set(['MD', 'PA']);
/** Codes that need an address or a ZIP code: DE is Germany as often, and "DC" is said as it is written. */
const ONLY_IN_ADDRESS = new Set(['DE', 'DC']);

/** Street types that are hardly ever anything else after a capitalised word. */
const STREETS: Record<string, string> = {
  Rd: 'Road',
  St: 'Street',
  Ave: 'Avenue',
  Blvd: 'Boulevard',
  Ln: 'Lane',
  Pkwy: 'Parkway',
  Hwy: 'Highway',
};
/** Street types read as one only after a house number. */
const HOUSE_STREETS: Record<string, string> = {
  Dr: 'Drive',
  Ct: 'Court',
  Pl: 'Place',
  Sq: 'Square',
  Cir: 'Circle',
  Ter: 'Terrace',
  Trl: 'Trail',
};
/** Street types written out: nothing to expand, but they make the number before them a house number. */
const FULL_STREETS = ['Street', 'Road', 'Avenue', 'Boulevard', 'Lane', 'Parkway', 'Highway'];
/** The same, for words that often are something else ("150 Supreme Court cases"). */
const FULL_LOOSE = ['Drive', 'Court', 'Place', 'Square', 'Circle', 'Terrace', 'Trail', 'Way'];

/** Saints that places are named after: "St." before one of these is never a street. */
const SAINTS = new Set(
  (
    'Albans Andrew Andrews Ann Anne Anthony Augustine Barts Bernard Catharines Catherine Charles Clair Cloud Croix ' +
    'David Elizabeth Francis Gallen George Helena Helens Ives James Jean John Johns Joseph Jude Kitts Lawrence Louis ' +
    'Lucia Lucie Luke Maarten Mark Martin Mary Matthew Michael Moritz Nicholas Pancras Patrick Paul Peter Peters ' +
    'Petersburg Regis Stephen Thomas Tropez Vincent'
  ).split(' '),
);

/** Words that begin a sentence, so the period before one ended the last. */
const STARTERS = new Set(
  (
    'A An And Are As At But By Call Can Do For From He Here How If In Is It Its My No Now On Or Our She So That The ' +
    'Their Then There These They This Those To Turn Was We What When Where Who Why Yes You Your'
  ).split(' '),
);

/** The last word of schools whose teams are written short: "Ohio St. beat Michigan" is Ohio State. */
const TEAMS = new Set(
  (
    'Alabama Appalachian Arizona Arkansas Ball Boise Carolina Colorado Dakota Diego Florida Fresno Idaho Illinois ' +
    'Indiana Iowa Jose Kansas Kent Louisiana Michigan Mississippi Missouri Montana Ohio Oklahoma Oregon Penn ' +
    'Tennessee Texas Utah Weber Wichita'
  ).split(' '),
);

// ——— Numbers ———

const ONES = (
  'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen ' +
  'eighteen nineteen'
).split(' ');
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];

/** 1 to 99 in words. */
function below100(n: number): string {
  if (n < 20) return ONES[n];
  return n % 10 ? `${TENS[Math.floor(n / 10)]}-${ONES[n % 10]}` : TENS[n / 10];
}

const digits = (s: string) => [...s].map((d) => ONES[Number(d)]).join(' ');

/** A house number as it is said: 240 is "two forty", 1005 "ten oh five", and five digits are said one by one. */
export function houseNumber(written: string): string {
  const n = Number(written);
  if (written.length > 4) return digits(written);
  if (n < 100) return below100(n);
  if (n % 1000 === 0) return `${ONES[n / 1000]} thousand`;
  const rest = n % 100;
  const hundreds = below100(Math.floor(n / 100));
  if (rest === 0) return `${hundreds} hundred`;
  return `${hundreds} ${rest < 10 ? `oh ${ONES[rest]}` : below100(rest)}`;
}

// ——— Addresses ———

/** Stands before the street type of an address that was recognised, for the state after it; taken out at the end. */
const IN_ADDRESS = '\uFFFE';

/** "Providence, RI" or "RI 02903" after a street: the address goes on. */
const ADDRESS_GOES_ON = new RegExp(
  `^,?\\s+(?:(?:(?:St\\.?|[A-Z][a-z]+)\\s+){0,2}[A-Z][a-z]+,?\\s+(?:${STATE})\\b|(?:${STATE}),?\\s+\\d{5}\\b)`,
);
/** What follows a period that ended its sentence, when the period was an abbreviation's too. */
const ENDS_SENTENCE = /^["')\]”’]*(?:$|\s+[A-Z])/;
const firstWord = (after: string) => /^\s+([A-Z][a-z]*)/.exec(after)?.[1];

/**
 * What follows a street's abbreviation once it is a word: a comma when the address goes on, its period when that
 * ended the sentence, else nothing.
 */
function streetEnd(period: string, after: string): string {
  if (/^\s/.test(after) && ADDRESS_GOES_ON.test(after)) return ',';
  return period && ENDS_SENTENCE.test(after) ? '.' : '';
}

/** Whether what follows "5 Elm Dr" leaves it a street: not a name, as in "5 Visits To Dr. Lee". */
function endsHouseStreet(after: string): boolean {
  const word = firstWord(after);
  return (
    !word || STARTERS.has(word) || ADDRESS_GOES_ON.test(after) || /^\s+(?:Apt|Suite|Unit|[NS]?[EW]|[NS])\b/.test(after)
  );
}

/** Whether a number before a street type written out is a house number, by what follows the type. */
function endsFullStreet(type: string, after: string): boolean {
  if (ADDRESS_GOES_ON.test(after)) return true;
  if (FULL_LOOSE.includes(type)) return /^,\s+[A-Z\d]/.test(after);
  return /^(?:$|[,.;:!?)\uF000-\uF8FF]|\s+(?:in|is|at|near|on|and|or|has|was|closes|opens|[NS]?[EW]|[NS])\b)/.test(
    after,
  );
}

const YEAR = /^(?:19|20)\d\d$/;
const BEFORE_YEAR = /\b(?:in|since|by|during|until|before|after|from|of|early|late|mid|the)\s+$/i;

const HOUSE = new RegExp(
  `(?<![\\w.,:/#$€£-])([1-9]\\d{0,4})([A-Z]?) ` +
    `((?:(?:(?:St|Dr|Mt|Jr|[NSEW]{1,2})\\.|[A-Z][\\w'’-]*|\\d{1,3}(?:st|nd|rd|th)) ){1,4}?)` +
    `(${[...Object.keys(STREETS), ...Object.keys(HOUSE_STREETS), ...FULL_STREETS, ...FULL_LOOSE].join('|')})` +
    `(?![\\w-]|\\.\\w)(\\.?)`,
  'g',
);

/** How far past a match the rules look, so that a long answer is not copied for each one. */
const AHEAD = 80;

/** A house number and its street: "240 Road Name Rd" is "two forty Road Name Road". */
function houses(text: string): string {
  return text.replace(HOUSE, (all, number, letter, name, type, period, at: number) => {
    const end = at + all.length;
    const after = text.slice(end, end + AHEAD);
    if (type === 'St' && /(?:\bNo\.?|\branked|\bseed(?:ed)?) $/i.test(text.slice(Math.max(0, at - 10), at))) return all;
    if (YEAR.test(number) && BEFORE_YEAR.test(text.slice(Math.max(0, at - 12), at))) return all;
    const spoken = houseNumber(number);
    // A capital after a full stop, or the sentence would look like the rest of the last one.
    const isFirst = /[.!?]["')\]”’]* $/.test(text.slice(Math.max(0, at - 5), at));
    const said = `${isFirst ? capitalised(spoken) : spoken}${letter && ` ${letter}`} ${name}`;
    const word = STREETS[type] ?? HOUSE_STREETS[type];
    if (!word) return endsFullStreet(type, period + after) ? `${said}${IN_ADDRESS}${type}${period}` : all;
    if (type === 'St' && SAINTS.has(firstWord(after) ?? '') && !ADDRESS_GOES_ON.test(after)) return all;
    if (type in HOUSE_STREETS && !endsHouseStreet(after)) return all;
    return said + IN_ADDRESS + word + streetEnd(period, after);
  });
}

const STREET = new RegExp(
  `(?<![\\w./-])([A-Z][\\w'’]*|\\d{1,3}(?:st|nd|rd|th)) (${Object.keys(STREETS).join('|')})(?![\\w-]|\\.\\w)(\\.?)`,
  'g',
);

/** "on Oak St", "the corner of North Main St": a street by the word before its name. */
const ON_STREET =
  /\b(?:on|along|off|down|up|across|onto|corner of|intersection of|(?:St|Rd|Ave|Blvd)\.? (?:&|and)|at|to|from|near|between|toward|towards|via|of) (?:the )?(?:[A-Z][\w'’]* ){0,2}$/i;
/** The same, where a team can't be: teams are "at Ohio St." and "lose to Ohio St.". */
const SURELY_ON_STREET =
  /\b(?:on|along|off|down|up|across|onto|corner of|intersection of) (?:the )?(?:[A-Z][\w'’]* ){0,2}$/i;

/** What follows the first of two streets that cross: " & Dorrance St". */
const CROSSES = /^ (?:&|and) (?:[A-Z\d][\w'’]* ){1,3}(St|Rd|Ave|Blvd|Ln|Pkwy|Hwy)\b/;

/**
 * A street without a house number. "St" is one only after a word like "on", as it is also a saint or a school's
 * "State"; what could be either is left alone.
 */
function streets(text: string): string {
  return text.replace(STREET, (all, name, type, period, at: number) => {
    const end = at + all.length;
    const after = text.slice(end, end + AHEAD);
    const next = firstWord(after);
    if (STARTERS.has(name)) return all;
    if (type === 'St') {
      const before = text.slice(Math.max(0, at - 50), at);
      if (SAINTS.has(next ?? '')) return all;
      const crossing = CROSSES.exec(after)?.[1];
      // Two that are both "St." may be two teams.
      if (TEAMS.has(name) && !SURELY_ON_STREET.test(before) && (!crossing || crossing === 'St')) {
        const isLast = period && (/^["')\]”’]*$/.test(after) || STARTERS.has(next ?? ''));
        return `${name} State${isLast ? '.' : ''}`;
      }
      if (!crossing && !ON_STREET.test(before)) return all;
    }
    if (next && !ADDRESS_GOES_ON.test(after) && !(period && (type !== 'St' || STARTERS.has(next)))) return all;
    return `${name} ${IN_ADDRESS}${STREETS[type]}${streetEnd(period, after)}`;
  });
}

/** "St. Louis" and "Dr. Lee". A name that no list knows is a saint's unless a street could end there. */
function titles(text: string): string {
  return text.replace(/(?<![\w./-])(St|Dr)\.? (?=([A-Z][a-z]*))/g, (all, title, name, at: number) => {
    if (STARTERS.has(name)) return all;
    if (title === 'Dr') return 'Doctor ';
    const before = /(\w+) $/.exec(text.slice(Math.max(0, at - 30), at))?.[1] ?? '';
    return SAINTS.has(name) || !/^[A-Z\d]/.test(before) ? 'Saint ' : all;
  });
}

const NAME = "[A-Z][a-z'’]+(?: [A-Z][a-z'’]+){0,3}";

/** Text that ends in an address: a street, then perhaps a flat and places, up to where the state goes. */
const AFTER_STREET = new RegExp(
  `${IN_ADDRESS}[A-Z][a-z]+(?: [NS]?[EW]| [NS])?(?:,? (?:Apt\\.?|Suite|Unit|Floor|#) ?[\\w-]+)?(?:,? ${NAME}){0,2},? *$`,
);
/** How far back the rules look for a street. */
const BEHIND = 100;
const isAfterStreet = (text: string, at: number) => AFTER_STREET.test(text.slice(Math.max(0, at - BEHIND), at));

/** "Providence, " or "New Haven ", which a ZIP code can follow: one word without a comma is too little. */
const PLACE_BEFORE_ZIP = new RegExp(`(?:[A-Z][\\w'’.]*, | ${NAME}, |[A-Z][a-z'’]+ [A-Z][a-z'’]+ )$`);

const STATE_ZIP = new RegExp(`(?<![\\w./-])(${STATE}),?\\s+(\\d{5})(?:-(\\d{4}))?(?![\\w-]|[.,]\\d)`, 'g');

/** A state and its ZIP code, said digit by digit, in an address or after a place. "Error AL 10234" is neither. */
function zips(text: string): string {
  return text.replace(STATE_ZIP, (all, code, zip, plus, at: number) => {
    const isZip = ZIP_STARTS[code].split(' ').includes(zip.slice(0, 2));
    const hasPlace = PLACE_BEFORE_ZIP.test(text.slice(Math.max(0, at - 40), at));
    if (!isAfterStreet(text, at) && !(isZip && hasPlace)) return all;
    return `${STATES[code]}, ${digits(zip)}${plus ? `, ${digits(plus)}` : ''}`;
  });
}

const PLACE_STATE = new RegExp(`(?<![\\w./'’-])(${NAME}), (${STATE})(?![\\w/-]|\\.\\w)`, 'g');
/** "in Providence, RI": the preposition is before the place, or begins the sentence and was taken for part of it. */
const PLACED = /\b(in|near|from|to|at|around|outside|(?:weather|forecast) for) ["'“‘(]?$/i;
const PLACED_FIRST = /^(In|Near|From|To|At|Around|Outside) /;

/** Whether "in place, CODE" names a state, by the preposition and what comes after. */
function isPlaced(code: string, place: string, before: string, after: string): boolean {
  if (ONLY_IN_ADDRESS.has(code)) return false;
  const preposition = (PLACED_FIRST.exec(place) ?? PLACED.exec(before))?.[1].toLowerCase();
  if (!preposition) return false;
  if (WORDLIKE.has(code) && !/^(?:$|[.,;:)!?\uF000-\uF8FF]| to [A-Z])/.test(after)) return false;
  // "a letter to Jane Smith, MD"
  return !(DEGREES.has(code) && / /.test(place) && ['to', 'from', 'at'].includes(preposition));
}

/** A state after a place, in an address or after "in": "in Providence, RI and Austin, TX". */
function states(text: string): string {
  let listEnd = -1;
  return text.replace(PLACE_STATE, (all, place, code, at: number) => {
    const end = at + all.length;
    const isNext = listEnd >= 0 && at - listEnd <= 8 && /^[,;]?(?: (?:and|or))? $/.test(text.slice(listEnd, at));
    const isOne =
      isAfterStreet(text, at + place.length) ||
      isPlaced(code, place, isNext ? 'in ' : text.slice(Math.max(0, at - 20), at), text.slice(end, end + 6));
    listEnd = isOne ? end : -1;
    return isOne ? `${place}, ${STATES[code]}` : all;
  });
}

// ——— Units and Latin ———

/** Units that mean one thing after a number, as one and as several. "m", "in" and "min" can be other words. */
const UNITS: Record<string, [string, string]> = {
  km: ['kilometer', 'kilometers'],
  cm: ['centimeter', 'centimeters'],
  mm: ['millimeter', 'millimeters'],
  kg: ['kilogram', 'kilograms'],
  lb: ['pound', 'pounds'],
  lbs: ['pound', 'pounds'],
  oz: ['ounce', 'ounces'],
  ft: ['foot', 'feet'],
  mi: ['mile', 'miles'],
  mph: ['mile per hour', 'miles per hour'],
  kph: ['kilometer per hour', 'kilometers per hour'],
  'km/h': ['kilometer per hour', 'kilometers per hour'],
  'm/s': ['meter per second', 'meters per second'],
  '°F': ['degree Fahrenheit', 'degrees Fahrenheit'],
  '°C': ['degree Celsius', 'degrees Celsius'],
  '°': ['degree', 'degrees'],
};
const UNIT = new RegExp(
  `(?<![\\w.,$€£])(\\d[\\d,]*(?:\\.\\d+)?) ?(${Object.keys(UNITS)
    .sort((a, b) => b.length - a.length)
    .join('|')})(?![\\w/°²³-]|\\.\\w)(\\.?)`,
  'g',
);

/** Units with a period of their own, which goes unless it ended the sentence too: "8 oz. cream cheese". */
const DOTTED = new Set(['lb', 'lbs', 'oz', 'ft', 'mi']);

const units = (text: string) =>
  text.replace(UNIT, (all, number, unit, period, at: number) => {
    const end = at + all.length;
    const isOwn = DOTTED.has(unit) && !ENDS_SENTENCE.test(text.slice(end, end + AHEAD));
    return `${number} ${UNITS[unit][number === '1' ? 0 : 1]}${isOwn ? '' : period}`;
  });

const capitalised = (said: string) => said[0].toUpperCase() + said.slice(1);

/** `said` with the capital of what was written. */
const likeWritten = (written: string, said: string) => (/^[A-Z]/.test(written) ? capitalised(said) : said);

/** "etc.", with the period kept when it ended the sentence too. */
function etc(text: string): string {
  return text.replace(/(?<![\w./-])etc(?:\.(?![\w/])|(?=[\uF000-\uF8FF]))/g, (all, at: number) => {
    const end = at + all.length;
    return `et cetera${all.endsWith('.') && ENDS_SENTENCE.test(text.slice(end, end + AHEAD)) ? '.' : ''}`;
  });
}

/** Latin abbreviations, which paths (/etc/hosts) and names (VS Code) must not be taken for. */
function latin(text: string): string {
  return text
    .replace(/(?<![\w./-])(e\.g|i\.e)(?:\.(?!\w)|(?![\w.-]))/gi, (_, m: string) =>
      likeWritten(m, m.toLowerCase() === 'e.g' ? 'for example' : 'that is'),
    )
    .replace(/(?<![\w./-])vs(?:\.(?!\w)|(?![\w./-]))/g, 'versus')
    .replace(/(?<![\w./-])(approx)\.(?!\w)/gi, (_, m: string) => likeWritten(m, 'approximately'));
}

/** One block of plain text with its short forms written the way they are said. */
export function expandWords(text: string): string {
  return units(latin(etc(states(zips(titles(streets(houses(text)))))))).replaceAll(IN_ADDRESS, '');
}
