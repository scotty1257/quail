import { describe, expect, it } from 'vitest';
import { VOICE_LIMITS } from '../src/engine/protocol/version';
import type { Source } from '../src/interaction/citations';
import { MAX_CHUNK, speechChunks, spokenLines } from '../src/interaction/spokentext';
import { speakable } from '../src/voice/speakable';

describe('speechChunks: an answer as sentences to speak', () => {
  it('speaks plain prose sentence by sentence', () => {
    expect(speechChunks('It is sunny. Take a hat! Will it rain? No.')).toEqual([
      'It is sunny.',
      'Take a hat!',
      'Will it rain?',
      'No.',
    ]);
  });

  it('drops code blocks, closed or not, and keeps the words around them', () => {
    const md = 'Run this:\n\n```sh\nnpm test\n```\n\nThen look.\n\n~~~\nmore code';
    expect(speechChunks(md)).toEqual(['Run this:', 'Then look.']);
  });

  it('reads a link as its words and leaves out images and bare addresses', () => {
    expect(speechChunks('See [the docs](https://x.dev/a) and ![a cat](cat.png) or https://x.dev now.')).toEqual([
      'See the docs and or now.',
    ]);
  });

  it('takes the markup off: emphasis, inline code, strikes and tags', () => {
    expect(speechChunks('This is **very** _nice_ and `npm run check` is ~~old~~ <b>green</b>.')).toEqual([
      'This is very nice and npm run check is old green.',
    ]);
  });

  it('keeps underscores and stars inside words', () => {
    expect(speechChunks('Set snake_case_name to 2*3*4.')).toEqual(['Set snake_case_name to 2 times 3 times 4.']);
  });

  it('makes each heading and list item a sentence of its own', () => {
    const md = '# Plan\n\n- buy eggs\n- feed the quail!\n1. first step\n> a quote';
    expect(spokenLines(md)).toEqual(['Plan.', 'buy eggs.', 'feed the quail!', 'first step.', 'a quote']);
  });

  it("reads a table's rows as lists and skips its rule", () => {
    const md = '| Day | Rain |\n|---|:--:|\n| Mon | 2 mm |';
    expect(spokenLines(md)).toEqual(['Day, Rain.', 'Mon, 2 millimeters.']);
  });

  it('joins the lines of one paragraph', () => {
    expect(spokenLines('one\ntwo\n\nthree')).toEqual(['one two', 'three']);
  });

  it('cuts a long sentence at commas, each piece within the limit', () => {
    const clause = 'and then the quail walked a little further along the hedge';
    const long = `${Array(8).fill(clause).join(', ')}.`;
    const chunks = speechChunks(long);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(200);
    expect(chunks.join(' ')).toBe(long);
    expect(chunks[0].endsWith(',')).toBe(true);
  });

  it('cuts at spaces when there is no comma, and anywhere as a last resort', () => {
    const words = Array(100).fill('word').join(' ');
    for (const c of speechChunks(words)) expect(c.length).toBeLessThanOrEqual(200);
    const blob = 'x'.repeat(450);
    expect(speechChunks(blob).map((c) => c.length)).toEqual([200, 200, 50]);
  });

  it('says nothing for an answer that is all code', () => {
    expect(speechChunks('```\nls\n```')).toEqual([]);
  });

  it('cuts a long first sentence after its first clause, so the first audio comes sooner', () => {
    const first = 'The quail that lives in the hedge, which is very shy, comes out only at dawn to eat the seeds.';
    expect(speechChunks(`${first} Then it hides.`)).toEqual([
      'The quail that lives in the hedge,',
      'which is very shy, comes out only at dawn to eat the seeds.',
      'Then it hides.',
    ]);
    expect(speechChunks('Yes, that is right and it is exactly what the quail wanted all along today.')).toHaveLength(1);
  });

  it('reads about 2000 characters and says the rest is on screen', () => {
    const sentence = 'This sentence is here to make the answer long enough to stop reading it aloud.';
    const chunks = speechChunks(Array(60).fill(sentence).join(' '));
    expect(chunks.at(-1)).toBe('The rest is on screen.');
    expect(chunks.slice(0, -1).join(' ').length).toBeLessThanOrEqual(2000);
  });
});

