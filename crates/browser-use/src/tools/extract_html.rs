use std::sync::Arc;

use async_trait::async_trait;
use research_tools::ToolResult;
use research_tools::tool;
use research_tools::tools::{ToolError, ToolFunction};

use crate::browser::BrowserSession;
use crate::tools::tool_err;

/// Get the page's full serialized HTML.
#[tool(
    name = "browser_extract_html",
    description = "Return the full serialized DOM (`document.documentElement.outerHTML`). \
                  Use when the agent needs to inspect markup that the visible text \
                  does not expose (attributes, hidden nodes, ARIA roles, etc.)."
)]
pub struct ExtractHtmlInput {
    #[desc = "Zero-based tab index. Omit to use the active tab."]
    pub tab_index: Option<usize>,
}

pub struct ExtractHtmlTool {
    session: Arc<BrowserSession>,
}

impl ExtractHtmlTool {
    pub fn new(session: Arc<BrowserSession>) -> Self {
        Self { session }
    }
}

#[async_trait]
impl ToolFunction for ExtractHtmlTool {
    type Input = ExtractHtmlInput;

    async fn run(&self, input: Self::Input) -> Result<ToolResult, ToolError> {
        let tab = self.session.tab(input.tab_index).await?;
        let html = tab.html().await?;
        Ok(ToolResult::success(html))
    }
}
