// Labels describe the excerpt, never an inferred verdict on the question.
export function stance(text: string) {
  const statement = text.trim().replace(/^(?:conclusion|结论)\s*[:：]\s*/i, "");
  if (/^(?:refutes?\b|反驳|反对)/i.test(statement)) return "反对 / Refutes";
  if (/^(?:supports?\b|支持)/i.test(statement)) return "支持 / Supports";
  if (/^(?:supplements?\b|补充)/i.test(statement)) return "补充 / Supplements";
  return "证据不足 / Insufficient";
}

const expressions = {
  design: /(?:study design|design|研究设计)\s*[：:]\s*([^;；\n。]+)/i,
  sample: /(?:sample size|\bn|样本量)\s*[：:=]\s*(\d+)(?!\d|[,.]\d)/i,
  conclusion: /(?:conclusion|结论)\s*[：:]\s*([^;；\n。]+)/i,
  limitations: /(?:limitations?|局限性?)\s*[：:]\s*([^;；\n。]+)/i,
};

export function excerptFields(content: string) {
  const extract = (key: keyof typeof expressions) =>
    content.match(expressions[key])?.[1]?.trim() ?? "";
  return {
    design: extract("design"),
    sample: extract("sample"),
    conclusion: extract("conclusion"),
    limitations: extract("limitations"),
    evidence: content.trim(),
  };
}
