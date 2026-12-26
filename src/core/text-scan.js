import { compilePattern, defaultSecretPatterns } from "./patterns.js";

export function scanText(value, context, policy = {}) {
  return createTextScanner(policy)(value, context);
}

export function createTextScanner(policy) {
  const patterns = policy.secretPatterns?.length ? policy.secretPatterns : defaultSecretPatterns;
  const rules = Array.from(patterns, (pattern) => ({ pattern, regex: compilePattern(pattern) }));
  const terms = [];
  for (const term of policy.privateTerms ?? []) {
    if (term) terms.push({ term: String(term), needle: String(term).toLowerCase() });
  }
  return (value, context) => scan(value, context, rules, terms);
}

function scan(value, context, rules, terms) {
  const text = String(value ?? "");
  const findings = [];
  let line = 1;
  let lineStart = 0;
  let nextBreak;
  function location(index) {
    if (String(context).startsWith("$")) return context;
    // Matches advance within a rule, but the next rule can start on an earlier line.
    if (index < lineStart) {
      line = 1;
      lineStart = 0;
      nextBreak = undefined;
    }
    nextBreak ??= text.indexOf("\n", lineStart);
    while (nextBreak !== -1 && nextBreak < index) {
      line++;
      lineStart = nextBreak + 1;
      nextBreak = text.indexOf("\n", lineStart);
    }
    return `${context}:${line}:${index - lineStart + 1}`;
  }

  for (const { pattern, regex } of rules) {
    regex.lastIndex = 0;
    let match;
    while ((match = regex.exec(text)) !== null) {
      if (match[0].length === 0) regex.lastIndex++;
      findings.push({
        id: `secret.${pattern.id}`,
        severity: pattern.severity ?? "critical",
        title: `Secret-shaped value detected: ${pattern.id}`,
        location: location(match.index),
        evidence: maskSecret(match[0]),
        recommendation: "Replace the value with a placeholder and rotate the credential if it was real."
      });
    }
  }

  const lower = terms.length ? text.toLowerCase() : "";
  for (const { term, needle } of terms) {
    const index = lower.indexOf(needle);
    if (index !== -1) {
      findings.push({
        id: "privacy.private_term",
        severity: "high",
        title: "Private term detected",
        location: location(index),
        evidence: `${term.slice(0, 3)}...`,
        recommendation: "Move this example to a synthetic fixture or replace it with a neutral placeholder."
      });
    }
  }

  return findings;
}

export function maskSecret(secret) {
  if (secret.length <= 8) return "[redacted]";
  return `${secret.slice(0, 4)}...${secret.slice(-4)}`;
}

export function collectTextNodes(value, prefix = "$") {
  const nodes = [];
  visitTextNodes(value, (value, path) => nodes.push({ path, value }), prefix);
  return nodes;
}

export function visitTextNodes(value, visit, prefix = "$") {
  if (typeof value === "string") {
    visit(value, prefix);
  } else if (Array.isArray(value)) {
    value.forEach((item, index) => visitTextNodes(item, visit, `${prefix}[${index}]`));
  } else if (value && typeof value === "object") {
    for (const [key, nested] of Object.entries(value)) {
      visitTextNodes(nested, visit, `${prefix}.${key}`);
    }
  }
}
