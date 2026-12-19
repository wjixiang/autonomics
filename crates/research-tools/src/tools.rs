//! Domain tool definitions and execution context shared by the MCP server and research clients.

pub mod error;
pub mod execution_deadline;
pub mod function;
mod toolset;

pub use error::{ToolError, ToolOperationResult};
pub use execution_deadline::ExecutionDeadline;
pub use function::{
    DynToolFunction, ExecutionMode, MAX_PROGRESS_RECORDS, ProgressBuffer, ProgressLog,
    ProgressRecord, TaskMetadata, ToolContext, ToolFunction,
};
pub use toolset::{ToolRegistration, ToolRegistry};

pub use research_tools::{
    ToolChoice, ToolDefinition, ToolDefinitionBuilder, ToolResult, ToolResultContent, ToolUse,
    ToolValidationError,
};
