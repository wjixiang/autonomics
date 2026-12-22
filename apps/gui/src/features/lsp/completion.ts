import * as monaco from "monaco-editor";
import { markdownText, range, type SourceRange } from "./workspace-protocol";

type CompletionEdit = { range: SourceRange; text: string };
type CompletionItem = {
  label: string;
  kind: number | null;
  insert_text: string;
  snippet: boolean;
  detail: string | null;
  documentation: string | null;
  sort_text: string | null;
  filter_text: string | null;
  insert_range: SourceRange | null;
  replace_range: SourceRange | null;
  additional_edits: CompletionEdit[];
};

export type CompletionResult = { items: CompletionItem[]; incomplete: boolean };

export function completionSuggestions(
  model: monaco.editor.ITextModel,
  position: monaco.IPosition,
  result: CompletionResult,
): monaco.languages.CompletionList {
  const word = model.getWordUntilPosition(position);
  const defaultRange = new monaco.Range(position.lineNumber, word.startColumn, position.lineNumber, position.column);
  const suggestions = result.items.flatMap((item): monaco.languages.CompletionItem[] => {
    const insert = item.insert_range ? range(item.insert_range) : defaultRange;
    const replace = item.replace_range ? range(item.replace_range) : insert;
    if (insert.startLineNumber !== position.lineNumber || insert.endLineNumber !== position.lineNumber ||
        replace.startLineNumber !== position.lineNumber || replace.endLineNumber !== position.lineNumber ||
        !insert.containsPosition(position) || !replace.containsRange(insert)) return [];
    const edits = item.additional_edits.map((edit) => ({ range: range(edit.range), text: edit.text }));
    if (edits.some((edit, index) => monaco.Range.areIntersecting(edit.range, replace) ||
      edits.slice(0, index).some((previous) => monaco.Range.areIntersecting(previous.range, edit.range)))) return [];
    return [{
      label: item.label,
      kind: completionKinds[(item.kind ?? 0) - 1] ?? monaco.languages.CompletionItemKind.Text,
      insertText: item.insert_text,
      insertTextRules: item.snippet ? monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet : undefined,
      range: item.replace_range ? { insert, replace } : insert,
      detail: item.detail ?? undefined,
      documentation: item.documentation ? markdownText(item.documentation) : undefined,
      sortText: item.sort_text ?? undefined,
      filterText: item.filter_text ?? undefined,
      additionalTextEdits: edits,
    }];
  });
  return { suggestions, incomplete: result.incomplete };
}

const Kind = monaco.languages.CompletionItemKind;
const completionKinds = [
  Kind.Text, Kind.Method, Kind.Function, Kind.Constructor, Kind.Field, Kind.Variable, Kind.Class, Kind.Interface,
  Kind.Module, Kind.Property, Kind.Unit, Kind.Value, Kind.Enum, Kind.Keyword, Kind.Snippet, Kind.Color, Kind.File,
  Kind.Reference, Kind.Folder, Kind.EnumMember, Kind.Constant, Kind.Struct, Kind.Event, Kind.Operator, Kind.TypeParameter,
];
