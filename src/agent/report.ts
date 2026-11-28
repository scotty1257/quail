export interface AgentReport {
  conclusion: string;
  evidence: string[];
  files: string[];
}

const REPORT_SCHEMA = {
  type: 'object',
  properties: {
    conclusion: { type: 'string' },
    evidence: { type: 'array', items: { type: 'string' } },
    files: { type: 'array', items: { type: 'string' } },
  },
  required: ['conclusion', 'evidence', 'files'],
};

export { REPORT_SCHEMA };

export function parseReport(raw: string): AgentReport | undefined {
  const t = raw.trim();
  const a = t.indexOf('{');
  const b = t.lastIndexOf('}');
  if (a < 0 || b <= a) return undefined;
  try {
    const j = JSON.parse(t.slice(a, b + 1)) as Record<string, unknown>;
    const list = (v: unknown) =>
      Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && !!x.trim()).slice(0, 20) : [];
    const conclusion = typeof j.conclusion === 'string' ? j.conclusion.trim() : '';
    return conclusion ? { conclusion, evidence: list(j.evidence), files: list(j.files) } : undefined;
  } catch {
    return undefined;
  }
}

export function renderReport(r: AgentReport): string {
  return [
    `Conclusion: ${r.conclusion}`,
    r.evidence.length ? `Evidence:\n${r.evidence.map((e) => `- ${e}`).join('\n')}` : '',
    r.files.length ? `Files: ${r.files.join(', ')}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}