describe('speechChunks: where it splits', () => {
  it('splits an answer into sentences, after stripping the markdown', () => {
    expect(speechChunks('## Done\n\nI fixed **the bug**. Tests pass! Want more?')).toEqual([
      'Done.',
      'I fixed the bug.',
      'Tests pass!',
      'Want more?',
    ]);
  });
  it('does not split after abbreviations such as e.g., i.e. and Dr.', () => {
    expect(speechChunks('Use a flag, e.g. --force, to skip it. Ask Dr. Smith, i.e. the owner. Then stop.')).toEqual([
      'Use a flag, for example --force, to skip it.',
      'Ask Doctor Smith, that is the owner.',
      'Then stop.',
    ]);
  });
  it('keeps decimals and version numbers whole', () => {
    expect(speechChunks('Version 3.5 is out. It is 2.5 times faster than v1.2.3 was.')).toEqual([
      'Version 3.5 is out.',
      'It is 2.5 times faster than v1.2.3 was.',
    ]);
  });
  it('splits at an ellipsis only when a new sentence follows', () => {
    expect(speechChunks('Well... maybe not. Wait… Then it worked.')).toEqual([
      'Well... maybe not.',
      'Wait…',
      'Then it worked.',
    ]);
  });
  it('reads each list item as its own chunk', () => {
    expect(speechChunks('Three steps:\n\n- install sox\n- download the model\n1. run quail')).toEqual([
      'Three steps:',
      'install sox.',
      'download the model.',
      'run quail.',
    ]);
  });
  it('makes chunks no longer than the protocol lets a client ask to speak', () => {
    expect(MAX_CHUNK).toBe(VOICE_LIMITS.speechChars);
  });
  it('splits a long sentence at commas and semicolons, each chunk at most 200 characters', () => {
    const clause = 'this clause is about forty characters long';
    const long = `${Array.from({ length: 12 }, () => clause).join(', ')}; ${clause}.`;
    const chunks = speechChunks(long);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(200);
    expect(chunks.join(' ').replace(/\s+/g, ' ')).toBe(long);
  });
  it('splits a long run without punctuation at spaces', () => {
    const chunks = speechChunks(`${'word '.repeat(150)}end.`, { max: 100 });
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(100);
    expect(chunks.join(' ')).toBe(`${'word '.repeat(150)}end.`);
  });
  it('splits a long first sentence at its first clause, so the first audio comes sooner', () => {
    expect(
      speechChunks('I fixed the failing test in the parser; it wanted three more seconds to finish. Then it passed.'),
    ).toEqual([
      'I fixed the failing test in the parser;',
      'it wanted three more seconds to finish.',
      'Then it passed.',
    ]);
  });
  it('leaves a short first sentence, and later ones, whole', () => {
    expect(speechChunks('Yes, done. Later, a long sentence with a comma, several clauses and more words.')).toEqual([
      'Yes, done.',
      'Later, a long sentence with a comma, several clauses and more words.',
    ]);
  });
  it('gives nothing for an answer that is only code', () => {
    expect(speechChunks('')).toEqual([]);
    expect(speechChunks('   \n ')).toEqual([]);
  });
});

/** One line of text as it is heard. */
const heard = (text: string, sources?: readonly Source[]) => spokenLines(text, sources).join(' | ');

const YELP: Source = { title: 'Menu | Yelp', url: 'https://www.yelp.com/biz/cafe' };
const RI: Source = { title: 'Business hours', url: 'https://ri.gov/hours' };
const WIKI: Source = { title: 'Quail - Wikipedia', url: 'https://en.wikipedia.org/wiki/Quail' };

