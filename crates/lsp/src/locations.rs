use std::collections::HashSet;

use async_lsp::lsp_types as lsp;
use local_fs::workspace::WorkspaceFiles;

use crate::documents::{Document, DocumentPath};
use crate::query::bounded;
use crate::{Definition, DefinitionResult, Symbol, SymbolResult};

type Target<T> = (lsp::Url, lsp::Range, T);

pub(crate) async fn locations(
    files: &WorkspaceFiles,
    document: &Document,
    locations: Vec<(lsp::Url, lsp::Range)>,
    sort: bool,
    overlays: &[Document],
) -> DefinitionResult {
    let targets = locations
        .into_iter()
        .map(|(uri, range)| (uri, range, ()))
        .collect();
    let (mut targets, outside_workspace) = resolve(files, document, targets, sort, overlays).await;
    let mut seen = HashSet::new();
    targets.retain(|(target, ())| {
        seen.insert((
            target.path.clone(),
            target.line,
            target.column,
            target.end_line,
            target.end_column,
        ))
    });
    DefinitionResult {
        state: "ready",
        source: "saved",
        revision: document.revision.clone(),
        items: targets.into_iter().map(|(target, ())| target).collect(),
        truncated: false,
        outside_workspace,
    }
}

struct SymbolName {
    name: String,
    kind: lsp::SymbolKind,
    container: Option<String>,
}

pub(crate) async fn document_symbols(
    files: &WorkspaceFiles,
    document: &Document,
    response: Option<lsp::DocumentSymbolResponse>,
) -> SymbolResult {
    let symbols = match response {
        Some(lsp::DocumentSymbolResponse::Flat(items)) => flat_symbols(items),
        Some(lsp::DocumentSymbolResponse::Nested(items)) => {
            let mut symbols = Vec::new();
            flatten(items, &document.path.uri, None, &mut symbols);
            symbols
        }
        None => Vec::new(),
    };
    symbol_result(files, document, symbols).await
}

pub(crate) async fn workspace_symbols(
    files: &WorkspaceFiles,
    document: &Document,
    response: Option<lsp::WorkspaceSymbolResponse>,
) -> SymbolResult {
    let symbols = match response {
        Some(lsp::WorkspaceSymbolResponse::Flat(items)) => flat_symbols(items),
        Some(lsp::WorkspaceSymbolResponse::Nested(items)) => items
            .into_iter()
            .filter_map(|item| {
                let lsp::OneOf::Left(location) = item.location else {
                    return None;
                };
                Some((
                    location.uri,
                    location.range,
                    SymbolName {
                        name: item.name,
                        kind: item.kind,
                        container: item.container_name,
                    },
                ))
            })
            .collect(),
        None => Vec::new(),
    };
    symbol_result(files, document, symbols).await
}

fn flat_symbols(items: Vec<lsp::SymbolInformation>) -> Vec<Target<SymbolName>> {
    items
        .into_iter()
        .map(|item| {
            (
                item.location.uri,
                item.location.range,
                SymbolName {
                    name: item.name,
                    kind: item.kind,
                    container: item.container_name,
                },
            )
        })
        .collect()
}

fn flatten(
    items: Vec<lsp::DocumentSymbol>,
    uri: &lsp::Url,
    container: Option<&str>,
    symbols: &mut Vec<Target<SymbolName>>,
) {
    for item in items {
        if let Some(children) = item.children {
            flatten(children, uri, Some(&item.name), symbols);
        }
        symbols.push((
            uri.clone(),
            item.selection_range,
            SymbolName {
                name: item.name,
                kind: item.kind,
                container: container.map(str::to_owned),
            },
        ));
    }
}

async fn symbol_result(
    files: &WorkspaceFiles,
    document: &Document,
    symbols: Vec<Target<SymbolName>>,
) -> SymbolResult {
    let (targets, outside_workspace) = resolve(files, document, symbols, true, &[]).await;
    let mut items: Vec<_> = targets
        .into_iter()
        .map(|(location, symbol)| Symbol {
            name: bounded(symbol.name, 256),
            kind: symbol_kind(symbol.kind),
            container: symbol.container.map(|text| bounded(text, 256)),
            location,
        })
        .collect();
    items.sort_by(|left, right| {
        location_key(&left.location)
            .cmp(&location_key(&right.location))
            .then(left.name.cmp(&right.name))
            .then(left.kind.cmp(right.kind))
            .then(left.container.cmp(&right.container))
    });
    items.dedup_by(|left, right| {
        location_key(&left.location) == location_key(&right.location)
            && left.name == right.name
            && left.kind == right.kind
            && left.container == right.container
    });
    SymbolResult {
        state: "ready",
        source: "saved",
        revision: document.revision.clone(),
        items,
        truncated: false,
        outside_workspace,
    }
}

fn symbol_kind(kind: lsp::SymbolKind) -> &'static str {
    const NAMES: [&str; 26] = [
        "file",
        "module",
        "namespace",
        "package",
        "class",
        "method",
        "property",
        "field",
        "constructor",
        "enum",
        "interface",
        "function",
        "variable",
        "constant",
        "string",
        "number",
        "boolean",
        "array",
        "object",
        "key",
        "null",
        "enum_member",
        "struct",
        "event",
        "operator",
        "type_parameter",
    ];
    serde_json::to_value(kind)
        .ok()
        .and_then(|value| value.as_u64())
        .and_then(|index| index.checked_sub(1))
        .and_then(|index| NAMES.get(index as usize).copied())
        .unwrap_or("unknown")
}

fn location_key(target: &Definition) -> (&str, u32, u32, u32, u32) {
    (
        &target.path,
        target.line,
        target.column,
        target.end_line,
        target.end_column,
    )
}

async fn resolve<T>(
    files: &WorkspaceFiles,
    source: &Document,
    mut targets: Vec<Target<T>>,
    sort: bool,
    overlays: &[Document],
) -> (Vec<(Definition, T)>, bool) {
    if sort {
        // References and workspace symbols often have many results in one file.
        targets.sort_by(|a, b| a.0.cmp(&b.0));
    }
    let mut locations = Vec::new();
    let mut outside_workspace = false;
    let mut previous = None;
    let mut target = None;
    for (uri, range, data) in targets {
        if previous.as_ref() != Some(&uri) {
            target = match DocumentPath::from_uri(files, &uri).await {
                Ok(path) if path.absolute == source.path.absolute => Some(source.clone()),
                Ok(path) => match overlays
                    .iter()
                    .find(|doc| doc.path.absolute == path.absolute)
                {
                    Some(document) => Some(document.clone()),
                    None => Document::read(files, path).await.ok(),
                },
                Err(_) => {
                    outside_workspace = true;
                    None
                }
            };
            previous = Some(uri);
        }
        if let Some(file) = &target
            && let Some(location) = file.definition(files, range)
        {
            locations.push((location, data));
        }
    }
    if sort {
        locations.sort_by(|(left, _), (right, _)| location_key(left).cmp(&location_key(right)));
    }
    (locations, outside_workspace)
}
