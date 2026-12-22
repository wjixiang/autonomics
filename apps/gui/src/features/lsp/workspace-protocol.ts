import * as monaco from "monaco-editor";

export type SourceRange = {
  line: number;
  column: number;
  end_line: number;
  end_column: number;
};

export function range(value: SourceRange): monaco.Range {
  return new monaco.Range(value.line, value.column, value.end_line, value.end_column);
}

export function markdownText(text: string): monaco.IMarkdownString {
  return {
    value: text.replace(/[\\`*_{}\[\]()<>#+.!|~-]/g, "\\$&").replaceAll("\n", "  \n"),
    isTrusted: false,
    supportHtml: false,
  };
}
