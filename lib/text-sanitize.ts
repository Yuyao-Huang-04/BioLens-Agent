const LATEX_MACRO_REPLACEMENTS: Array<[RegExp, string]> = [
  [/\^\s*\{\s*\\circ\s*\}\s*C\b/g, "℃"],
  [/\^\s*\\circ\s*C\b/g, "℃"],
  [/\^\s*\{\s*\\circ\s*\}/g, "°"],
  [/\^\s*\\circ(?![a-zA-Z])/g, "°"],
  [/\\degree(?![a-zA-Z])/g, "°"],
  [/\\circ(?![a-zA-Z])/g, "°"],
  [/\\+checkmark(?![a-zA-Z])/g, "✓"],
  [/\\longrightarrow(?![a-zA-Z])/g, "→"],
  [/\\rightarrow(?![a-zA-Z])/g, "→"],
  [/\\longleftarrow(?![a-zA-Z])/g, "←"],
  [/\\leftarrow(?![a-zA-Z])/g, "←"],
  [/\\leftrightarrow(?![a-zA-Z])/g, "↔"],
  [/\\Rightarrow(?![a-zA-Z])/g, "⇒"],
  [/\\implies(?![a-zA-Z])/g, "⇒"],
  [/\\to(?![a-zA-Z])/g, "→"],
  [/\\times(?![a-zA-Z])/g, "×"],
  [/\\div(?![a-zA-Z])/g, "÷"],
  [/\\pm(?![a-zA-Z])/g, "±"],
  [/\\approx(?![a-zA-Z])/g, "≈"],
  [/\\neq(?![a-zA-Z])/g, "≠"],
  [/\\ne(?![a-zA-Z])/g, "≠"],
  [/\\geq(?![a-zA-Z])/g, "≥"],
  [/\\ge(?![a-zA-Z])/g, "≥"],
  [/\\leq(?![a-zA-Z])/g, "≤"],
  [/\\le(?![a-zA-Z])/g, "≤"],
  [/\\sim(?![a-zA-Z])/g, "~"],
  [/\\cdot(?![a-zA-Z])/g, "·"],
  [/\\bullet(?![a-zA-Z])/g, "•"],
  [/\\infty(?![a-zA-Z])/g, "∞"],
  [/\\mu(?![a-zA-Z])/g, "μ"],
  [/\\alpha(?![a-zA-Z])/g, "α"],
  [/\\beta(?![a-zA-Z])/g, "β"],
  [/\\gamma(?![a-zA-Z])/g, "γ"],
  [/\\%/g, "%"],
  [/\\&/g, "&"],
  [/\\_/g, "_"],
  [/\\#/g, "#"],
  [/\\\$/g, "$"],
  [/\\(?:qquad|quad)(?![a-zA-Z])/g, " "],
  [/\\[,;:! ]/g, " "],
];

function unwrapLatexWrappers(text: string): string {
  let out = text;
  for (let pass = 0; pass < 4; pass += 1) {
    const prev = out;
    out = out
      .replace(/\\textbf\{([^{}]*)\}/g, "**$1**")
      .replace(/\\textit\{([^{}]*)\}/g, "*$1*")
      .replace(
        /\\(?:text|textrm|mathrm|mathbf|mathit|operatorname)\{([^{}]*)\}/g,
        "$1",
      );
    if (out === prev) break;
  }
  return out;
}

function replaceLatexMacros(text: string): string {
  let out = text;
  for (const [pattern, replacement] of LATEX_MACRO_REPLACEMENTS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

function convertMathContent(raw: string): string {
  // Replace symbol macros before unwrapping `\text{...}` so `\mu\text{m}` becomes `μ\text{m}` -> `μm`
  let out = unwrapLatexWrappers(replaceLatexMacros(raw));
  out = unwrapLatexWrappers(replaceLatexMacros(out));
  out = out
    .replace(/[{}]/g, "")
    .replace(/\s*~\s*/g, "~")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
  return out;
}

function shouldConvertInlineDollar(inner: string): boolean {
  const trimmed = inner.trim();
  if (!trimmed) return false;
  // Currency safety: e.g., "$10 到 $20" has "10 到 " between two `$` signs.
  if (/^\d/.test(trimmed) && !/[\\^{}=<>~%]/.test(trimmed)) {
    return false;
  }
  return (
    /[\\^{}=<>]|[\d)]\s*%/.test(trimmed) ||
    /^[A-Za-z][A-Za-z0-9\s.+\-*/=()]*$/.test(trimmed)
  );
}

function cleanPlainSegment(segment: string): string {
  let out = segment;

  // 1. Display math $$...$$ and \[...\]
  out = out.replace(/\$\$([\s\S]+?)\$\$/g, (_m, inner: string) =>
    convertMathContent(inner),
  );
  out = out.replace(/\\\[([\s\S]+?)\\\]/g, (_m, inner: string) =>
    convertMathContent(inner),
  );

  // 2. Inline \(...\)
  out = out.replace(/\\\(([\s\S]+?)\\\)/g, (_m, inner: string) =>
    convertMathContent(inner),
  );

  // 3. Inline $...$
  out = out.replace(/\$([^$\n]+?)\$/g, (full, inner: string) =>
    shouldConvertInlineDollar(inner) ? convertMathContent(inner) : full,
  );

  // 3b. Dangling unclosed `$` directly preceding a LaTeX macro (e.g. `Prunus $\times\ yedoensis`)
  out = out.replace(/\$(?=\s*\\[a-zA-Z])/g, "");

  // 4. Bare LaTeX wrappers / macros outside delimiters (if emitted without `$`)
  if (/\\[a-zA-Z%&#_$ ]|[\^]\{\s*\\circ/.test(out)) {
    out = unwrapLatexWrappers(replaceLatexMacros(out));
    out = unwrapLatexWrappers(replaceLatexMacros(out));
    out = out.replace(/([^\n \t])[ \t]{2,}/g, "$1 ");
  }

  return out;
}

/**
 * Strip/normalize accidental LaTeX math delimiters (e.g. `$\text{99\%}$`, `$\rightarrow$`)
 * into clean plain text / Markdown while preserving code blocks and normal currency prose.
 */
export function cleanLatexNotation(input: string): string {
  if (!input) return input;
  const codeSegments = input.split(/(```[\s\S]*?```|`[^`\n]+`)/g);
  return codeSegments
    .map((seg, idx) => (idx % 2 === 1 ? seg : cleanPlainSegment(seg)))
    .join("");
}