describe('spokenLines: words written short', () => {
  it.each([
    ['240 Road Name Rd, RI 01234', 'two forty Road Name Road, Rhode Island, zero one two three four'],
    ['12 Oak St', 'twelve Oak Street'],
    ['St. Louis', 'Saint Louis'],
    ['5 Elm Dr', 'five Elm Drive'],
    ['Dr. Lee', 'Doctor Lee'],
    ['1005 Main St', 'ten oh five Main Street'],
    ['1200 Main St', 'twelve hundred Main Street'],
    ['Providence, RI 02903-1234', 'Providence, Rhode Island, zero two nine zero three, one two three four'],
    ['5 km', '5 kilometers'],
    ['60 mph', '60 miles per hour'],
    ['72°F', '72 degrees Fahrenheit'],
    ['1 km', '1 kilometer'],
    ['fruit, e.g. figs', 'fruit, for example figs'],
    ['the owner, i.e. you', 'the owner, that is you'],
    ['figs, pears, etc.', 'figs, pears, et cetera.'],
    ['cats vs. dogs', 'cats versus dogs'],
    ['approx. 40', 'approximately 40'],
  ])('reads %s as %s', (written, said) => {
    expect(heard(written)).toBe(said);
  });

  it.each([
    ['305 Main Street, Exeter', 'three oh five Main Street, Exeter'],
    ['300 Oak Ave', 'three hundred Oak Avenue'],
    ['2000 Oak Blvd', 'two thousand Oak Boulevard'],
    ['12345 Oak Ln', 'one two three four five Oak Lane'],
    ['221B Baker St', 'two twenty-one B Baker Street'],
    ['350 5th Ave', 'three fifty 5th Avenue'],
    ['12 St. James St', 'twelve Saint James Street'],
    ['240 Main St Providence, RI 02903', 'two forty Main Street, Providence, Rhode Island, zero two nine zero three'],
    ['240 Main St. Providence, RI', 'two forty Main Street, Providence, Rhode Island'],
    ['240 Main St\nProvidence, RI 02903', 'two forty Main Street, Providence, Rhode Island, zero two nine zero three'],
    ['It is on Oak St.', 'It is on Oak Street.'],
    ['12 Oak St, St. Louis, MO', 'twelve Oak Street, Saint Louis, Missouri'],
    ['They met in Portland, OR.', 'They met in Portland, Oregon.'],
  ])('reads the address in %s', (written, said) => {
    expect(heard(written)).toBe(said);
  });

  it.each([
    '240 people came in 2024.',
    'In 2024 Main Street closed.',
    'OK, tell ME IF it is IN or OUT, OR say HI.',
    'Yes, OK.',
    'Sure, OK. Well, HI.',
    'Choose Windows, OR Linux.',
    'The form wants a Name, ID, and date.',
    'Ask Jane Smith, MD, about it.',
    'The Order ID 12345 is late.',
    'I found 10000 files and 90210 lines.',
    'It is 5 m or 5 in long, no. 5 on the list.',
    'Sing Ave Maria at noon.',
    'Edit src/voice/tts.ts, /etc/hosts and St.txt with read_file.',
    'Version 1.9.6 costs $4.99 at 9:41, or call 401-555-0123.',
    'Open the VS Code window.',
    '150 Supreme Court cases.',
    'The St. and the Dr. are out.',
    'Save 10mm.png and 5km.txt.',
  ])('leaves %s as it is', (text) => {
    expect(heard(text)).toBe(text);
  });

  it('does not take a city for a street', () => {
    expect(heard('10 Restaurants In St. Louis')).toBe('10 Restaurants In Saint Louis');
  });

  it('expands nothing inside code', () => {
    expect(heard('Run `vs. 5 km St. Louis` now.')).toBe('Run vs. 5 km St. Louis now.');
  });

  it('keeps the cells of a table apart', () => {
    expect(spokenLines('| Build | State |\n|---|---|\n| Alpha | OK |')).toEqual(['Build, State.', 'Alpha, OK.']);
  });
});

