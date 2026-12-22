use std::time::Duration;

use autonomics_lsp::{
    Cursor, DefinitionQuery, DraftDocument, DraftView, FileQuery, LspError, LspService, Query,
    QueryResult,
};
use local_fs::workspace::WorkspaceFiles;
use tokio_util::sync::CancellationToken;

#[tokio::test]
#[ignore = "requires rust-analyzer and a Rust toolchain on PATH"]
async fn analyzes_saved_rust_code() {
    let project = tempfile::tempdir().unwrap();
    let root = project.path().canonicalize().unwrap();
    std::fs::create_dir(root.join("src")).unwrap();
    std::fs::write(
        root.join("Cargo.toml"),
        "[package]\nname = \"lsp_smoke\"\nversion = \"0.0.0\"\nedition = \"2024\"\n",
    )
    .unwrap();
    std::fs::write(
        root.join("src/main.rs"),
        "mod math;\nfn main() {\n    math::double(21);\n}\n",
    )
    .unwrap();
    std::fs::write(
        root.join("src/math.rs"),
        "pub fn double(n: i32) -> i32 { n * 2 }\n",
    )
    .unwrap();
    let lsp = LspService::new(CancellationToken::new());
    let files = WorkspaceFiles::new(&root, []).unwrap();
    let definition = tokio::time::timeout(Duration::from_secs(45), async {
        loop {
            let definition = lsp
                .definition(
                    "smoke",
                    &files,
                    DefinitionQuery {
                        path: "src/main.rs".to_owned(),
                        line: 3,
                        column: 11,
                        expected_revision: None,
                    },
                )
                .await;
            match definition {
                Ok(result) if !result.items.is_empty() => break result.items,
                Ok(_) | Err(LspError::Indexing) => {
                    tokio::time::sleep(Duration::from_millis(250)).await
                }
                Err(error) => panic!("{error}"),
            }
        }
    })
    .await;
    let items = definition.unwrap();
    assert_eq!(items[0].path, "src/math.rs");
    assert_eq!((items[0].line, items[0].column), (1, 8));

    let query = |operation| {
        lsp.query(
            "smoke",
            &files,
            FileQuery {
                path: "src/main.rs".to_owned(),
                expected_revision: None,
            },
            operation,
        )
    };
    let call = Cursor {
        line: 3,
        column: 11,
    };
    let QueryResult::Hover(hover) = query(Query::Hover(call)).await.unwrap() else {
        panic!("expected hover");
    };
    assert!(hover.text.contains("fn double"), "{hover:?}");
    let QueryResult::Locations(references) = query(Query::References(call, true)).await.unwrap()
    else {
        panic!("expected references");
    };
    assert!(
        references
            .items
            .iter()
            .any(|item| item.path == "src/math.rs")
    );
    let QueryResult::Symbols(symbols) = query(Query::Symbols).await.unwrap() else {
        panic!("expected symbols");
    };
    assert!(symbols.items.iter().any(|item| item.name == "main"));
    let QueryResult::Symbols(search) = query(Query::SearchSymbols("double".to_owned()))
        .await
        .unwrap()
    else {
        panic!("expected workspace symbols");
    };
    assert!(search.items.iter().any(|item| item.name == "double"));

    let scope = lsp.workspace_scope("smoke");
    let draft_definition = tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            let draft = DraftView {
                id: "a".repeat(32),
                documents: vec![
                    DraftDocument {
                        path: "src/main.rs".into(),
                        text: "mod math;\nfn main() {\n    math::renamed(21);\n}\n".into(),
                    },
                    DraftDocument {
                        path: "src/math.rs".into(),
                        text: "// draft\n\npub fn renamed(n: i32) -> i32 { n * 2 }\n".into(),
                    },
                ],
            };
            match lsp
                .query_editor(
                    "smoke",
                    &files,
                    FileQuery {
                        path: "src/main.rs".into(),
                        expected_revision: None,
                    },
                    Query::Definition(call),
                    Some(draft),
                    &scope,
                )
                .await
            {
                Ok(QueryResult::Locations(result)) if !result.items.is_empty() => break result,
                Ok(_) | Err(LspError::Indexing) => {
                    tokio::time::sleep(Duration::from_millis(250)).await
                }
                Err(error) => panic!("{error}"),
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(draft_definition.source, "draft");
    assert_eq!(draft_definition.items[0].path, "src/math.rs");
    assert_eq!(draft_definition.items[0].line, 3);
    let QueryResult::Hover(hover) = query(Query::Hover(call)).await.unwrap() else {
        panic!("expected saved hover");
    };
    assert!(hover.text.contains("fn double"), "{hover:?}");

    std::fs::write(
        root.join("src/main.rs"),
        "mod math;\nfn main() {\n    math::dou\n    let _ = ;\n}\n",
    )
    .unwrap();
    let completion = Cursor {
        line: 3,
        column: 14,
    };
    let QueryResult::Completion(suggestions) =
        query(Query::Completion(completion, None)).await.unwrap()
    else {
        panic!("expected completion");
    };
    assert!(
        suggestions
            .items
            .iter()
            .any(|item| item.label.contains("double")),
        "{suggestions:?}"
    );
    let diagnostic = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            match query(Query::Diagnostics).await {
                Ok(QueryResult::Diagnostics(report)) if !report.items.is_empty() => break report,
                Ok(_) | Err(LspError::Indexing) => {
                    tokio::time::sleep(Duration::from_millis(200)).await
                }
                Err(error) => panic!("{error}"),
            }
        }
    })
    .await;
    lsp.shutdown().await;
    assert_eq!(diagnostic.unwrap().state, "ready");
}
