import { describe, expect, it } from 'vitest';
import { latexToUnicode } from '../src/ui/latex';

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
});

describe('text inside math', () => {
  it('drops the braces of a nested group and draws an escaped backslash', () => {
    expect(latexToUnicode('\\text{a{b}c \\^{} \\textbackslash{}d \\{e\\}}')).toBe('abc ^ \\d {e}');
  });
});