describe('speechChunks: expansion comes before splitting', () => {
  it('never ends a sentence at a street, and still ends one after it', () => {
    expect(speechChunks('Go to 240 Road Name Rd. in Exeter. It is open.')).toEqual([
      'Go to two forty Road Name Road in Exeter.',
      'It is open.',
    ]);
    expect(speechChunks('Go to 240 Road Name Rd. It is open.')).toEqual([
      'Go to two forty Road Name Road.',
      'It is open.',
    ]);
    expect(speechChunks('We saw figs, pears, etc. Then we left.')).toEqual([
      'We saw figs, pears, et cetera.',
      'Then we left.',
    ]);
  });

  it('starts a sentence at a house number', () => {
    expect(speechChunks('The cafe moved. 240 Main St is the new place.')).toEqual([
      'The cafe moved.',
      'Two forty Main Street is the new place.',
    ]);
  });

  it('keeps every chunk within the limit when words grow', () => {
    for (const c of speechChunks(Array(40).fill('5 km, 1005 Main St, RI 02903').join(', '))) {
      expect(c.length).toBeLessThanOrEqual(MAX_CHUNK);
    }
  });

  it('splits after No. but not in no. 5', () => {
    expect(speechChunks('Rain? No. It is dry. See no. 5 there.')).toEqual([
      'Rain?',
      'No.',
      'It is dry.',
      'See no. 5 there.',
    ]);
  });
});

describe('spokenLines: where an answer comes from', () => {
  it('names the site at the end of the sentence', () => {
    expect(heard('240 Road Name Rd, RI 01234 [1]', [YELP])).toBe(
      'two forty Road Name Road, Rhode Island, zero one two three four, from Yelp',
    );
    expect(heard('It opens at 9 [1]. Then it closes.', [YELP])).toBe('It opens at 9, from Yelp. Then it closes.');
    expect(heard('It opens at 9. [1] Then it closes.', [YELP])).toBe('It opens at 9, from Yelp. Then it closes.');
    expect(heard('It closes at 9 p.m. [1].', [YELP])).toBe('It closes at 9 p.m., from Yelp.');
    expect(heard('It closes at 9 p.m. [1].')).toBe('It closes at 9 p.m.');
    expect(heard('It opens at 9.[1]', [YELP])).toBe('It opens at 9, from Yelp.');
  });

  it('says a host the title does not name as it is said', () => {
    expect(heard('It opens at 9 [1].', [RI])).toBe('It opens at 9, from ri dot gov.');
    expect(heard('Shy [1].', [{ title: 'The New York Times: birds', url: 'https://www.nytimes.com/a' }])).toBe(
      'Shy, from The New York Times.',
    );
  });

  it('joins several sites, ranges included', () => {
    const all = [YELP, RI, WIKI];
    expect(heard('It is shy [1, 3].', all)).toBe('It is shy, from Yelp and Wikipedia.');
    expect(heard('It is shy [1-2].', all)).toBe('It is shy, from Yelp and ri dot gov.');
    expect(heard('It is shy [1][2] [3].', all)).toBe('It is shy, from Yelp, ri dot gov and Wikipedia.');
    expect(heard('The cafe [1] is open [2].', all)).toBe('The cafe is open, from Yelp and ri dot gov.');
  });

  it('says a source once when the next citation is the same', () => {
    expect(heard('It opens at 9 [1]. It closes at 5 [1]. It is shy [3]. It is good [1].', [YELP, RI, WIKI])).toBe(
      'It opens at 9, from Yelp. It closes at 5. It is shy, from Wikipedia. It is good, from Yelp.',
    );
    expect(spokenLines('- opens at 9 [1]\n- closes at 5 [1]', [YELP])).toEqual([
      'opens at 9, from Yelp.',
      'closes at 5.',
    ]);
  });

  it('drops a marker with no known source, and keeps the words in other brackets', () => {
    expect(heard('It opens at 9 [1]. It closes. [2]')).toBe('It opens at 9. It closes.');
    expect(heard('It opens at 9 [7].', [YELP])).toBe('It opens at 9.');
    expect(heard('The [2024] report.', [YELP])).toBe('The 2024 report.');
  });

  it('leaves an index in code alone', () => {
    expect(heard('Read `a[1]` and a[1] first.', [YELP])).toBe('Read a[1] and a[1] first.');
  });

  it('names the site of a numbered link, and the words of any other', () => {
    expect(heard('It opens at 9 [[1]](https://www.ri.gov/a).')).toBe('It opens at 9, from ri dot gov.');
    expect(heard('It opens at 9. [1](https://www.ri.gov/a) It is shy.')).toBe(
      'It opens at 9, from ri dot gov. It is shy.',
    );
    expect(heard('Use `npm ci`[1].', [YELP])).toBe('Use npm ci, from Yelp.');
    expect(heard('See [the page](https://en.wikipedia.org/wiki/Foo_(bar)).')).toBe('See the page.');
  });

  it('skips the list of addresses under an answer', () => {
    expect(heard('It opens at 9 [1].\n\n[1]: https://yelp.com/biz', [YELP])).toBe('It opens at 9, from Yelp.');
  });
});

