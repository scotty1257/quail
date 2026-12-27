import { describe, expect, it } from 'vitest';
import { latexToUnicode } from '../src/util/latex';

describe('latexToUnicode', () => {
  it('draws Greek letters', () => {
    expect(latexToUnicode('\\alpha + \\beta = \\Gamma')).toBe('α + β = Γ');
    expect(latexToUnicode('\\pi r^2')).toBe('πr²');
    expect(latexToUnicode('\\varepsilon \\vartheta \\Omega')).toBe('ε ϑ Ω');
    expect(latexToUnicode('\\alpha x')).toBe('αx');
  });

  it('draws operators and relations with room around them', () => {
    expect(latexToUnicode('a\\cdot b')).toBe('a · b');
    expect(latexToUnicode('3\\times 4')).toBe('3 × 4');
    expect(latexToUnicode('x \\le y \\ge z \\ne w \\approx v')).toBe('x ≤ y ≥ z ≠ w ≈ v');
    expect(latexToUnicode('x \\to \\infty')).toBe('x → ∞');
    expect(latexToUnicode('p \\Rightarrow q')).toBe('p ⇒ q');
    expect(latexToUnicode('x \\in \\mathbb{R}')).toBe('x ∈ ℝ');
    expect(latexToUnicode('\\pm 1')).toBe('± 1');
  });

  it('draws big operators and calculus', () => {
    expect(latexToUnicode('\\sum_{i=1}^{n} i')).toBe('∑ᵢ₌₁ⁿ i');
    expect(latexToUnicode('\\prod_k a_k')).toBe('∏ₖ aₖ');
    expect(latexToUnicode('\\int_0^1 f(x)\\,dx')).toBe('∫₀¹ f(x) dx');
    expect(latexToUnicode('\\partial f / \\partial x')).toBe('∂f / ∂x');
    expect(latexToUnicode('\\nabla \\cdot F')).toBe('∇ · F');
  });

  it('writes superscripts and subscripts in Unicode when every character has one', () => {
    expect(latexToUnicode('x^2')).toBe('x²');
    expect(latexToUnicode('a_{ij}')).toBe('aᵢⱼ');
    expect(latexToUnicode('x^{n+1}')).toBe('xⁿ⁺¹');
    expect(latexToUnicode('e^{-x}')).toBe('e⁻ˣ');
    expect(latexToUnicode('A^T')).toBe('Aᵀ');
    expect(latexToUnicode('90^\\circ')).toBe('90°');
  });

  it('falls back to ^(…) and _(…) when a character has none', () => {
    expect(latexToUnicode('e^{i\\pi}')).toBe('e^(iπ)');
    expect(latexToUnicode('x_{\\text{new}}')).toBe('x_(new)');
    expect(latexToUnicode('x_{\\max}')).toBe('xₘₐₓ');
    expect(latexToUnicode('2^{q}')).toBe('2^q');
    expect(latexToUnicode('a_{b,c}')).toBe('a_(b,c)');
  });

  it('writes fractions with a slash, in parentheses when a part has more than one term', () => {
    expect(latexToUnicode('\\frac{1}{2}')).toBe('1/2');
    expect(latexToUnicode('\\frac{a+b}{2}')).toBe('(a+b)/2');
    expect(latexToUnicode('\\frac{x}{y - 1}')).toBe('x/(y - 1)');
    expect(latexToUnicode('\\dfrac{\\pi}{4}')).toBe('π/4');
    expect(latexToUnicode('\\frac12')).toBe('1/2');
  });

  it('writes square roots', () => {
    expect(latexToUnicode('\\sqrt{x}')).toBe('√x');
    expect(latexToUnicode('\\sqrt{x+1}')).toBe('√(x+1)');
    expect(latexToUnicode('\\sqrt[3]{8}')).toBe('³√8');
    expect(latexToUnicode('x = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}')).toBe('x = (-b ± √(b² - 4ac))/2a');
  });

  it('unwraps text and font commands, and draws blackboard letters', () => {
    expect(latexToUnicode('\\text{if } x > 0')).toBe('if x > 0');
    expect(latexToUnicode('\\mathrm{d}x')).toBe('dx');
    expect(latexToUnicode('\\mathbf{v}')).toBe('v');
    expect(latexToUnicode('\\mathbb{N} \\subset \\mathbb{Z} \\subset \\mathbb{Q} \\subset \\mathbb{C}')).toBe(
      'ℕ ⊂ ℤ ⊂ ℚ ⊂ ℂ',
    );
    expect(latexToUnicode('\\operatorname{rank}(A)')).toBe('rank(A)');
    expect(latexToUnicode('\\operatorname*{argmax}_x f(x)')).toBe('argmaxₓ f(x)');
    expect(latexToUnicode('\\operatorname* {argmin}_{x \\in S} f')).toBe('argmin_(x ∈ S) f');
  });

  it('drops \\left and \\right, keeping their delimiters', () => {
    expect(latexToUnicode('\\left( \\frac{a}{b} \\right)^2')).toBe('(a/b)²');
    expect(latexToUnicode('\\left. f \\right|_0^1')).toBe('f |₀¹');
    expect(latexToUnicode('\\left\\{ x \\right\\}')).toBe('{x}');
  });

  it('keeps function names apart from what follows', () => {
    expect(latexToUnicode('\\sin x + \\cos y')).toBe('sin x + cos y');
    expect(latexToUnicode('\\lim_{n \\to \\infty} a_n')).toBe('lim_(n → ∞) aₙ');
    expect(latexToUnicode('\\log(x)')).toBe('log(x)');
  });

  it('leaves an unknown command as its name instead of failing', () => {
    expect(latexToUnicode('\\foo{x}')).toBe('foox');
    expect(latexToUnicode('\\unknowncmd + 1')).toBe('unknowncmd + 1');
    expect(() => latexToUnicode('\\frac{a}')).not.toThrow();
    expect(() => latexToUnicode('}{x^')).not.toThrow();
    expect(() => latexToUnicode('\\')).not.toThrow();
  });

  it('writes escaped characters and spacing commands as themselves', () => {
    expect(latexToUnicode('\\{1, 2\\}')).toBe('{1, 2}');
    expect(latexToUnicode('50\\%')).toBe('50%');
    expect(latexToUnicode('a\\quad b')).toBe('a b');
  });

  it('breaks lines at \\\\ and drops alignment marks', () => {
    expect(latexToUnicode('\\begin{aligned} a &= b \\\\ c &= d \\end{aligned}')).toBe('a = b\nc = d');
  });

  it('writes primes and accents', () => {
    expect(latexToUnicode("f'(x)")).toBe('f′(x)');
    expect(latexToUnicode('\\hat{x} + \\bar{y} + \\vec{v}')).toBe('x\u0302 + \u0233 + v\u20d7');
    expect(latexToUnicode('\\overline{AB}')).toBe('A\u0305B\u0305');
    expect(latexToUnicode('a \\not= b')).toBe('a ≠ b');
  });

  it('keeps a fraction apart from what multiplies it or is done to it', () => {
    expect(latexToUnicode('\\frac{a}{b}c')).toBe('(a/b)c');
    expect(latexToUnicode('\\frac{a}{b} c')).toBe('(a/b) c');
    expect(latexToUnicode('\\frac{dy}{dx}y')).toBe('(dy/dx)y');
    expect(latexToUnicode('\\frac{1}{2}mv^2')).toBe('(1/2)mv²');
    expect(latexToUnicode('\\frac{a}{b}^2')).toBe('(a/b)²');
    expect(latexToUnicode('{\\frac{a}{b}}^2')).toBe('(a/b)²');
    expect(latexToUnicode('\\frac{a}{b}!')).toBe('(a/b)!');
    expect(latexToUnicode('\\frac{a}{b}\\frac{c}{d}')).toBe('(a/b)(c/d)');
    expect(latexToUnicode('x\\frac{a}{b}')).toBe('x(a/b)');
    expect(latexToUnicode('\\sin\\frac{x}{2}')).toBe('sin(x/2)');
    expect(latexToUnicode('\\log_2 \\frac{x}{y}')).toBe('log₂ (x/y)');
    expect(latexToUnicode('a / \\frac{b}{c}')).toBe('a / (b/c)');
    expect(latexToUnicode('a \\div \\frac{b}{c}')).toBe('a ÷ (b/c)');
    expect(latexToUnicode('\\frac{1}{n} \\sum_i x_i')).toBe('(1/n) ∑ᵢ xᵢ');
    expect(latexToUnicode('\\left. \\frac{x^2}{2} \\right|_0^1')).toBe('(x²/2) |₀¹');
  });

  it('leaves a fraction bare where nothing touches it', () => {
    expect(latexToUnicode('y = \\frac{a}{b} + c')).toBe('y = a/b + c');
    expect(latexToUnicode('\\frac{a}{b} \\cdot c')).toBe('a/b · c');
    expect(latexToUnicode('(\\frac{a}{b}, -\\frac{c}{d})')).toBe('(a/b, -c/d)');
    expect(latexToUnicode('\\frac{1}{2} \\text{ if } x > 0')).toBe('1/2 if x > 0');
    expect(latexToUnicode('a = \\frac{1}{2} \\quad b = 3')).toBe('a = 1/2 b = 3');
    expect(latexToUnicode('\\lim_{x \\to 0}\\frac{x}{2}')).toBe('lim_(x → 0) x/2');
    expect(latexToUnicode('\\int_1^2\\frac{1}{x}')).toBe('∫₁² 1/x');
    expect(latexToUnicode('\\sum_n^\\infty\\frac{1}{n}')).toBe('∑ₙ^∞ 1/n');
  });

  it('writes a mixed number with a space, as it is read', () => {
    expect(latexToUnicode('2\\frac{1}{2}')).toBe('2 1/2');
    expect(latexToUnicode('2 \\frac{1}{2}')).toBe('2 1/2');
  });

  it('shows where a root ends', () => {
    expect(latexToUnicode('\\sqrt{x}y')).toBe('√(x)y');
    expect(latexToUnicode('\\sqrt{xy}')).toBe('√(xy)');
    expect(latexToUnicode('\\sqrt{2\\pi}\\sigma')).toBe('√(2π)σ');
    expect(latexToUnicode('\\sqrt{2} x')).toBe('√2 x');
    expect(latexToUnicode('\\sqrt{x_1}')).toBe('√x₁');
    expect(latexToUnicode('\\sqrt{12}')).toBe('√12');
    expect(latexToUnicode('\\sqrt{x}^2')).toBe('(√x)²');
    expect(latexToUnicode('\\sqrt{x^2}')).toBe('√(x²)');
    expect(latexToUnicode('\\sqrt{a}\\sqrt{b}')).toBe('√a√b');
    expect(latexToUnicode('2\\sqrt{x}')).toBe('2√x');
    expect(latexToUnicode('x\\sqrt[3]{y}')).toBe('x(³√y)');
    expect(latexToUnicode('\\sqrt[q]{y}')).toBe('y^(1/q)');
    expect(latexToUnicode('\\frac{1}{\\sigma\\sqrt{2\\pi}}')).toBe('1/(σ√(2π))');
    expect(latexToUnicode('\\frac{1}{\\sqrt{x}}')).toBe('1/√x');
    expect(latexToUnicode('\\frac{\\sqrt{x}+1}{2}')).toBe('(√x+1)/2');
    expect(latexToUnicode('\\frac{\\sqrt{x+1}}{2}')).toBe('√(x+1)/2');
    expect(latexToUnicode('\\sqrt{x}!')).toBe('(√x)!');
  });

  it('shows where a script written with ^ or _ ends', () => {
    expect(latexToUnicode('x_b y')).toBe('x_b y');
    expect(latexToUnicode('x_{b}y')).toBe('x_(b)y');
    expect(latexToUnicode('x_b^2')).toBe('x_(b)²');
  });

  it('writes a matrix on one line in its brackets', () => {
    const matrix = (env: string) => `\\begin{${env}} a & b \\\\ c & d \\end{${env}}`;
    expect(latexToUnicode(matrix('pmatrix'))).toBe('(a, b; c, d)');
    expect(latexToUnicode(matrix('bmatrix'))).toBe('[a, b; c, d]');
    expect(latexToUnicode(matrix('Bmatrix'))).toBe('{a, b; c, d}');
    expect(latexToUnicode(`\\det${matrix('vmatrix')} = ad - bc`)).toBe('det|a, b; c, d| = ad - bc');
    expect(latexToUnicode(matrix('Vmatrix'))).toBe('‖a, b; c, d‖');
    expect(latexToUnicode('A = \\begin{bmatrix}\n1&-1\\\\[4pt]\n0&2\\\\\n\\end{bmatrix}')).toBe('A = [1, -1; 0, 2]');
    expect(latexToUnicode(`${matrix('bmatrix')} \\begin{bmatrix} x \\\\ y \\end{bmatrix}`)).toBe('[a, b; c, d] [x; y]');
    expect(latexToUnicode('\\left[ \\begin{array}{cc} 1 & 2 \\\\ 3 & 4 \\end{array} \\right]')).toBe('[1, 2; 3, 4]');
    expect(latexToUnicode(`\\frac{1}{2}${matrix('pmatrix')}^T`)).toBe('(1/2)(a, b; c, d)ᵀ');
    expect(latexToUnicode('\\begin{pmatrix} a & b')).toBe('(a, b)');
  });

  it('keeps the cells of an array and of cases apart', () => {
    expect(latexToUnicode('\\begin{array}{rcl} a&=&b \\\\ c&=&d \\end{array}')).toBe('a = b\nc = d');
    expect(latexToUnicode('|x| = \\begin{cases} x & \\text{if } x > 0 \\\\ -x, & x \\le 0 \\end{cases}')).toBe(
      '|x| = x, if x > 0\n-x, x ≤ 0',
    );
  });

  it('keeps a command it cannot draw apart from its argument', () => {
    expect(latexToUnicode('\\underbrace{a+b}_{n}')).toBe('underbrace(a+b)ₙ');
    expect(latexToUnicode('\\foo{ab}')).toBe('foo(ab)');
    expect(latexToUnicode('\\foo{a}{b}')).toBe('foo(a, b)');
    expect(latexToUnicode('\\foo{}')).toBe('foo');
    expect(latexToUnicode('\\cancel{x}')).toBe('cancel(x)');
    expect(latexToUnicode('\\overset{*}{x}')).toBe('overset(*, x)');
    expect(latexToUnicode('\\ce{H2O}')).toBe('H2O');
    expect(latexToUnicode('\\sum_{\\substack{i < n \\\\ i \\ne j}} i')).toBe('∑_(i < n, i ≠ j) i');
  });

  it('keeps a function apart from its argument in braces', () => {
    expect(latexToUnicode('\\sin{x}')).toBe('sin x');
    expect(latexToUnicode('\\log{(x)}')).toBe('log(x)');
    expect(latexToUnicode('\\ln\\theta')).toBe('ln θ');
  });

  it('never draws a star as a times sign', () => {
    expect(latexToUnicode('A^*B')).toBe('A^*B');
    expect(latexToUnicode('A^{*} B')).toBe('A^* B');
    expect(latexToUnicode('f^*(x)')).toBe('f^*(x)');
    expect(latexToUnicode('x^*-1')).toBe('x^*-1');
    expect(latexToUnicode('x^* = 3')).toBe('x* = 3');
    expect(latexToUnicode('(x^\\ast, y^*)')).toBe('(x*, y*)');
    expect(latexToUnicode('x^{**}')).toBe('x^(**)');
    expect(latexToUnicode('x^{*2}')).toBe('x^(*2)');
  });

  it('draws an accent over everything it covers', () => {
    expect(latexToUnicode('\\bar{x+y}z')).toBe('x\u0305+\u0305y\u0305z');
    expect(latexToUnicode('a - \\bar{-x}')).toBe('a - bar(-x)');
    expect(latexToUnicode('x^2\\bar{\\sqrt{y}}')).toBe('x² bar(√y)');
    expect(latexToUnicode('\\hat{xy}')).toBe('hat(xy)');
    expect(latexToUnicode('\\vec{AB}')).toBe('vec(AB)');
    expect(latexToUnicode('\\widetilde{x+y}z')).toBe('tilde(x+y)z');
    expect(latexToUnicode('\\hat{y_1}')).toBe('\u0177₁');
    expect(latexToUnicode('\\bar{x^2}')).toBe('x\u0305²\u0305');
    expect(latexToUnicode('x\\hat{}')).toBe('x');
  });

  it('joins a script to what it belongs to', () => {
    expect(latexToUnicode('\\pi ^2')).toBe('π²');
    expect(latexToUnicode('x _1')).toBe('x₁');
    expect(latexToUnicode('A {}^{14}C')).toBe('A ¹⁴C');
  });

  it('draws a transpose', () => {
    expect(latexToUnicode('x^\\top y')).toBe('xᵀ y');
    expect(latexToUnicode('W^{\\top}W')).toBe('WᵀW');
    expect(latexToUnicode('\\top \\ne \\bot')).toBe('⊤ ≠ ⊥');
  });

  it('keeps a name apart from what comes before it', () => {
    expect(latexToUnicode('n\\log n')).toBe('n log n');
    expect(latexToUnicode('2\\sin x\\cos x')).toBe('2 sin x cos x');
    expect(latexToUnicode('n\\ln\\ln n')).toBe('n ln ln n');
    expect(latexToUnicode('p_i\\log p_i')).toBe('pᵢ log pᵢ');
    expect(latexToUnicode('(n+1)\\log n')).toBe('(n+1) log n');
    expect(latexToUnicode('n/\\log n')).toBe('n/log n');
    expect(latexToUnicode('-\\log(\\log n)')).toBe('-log(log n)');
    expect(latexToUnicode('c\\lim_{x \\to 0}f')).toBe('c lim_(x → 0)f');
    expect(latexToUnicode('\\mathrm{rank}A')).toBe('rank A');
    expect(latexToUnicode('5\\mathrm{kg}')).toBe('5 kg');
    expect(latexToUnicode('a\\foo b')).toBe('a foo b');
  });

  it('keeps the words of a script apart', () => {
    expect(latexToUnicode('x^{\\sin y}')).toBe('x^(sin y)');
    expect(latexToUnicode('a_{n\\text{ times}}')).toBe('a_(n times)');
    expect(latexToUnicode('e^{i k x}')).toBe('eⁱᵏˣ');
  });

  it('draws relations by their symbol', () => {
    expect(latexToUnicode('a\\nmid b')).toBe('a ∤ b');
    expect(latexToUnicode('a \\nparallel b')).toBe('a ∦ b');
    expect(latexToUnicode('f\\colon A\\to B')).toBe('f: A → B');
    expect(latexToUnicode('\\therefore x = 1')).toBe('∴ x = 1');
    expect(latexToUnicode('\\bigcup_i A_i')).toBe('⋃ᵢ Aᵢ');
  });

  it('keeps a root apart from a power, a bar or a number before it', () => {
    expect(latexToUnicode('|x|\\sqrt[3]{y}')).toBe('|x|(³√y)');
    expect(latexToUnicode('x^3\\sqrt{y}')).toBe('x³ √y');
    expect(latexToUnicode('7\\sqrt[q]{7}')).toBe('7(7^(1/q))');
    expect(latexToUnicode('\\sqrt[q]{y}^2')).toBe('(y^(1/q))²');
    // A name's own script stands between it and the root.
    expect(latexToUnicode('\\log_2 \\sqrt[q]{2a}')).toBe('log₂ ((2a)^(1/q))');
    expect(latexToUnicode('\\log_2 \\sqrt[q]{y}')).toBe('log₂ y^(1/q)');
  });

  it('keeps a minus in a numerator apart from the sign before it', () => {
    expect(latexToUnicode('-\\frac{-a}{b}')).toBe('-(-a/b)');
    expect(latexToUnicode('a + \\frac{-1}{2}')).toBe('a + (-1/2)');
    expect(latexToUnicode('x = \\frac{-b}{2a}')).toBe('x = -b/2a');
  });

  it('reads the fractions of plain TeX', () => {
    expect(latexToUnicode('{a \\over b}c')).toBe('(a/b)c');
    expect(latexToUnicode('x = {a+1\\over b}')).toBe('x = (a+1)/b');
    expect(latexToUnicode('{n \\choose k}')).toBe('C(n, k)');
  });

  it('reads a matrix whose columns are aligned', () => {
    expect(latexToUnicode('\\begin{bmatrix*}[r] 1 & -2 \\end{bmatrix*}')).toBe('[1, -2]');
  });

  it('never fails on half a formula', () => {
    const whole = '\\frac{a}{b}^2 \\sqrt[3]{x}y \\begin{pmatrix} 1 & 2 \\\\ 3 & \\foo{4}{5} \\end{pmatrix}_n';
    for (let at = 0; at <= whole.length; at++) expect(() => latexToUnicode(whole.slice(0, at))).not.toThrow();
  });
});

describe('text inside math', () => {
  it('drops the braces of a nested group and draws an escaped backslash', () => {
    expect(latexToUnicode('\\text{a{b}c \\^{} \\textbackslash{}d \\{e\\}}')).toBe('abc ^ \\d {e}');
  });
});
