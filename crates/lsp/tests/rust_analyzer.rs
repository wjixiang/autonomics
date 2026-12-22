use std::time::Duration;

use autonomics_lsp::{DefinitionQuery, LspError, LspService};
use local_fs::workspace::WorkspaceFiles;
use tokio_util::sync::CancellationToken;

#[tokio::test]
#[ignore = "requires rust-analyzer and a Rust toolchain on PATH"]
async fn finds_a_cross_file_definition() {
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
    lsp.shutdown().await;
    let items = definition.unwrap();
    assert_eq!(items[0].path, "src/math.rs");
    assert_eq!((items[0].line, items[0].column), (1, 8));
}
