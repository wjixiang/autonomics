use async_lsp::lsp_types as lsp;
use pulldown_cmark::{Event, Parser};
use serde::{Deserialize, Serialize};

use crate::documents::Document;
use crate::{Definition, DefinitionResult, LspError, ProgramSource};

#[derive(Clone, Copy, Debug)]
pub struct Cursor {
    pub line: u32,
    pub column: u32,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FileQuery {
    pub path: String,
    pub expected_revision: Option<String>,
}

#[derive(Clone, Debug)]
pub enum Query {
    Definition(Cursor),
    References(Cursor, bool),
    Hover(Cursor),
    Symbols,
    SearchSymbols(String),
    Diagnostics,
    Completion(Cursor, Option<String>),
}

impl Query {
    pub(crate) fn position(&self, document: &Document) -> Result<Option<lsp::Position>, LspError> {
        let cursor = match self {
            Self::Definition(cursor)
            | Self::References(cursor, _)
            | Self::Hover(cursor)
            | Self::Completion(cursor, _) => cursor,
            _ => return Ok(None),
        };
        document.position(cursor.line, cursor.column).map(Some)
    }
}

#[derive(Clone, Debug, Default, Serialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct Capabilities {
    pub definition: bool,
    pub references: bool,
    pub hover: bool,
    pub symbols: bool,
    pub search_symbols: bool,
    pub completion: bool,
    pub completion_triggers: Vec<String>,
    pub pull_diagnostics: bool,
}

