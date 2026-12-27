use std::path::Path;

use autonomics_lsp::LspService;
use local_fs::workspace::WorkspaceFiles;
use tokio_util::sync::CancellationToken;

#[tokio::test]
async fn builtin_languages_resolve_per_document_without_starting_processes() {
    let service = LspService::new(CancellationToken::new());
    let project = tempfile::tempdir().unwrap();
    let files = WorkspaceFiles::new(&project.path().canonicalize().unwrap(), []).unwrap();
    for (file, language, server) in [
        ("a.ts", "typescript", "typescript-language-server"),
        ("a.tsx", "typescriptreact", "typescript-language-server"),
        ("a.jsx", "javascriptreact", "typescript-language-server"),
        ("a.js", "javascript", "typescript-language-server"),
        ("a.c", "c", "clangd"),
        ("a.cpp", "cpp", "clangd"),
        ("a.R", "r", "r"),
        ("a.jl", "julia", "julia"),
        ("a.go", "go", "gopls"),
        (".bashrc", "shellscript", "bash-language-server"),
        ("a.tex", "latex", "texlab"),
        ("a.md", "markdown", "marksman"),
        ("a.yml", "yaml", "yaml-language-server"),
        ("a.json", "json", "vscode-json-language-server"),
        ("a.py", "python", "pyright"),
    ] {
        std::fs::write(project.path().join(file), "").unwrap();
        let status = service.status("test", &files, file).await.unwrap();
        assert_eq!(status.language, language);
        assert_eq!(status.server, server);
    }
    assert!(!service.supports_path(Path::new("a.unknown")));
    assert!(service.live_processes().is_empty());
}

#[tokio::test]
async fn trusted_overrides_replace_by_id_and_allow_ordered_fallback() {
    let config = r#"
[[servers]]
id = "absent"
command = "autonomics-missing-fixture-server"
[[servers]]
id = "other"
command = EXE
initialization_options = { test = true }
configuration = { editor = { complete = true } }
[[languages]]
id = "python"
extensions = ["py", "new"]
servers = ["absent", "other"]
workspace_root_fallback = true
"#;
    let executable = serde_json::to_string(&std::env::current_exe().unwrap()).unwrap();
    let config = config.replace("EXE", &executable);
    let service = LspService::with_overrides(&config, CancellationToken::new()).unwrap();
    assert!(!service.supports_path(Path::new("file.pyi")));
    assert!(service.supports_path(Path::new("file.rs")));
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("a.new"), "").unwrap();
    let files = WorkspaceFiles::new(&dir.path().canonicalize().unwrap(), []).unwrap();
    let status = service.status("test", &files, "a.new").await.unwrap();
    assert_eq!(status.server, "other");
    assert_eq!(status.language, "python");
}

#[test]
fn rejects_unknown_servers_duplicate_ids_and_relative_commands() {
    for config in [
        "[[languages]]\nid='x'\nextensions=['x']\nservers=['unknown']",
        "[[servers]]\nid='a'\ncommand='a'\n[[servers]]\nid='a'\ncommand='b'",
        "[[servers]]\nid='a'\ncommand='./local'",
        "[[languages]]\nid='x'\nextensions=['x']\nservers=['pyright']\nroots=['../escape']",
    ] {
        assert!(LspService::with_overrides(config, CancellationToken::new()).is_err());
    }
}

#[tokio::test]
#[ignore = "requires clangd on PATH"]
async fn clangd_navigates_from_source_to_header() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(
        dir.path().join("main.cpp"),
        "#include \"helper.hpp\"\nint main() { return twice(2); }\n",
    )
    .unwrap();
    std::fs::write(
        dir.path().join("helper.hpp"),
        "inline int twice(int x) { return 2 * x; }\n",
    )
    .unwrap();
    let files = WorkspaceFiles::new(&dir.path().canonicalize().unwrap(), []).unwrap();
    let service = LspService::new(CancellationToken::new());
    let result = service
        .definition(
            "test",
            &files,
            autonomics_lsp::DefinitionQuery {
                path: "main.cpp".to_owned(),
                line: 2,
                column: 22,
                expected_revision: None,
            },
        )
        .await
        .unwrap();
    service.shutdown().await;
    assert_eq!(result.items[0].path, "helper.hpp");
}
