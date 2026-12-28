use autonomics_lsp::{Cursor, FileQuery, LspService, Query, QueryResult};
use local_fs::workspace::WorkspaceFiles;
use tokio_util::sync::CancellationToken;

#[tokio::test]
#[ignore = "requires texlab on PATH"]
async fn latex_manuscript_navigation_hover_and_completion() {
    let project = tempfile::tempdir().unwrap();
    let root = project.path().canonicalize().unwrap();
    std::fs::write(
        root.join("main.tex"),
        r"\documentclass{article}
\begin{document}
\section{Introduction}\label{sec:intro}
See \ref{sec:intro}.
\sect
\end{document}
",
    )
    .unwrap();
    let files = WorkspaceFiles::new(&root, []).unwrap();
    let lsp = LspService::new(CancellationToken::new());
    let query = |operation| {
        lsp.query(
            "texlab",
            &files,
            FileQuery {
                path: "main.tex".into(),
                expected_revision: None,
            },
            operation,
        )
    };
    let reference = Cursor {
        line: 4,
        column: 13,
    };
    let QueryResult::Locations(definitions) = query(Query::Definition(reference)).await.unwrap()
    else {
        panic!("expected definition");
    };
    assert_eq!(definitions.items[0].line, 3);
    let QueryResult::Hover(hover) = query(Query::Hover(reference)).await.unwrap() else {
        panic!("expected hover");
    };
    assert!(hover.text.contains("Introduction"), "{hover:?}");
    let QueryResult::Completion(completion) =
        query(Query::Completion(Cursor { line: 5, column: 6 }, None))
            .await
            .unwrap()
    else {
        panic!("expected completion");
    };
    assert!(
        completion
            .items
            .iter()
            .any(|item| item.label.contains("section"))
    );
}
