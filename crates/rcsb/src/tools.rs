//! Agent tools for RCSB PDB previews and summaries.
//!
//! The table surfaces (search, entry, polymer entity, full files) are
//! reached through [`crate::RcsbClient`] directly. The one tool here is
//! the human-facing half: a bounded mmCIF/PDB/FASTA
//! preview for quick reading inside a conversation.

mod structure;

use std::sync::Arc;

use research_tools::tools::ToolRegistration;

use crate::RcsbClient;

pub(crate) fn tool_error(error: crate::RcsbError) -> research_tools::tools::ToolError {
    research_tools::tools::ToolError::ExecutionFailed {
        source: Box::new(error),
    }
}

/// Build registrations for the remaining RCSB tool.
pub fn rcsb_registrations(client: Arc<RcsbClient>) -> Vec<ToolRegistration> {
    use research_tools::tools::ToolRegistration as Registration;
    vec![Registration::from(structure::RcsbStructurePreviewTool {
        client,
    })]
}