impl Capabilities {
    pub(crate) fn supports(&self, query: &Query) -> bool {
        match query {
            Query::Definition(_) => self.definition,
            Query::References(_, _) => self.references,
            Query::Hover(_) => self.hover,
            Query::Symbols => self.symbols,
            Query::SearchSymbols(_) => self.search_symbols,
            Query::Completion(_, _) => self.completion,
            Query::Diagnostics => true, // Push diagnostics have no server capability flag.
        }
    }
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct ServerStatus {
    pub state: &'static str,
    pub language: String,
    pub server: String,
    pub installed: bool,
    pub source: Option<ProgramSource>,
    pub version: Option<String>,
    pub capabilities: Option<Capabilities>,
}

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub enum Severity {
    Error,
    Warning,
    Information,
    Hint,
}

#[derive(Debug, Serialize)]
#[serde(untagged)]
pub enum QueryResult {
    Locations(DefinitionResult),
    Symbols(SymbolResult),
    Hover(HoverResult),
    Diagnostics(DiagnosticsResult),
    Completion(CompletionResult),
}

#[derive(Debug, Serialize)]
pub struct SymbolResult {
    pub state: &'static str,
    pub source: &'static str,
    pub revision: String,
    pub items: Vec<Symbol>,
    pub truncated: bool,
    pub outside_workspace: bool,
}

#[derive(Debug, Serialize)]
pub struct Symbol {
    pub name: String,
    pub kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub container: Option<String>,
    #[serde(flatten)]
    pub location: Definition,
}

/// One-based UTF-16 coordinates with an exclusive end.
#[derive(Clone, Copy, Debug, Serialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct SourceRange {
    pub line: u32,
    pub column: u32,
    pub end_line: u32,
    pub end_column: u32,
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct HoverResult {
    pub state: &'static str,
    pub source: &'static str,
    pub revision: String,
    pub text: String,
    pub range: Option<SourceRange>,
    pub truncated: bool,
}

#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub enum DiagnosticVersion {
    Pending,
    Versioned,
    Unversioned,
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct DiagnosticsResult {
    pub state: &'static str,
    pub source: &'static str,
    pub revision: String,
    pub version: DiagnosticVersion,
    pub items: Vec<Diagnostic>,
    pub truncated: bool,
    pub outside_workspace: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_after_ms: Option<u32>,
    pub capabilities: Capabilities,
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct Diagnostic {
    pub range: SourceRange,
    pub severity: Severity,
    pub message: String,
    pub source: Option<String>,
    pub code: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub related: Vec<RelatedDiagnostic>,
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct RelatedDiagnostic {
    #[serde(flatten)]
    pub location: Definition,
    pub message: String,
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct CompletionResult {
    pub revision: String,
    pub items: Vec<Completion>,
    pub incomplete: bool,
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct Completion {
    pub label: String,
    #[cfg_attr(feature = "schema", schema(value_type = Option<u32>))]
    pub kind: Option<lsp::CompletionItemKind>,
    pub detail: Option<String>,
    pub documentation: Option<String>,
    pub sort_text: Option<String>,
    pub filter_text: Option<String>,
    pub insert_text: String,
    pub snippet: bool,
    pub insert_range: Option<SourceRange>,
    pub replace_range: Option<SourceRange>,
    pub additional_edits: Vec<CompletionEdit>,
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "schema", derive(utoipa::ToSchema))]
pub struct CompletionEdit {
    pub range: SourceRange,
    pub text: String,
}

pub(crate) fn completion_result(
    document: &Document,
    response: Option<lsp::CompletionResponse>,
) -> CompletionResult {
    const LIMIT: usize = 200;
    let (items, incomplete) = match response {
        Some(lsp::CompletionResponse::Array(items)) => (items, false),
        Some(lsp::CompletionResponse::List(list)) => (list.items, list.is_incomplete),
        None => (Vec::new(), false),
    };
    let limited = items.len() > LIMIT;
    let items = items
        .into_iter()
        .take(LIMIT)
        .filter_map(|item| {
            let (insert_text, insert_range, replace_range) = match item.text_edit {
                Some(lsp::CompletionTextEdit::Edit(edit)) => {
                    (edit.new_text, Some(document.range(edit.range)?), None)
                }
                Some(lsp::CompletionTextEdit::InsertAndReplace(edit)) => (
                    edit.new_text,
                    Some(document.range(edit.insert)?),
                    Some(document.range(edit.replace)?),
                ),
                None => (
                    item.insert_text.unwrap_or_else(|| item.label.clone()),
                    None,
                    None,
                ),
            };
            let additional_edits = item
                .additional_text_edits
                .unwrap_or_default()
                .into_iter()
                .map(|edit| {
                    Some(CompletionEdit {
                        range: document.range(edit.range)?,
                        text: edit.new_text,
                    })
                })
                .collect::<Option<Vec<_>>>()?;
            Some(Completion {
                label: item.label,
                kind: item.kind,
                detail: item.detail.map(|text| bounded(text, 512)),
                documentation: item.documentation.map(|docs| {
                    bounded(
                        match docs {
                            lsp::Documentation::String(text) => text,
                            lsp::Documentation::MarkupContent(content) => markup(content),
                        },
                        2048,
                    )
                }),
                sort_text: item.sort_text,
                filter_text: item.filter_text,
                insert_text,
                snippet: item.insert_text_format == Some(lsp::InsertTextFormat::SNIPPET),
                insert_range,
                replace_range,
                additional_edits,
            })
        })
        .collect();
    CompletionResult {
        revision: document.revision.clone(),
        items,
        incomplete: incomplete || limited,
    }
}

pub(crate) fn hover_result(document: &Document, response: Option<lsp::Hover>) -> HoverResult {
    let (text, range) = response
        .map(|hover| {
            let text = match hover.contents {
                lsp::HoverContents::Markup(content) => markup(content),
                lsp::HoverContents::Scalar(value) => marked(value),
                lsp::HoverContents::Array(values) => values
                    .into_iter()
                    .map(marked)
                    .collect::<Vec<_>>()
                    .join("\n\n"),
            };
            (text, hover.range.and_then(|range| document.range(range)))
        })
        .unwrap_or_default();
    HoverResult {
        state: "ready",
        source: "saved",
        revision: document.revision.clone(),
        truncated: text.len() > 8192,
        text: bounded(text, 8192),
        range,
    }
}

fn marked(value: lsp::MarkedString) -> String {
    match value {
        lsp::MarkedString::String(text) => plain_markdown(&text),
        lsp::MarkedString::LanguageString(code) => code.value,
    }
}

fn markup(content: lsp::MarkupContent) -> String {
    match content.kind {
        lsp::MarkupKind::PlainText => content.value,
        lsp::MarkupKind::Markdown => plain_markdown(&content.value),
    }
}

fn plain_markdown(text: &str) -> String {
    use pulldown_cmark::TagEnd;
    let mut plain = String::new();
    for token in Parser::new(text) {
        match token {
            Event::Text(text) | Event::Code(text) => plain.push_str(&text),
            Event::SoftBreak | Event::HardBreak => plain.push('\n'),
            Event::End(TagEnd::Paragraph | TagEnd::CodeBlock | TagEnd::Heading(_)) => {
                plain.truncate(plain.trim_end_matches('\n').len());
                plain.push_str("\n\n");
            }
            Event::End(TagEnd::Item) => plain.push('\n'),
            _ => {}
        }
    }
    plain.trim().to_owned()
}

pub(crate) fn bounded(mut text: String, bytes: usize) -> String {
    if text.len() > bytes {
        text.truncate(text.floor_char_boundary(bytes));
    }
    text
}
