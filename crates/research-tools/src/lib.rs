//! Shared research tool schemas, registration, and execution context.

extern crate self as research_tools;

mod tool_schema;
pub mod tools;

pub use research_tool_macros::tool;
pub use tool_schema::*;