describe('spokenLines: no mark is left for the voice to name', () => {
  it('drops stray brackets, asterisks, backticks and pipes', () => {
    const said = heard('- [ ] buy **eggs\n- [x] a | b\n\n* *note [sic] and `ls | wc *.ts` and ``x`` 5* `');
    expect(said).not.toMatch(/[[\]*`|](?! \w)|`/);
    expect(said).toContain('buy eggs.');
    expect(said).toContain('note sic and ls wc .ts and x 5');
  });

  it('leaves the text of a notification as it was written', () => {
    expect(speakable('240 Road Name Rd, RI 01234, e.g. 5 km')).toBe('240 Road Name Rd, RI 01234, e.g. 5 km');
  });

  it('stays quick on long and broken text', () => {
    const awkward = [
      '[',
      '*a ',
      '`',
      '<a',
      '[a](',
      '.',
      '1,',
      'Oak ',
      '_a',
      '12 Oak St. ',
      '\n',
      '|-',
      '[1] ',
      'e.g. ',
      '([1] ',
      '[1], ',
      'a * ',
      '](',
      '[a](b ',
      'x[1][2]',
      'on Oak St ',
      'In Oak, RI ',
      '(https://x ',
    ];
    for (const piece of awkward) {
      const began = performance.now();
      spokenLines(piece.repeat(20_000), [YELP]);
      speechChunks(piece.repeat(20_000), { sources: [YELP] });
      expect(performance.now() - began, JSON.stringify(piece)).toBeLessThan(3000);
    }
  }, 60_000);
});

describe('spokenLines: ordinary answers that the rules must not spoil', () => {
  it.each([
    'Warning, CO is toxic.',
    'Bob Smith, PA, will see you.',
    'Error AL 10234 came back.',
    'Part MS 12345 is out of stock.',
    'In short, Java, GA in May.',
    'Trained in Ultrasound, CT and MRI.',
    'Flights to Berlin, DE are cheap.',
    'A note for Bob Smith, PA, is here.',
    'Hand it to Jane Smith, MD, today.',
    'Texas, CA, and NY voted.',
    'Press <Enter', // a tag that never closes
    'If x<y and y>z then x<b and b>c.',
    'A List<String> and a Map<K, V> differ.',
    'Oak St is nice.',
  ])('leaves %s as it is', (text) => {
    expect(heard(text)).toBe(text);
  });

  it.each([
    ['in Providence, RI on Monday', 'in Providence, Rhode Island on Monday'],
    ['Weather for Tulsa, OK: sunny.', 'Weather for Tulsa, Oklahoma: sunny.'],
    ['from Denver, CO to Austin, TX', 'from Denver, Colorado to Austin, Texas'],
    ['in Boston, MA, Austin, TX and Reno, NV', 'in Boston, Massachusetts, Austin, Texas and Reno, Nevada'],
    ['Boise, ID 83702', 'Boise, Idaho, eight three seven zero two'],
    ['New Haven CT 06510', 'New Haven Connecticut, zero six five one zero'],
    ['5 Elm Ct, Wilmington, DE', 'five Elm Court, Wilmington, Delaware'],
    ['12 Oak St, Apt 4, Exeter, RI 02822', 'twelve Oak Street, Apt 4, Exeter, Rhode Island, zero two eight two two'],
  ])('reads the state in %s', (written, said) => {
    expect(heard(written)).toBe(said);
  });

  it.each([
    ['Ohio St. beat Michigan.', 'Ohio State beat Michigan.'],
    ['Kansas St. 21, Iowa St. 14', 'Kansas State 21, Iowa State 14'],
    ['Penn St. won.', 'Penn State won.'],
    ['No. 5 Ohio St. lost to Michigan St.', 'No. 5 Ohio State lost to Michigan State.'],
    ['The shop on Ohio St. is open.', 'The shop on Ohio Street is open.'],
    ['Meet at the corner of North Main St and Elm Rd.', 'Meet at the corner of North Main Street and Elm Road.'],
    ['240 Michigan St', 'two forty Michigan Street'],
  ])('tells a team from a street in %s', (written, said) => {
    expect(heard(written)).toBe(said);
  });

  it.each([
    ['The area is length * width.', 'The area is length times width.'],
    ['It is 2 * x, or rate*time.', 'It is 2 times x, or rate times time.'],
    ['Use `2 * x` and `(a + b) * c`.', 'Use 2 times x and (a + b) times c.'],
    ['That is 2 * 3 * 4.', 'That is 2 times 3 times 4.'],
    ['It is `2**8`.', 'It is 2 to the power of 8.'],
    ['Match `*.ts` and `src/*/a*b.js`.', 'Match .ts and src//a b.js.'],
    ['Run `SELECT * FROM birds`.', 'Run SELECT FROM birds.'],
    ['The price* is 5.', 'The price is 5.'],
  ])('reads the stars in %s', (written, said) => {
    expect(heard(written)).toBe(said);
  });

  it.each([
    ['one<br>two<br/>three', 'one two three'],
    ['Press <Enter> now.', 'Press Enter now.'],
    ['<a href="https://x.dev">The docs</a> and <b>more</b>.', 'The docs and more.'],
  ])('reads the tags in %s', (written, said) => {
    expect(heard(written)).toBe(said);
  });

  it.each([
    ['8 oz. cream cheese, 2 lbs. beef', '8 ounces cream cheese, 2 pounds beef'],
    ['He is 5 ft. tall. It is 10 ft. Then it ends.', 'He is 5 feet tall. It is 10 feet. Then it ends.'],
  ])('takes the period of a unit in %s', (written, said) => {
    expect(heard(written)).toBe(said);
  });
});

describe('spokenLines: citations as answers write them', () => {
  const two = [YELP, RI];
  it.each([
    ['Opens at 9 [1, 3].', 'Opens at 9.'],
    ['Opens at 9 [1-3].', 'Opens at 9.'],
    ['It is open ([1]).', 'It is open.'],
    ['It is open (see [1]).', 'It is open.'],
    ['It is open [1]–[3].', 'It is open.'],
    ['According to [1], it opens at 9.', 'According to a source, it opens at 9.'],
  ])('with no sources reads %s', (written, said) => {
    expect(heard(written)).toBe(said);
  });

  it.each([
    ['Opens at 9 [1, 7].', 'Opens at 9, from Yelp.'],
    ['Opens at 9 [2-5].', 'Opens at 9, from ri dot gov.'],
    ['It is open ([1]).', 'It is open, from Yelp.'],
    ['It is open (see [1]).', 'It is open, from Yelp.'],
    ['It is open (sources: [1], [2]).', 'It is open, from Yelp and ri dot gov.'],
    ['Opens at 9 [1] and [2].', 'Opens at 9, from Yelp and ri dot gov.'],
    ['Opens at 9 [1]–[2].', 'Opens at 9, from Yelp and ri dot gov.'],
    ['According to [1], it opens at 9.', 'According to Yelp, it opens at 9.'],
    ['It may vary. [1] says 9, while [2] says 10.', 'It may vary. Yelp says 9, while ri dot gov says 10.'],
    ['Source: [1]', 'Source: Yelp'],
  ])('with sources reads %s', (written, said) => {
    expect(heard(written, two)).toBe(said);
  });

  it.each(['Sources:', '**References**', '## Sources'])('skips the list under %s at the end', (title) => {
    const list = `${title}\n\n- [1] Yelp - https://yelp.com/a\n- [2] Hours`;
    expect(heard(`Opens at 9 [1].\n\n${list}`, two)).toBe('Opens at 9, from Yelp.');
    expect(heard(`Opens at 9.\n\n${list.replaceAll('- [', '[')}`)).toBe('Opens at 9.');
  });

  it('reads a list that is not of addresses', () => {
    expect(spokenLines('Sources:\n- Milk\n- Eggs')).toEqual(['Sources:', 'Milk.', 'Eggs.']);
  });

  it.each([
    ['News | BBC', 'https://news.bbc.co.uk/a', 'BBC'],
    ['Docs | Foo', 'https://docs.foo.com/a', 'Foo'],
    ['Support - Apple', 'https://support.apple.com/a', 'Apple'],
    ['Blog: How we did it', 'https://blog.cloudflare.com/a', 'blog dot cloudflare dot com'],
    ['Passports - GOV.UK', 'https://www.gov.uk/a', 'GOV.UK'],
  ])('names the site of %s', (title, url, site) => {
    expect(heard('Shy [1].', [{ title, url }])).toBe(`Shy, from ${site}.`);
  });

  it('keeps the indexes of things code is made of', () => {
    const said = 'Read matrix[2][3], items[1] and row[12].';
    expect(heard(said, two)).toBe(said);
    expect(heard('Read `matrix[2][3]`.')).toBe('Read matrix[2][3].');
    expect(heard('It is open[1][2].', two)).toBe('It is open, from Yelp and ri dot gov.');
  });

  it('leaves nothing of an address', () => {
    expect(heard('See https://a.com/x_(y). Then go.')).toBe('See. Then go.');
    expect(heard('See it (https://a.com/x). Then go.')).toBe('See it. Then go.');
    expect(heard('See [the docs](https://x.dev/a')).toBe('See the docs');
  });
});

describe('spokenLines: found by reading a hundred answers', () => {
  it.each([
    ['Open 5–10 p.m. [1]', 'Open 5–10 p.m., from Yelp.'],
    ['| x | y |\n|---|---|\n| 9 | [1] |', 'x, y. | 9, from Yelp.'],
    ['The last is items[-1] here.', 'The last is items -1 here.'],
    ['Meet at Ohio St & 5th Ave.', 'Meet at Ohio Street & 5th Avenue.'],
    ['It is at Fulton St & Dorrance St', 'It is at Fulton Street & Dorrance Street'],
    ['Kansas St. and Iowa St. won.', 'Kansas State and Iowa State won.'],
    ['Drive from Hartford, CT to Albany, NY.', 'Drive from Hartford, Connecticut to Albany, New York.'],
  ])('reads %s', (written, said) => {
    expect(heard(written, [YELP])).toBe(said);
  });

  it('does not end a sentence after Mt., Apt., pp. or P.O.', () => {
    for (const text of ['Mt. Hood is high.', 'It is Apt. 2 there.', 'See pp. 4-7 there.', 'Use P.O. Box 5 there.']) {
      expect(speechChunks(text)).toEqual([text]);
    }
  });
});
