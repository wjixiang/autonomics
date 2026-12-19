//! Execution limits are independent of a parent's observation timeout.
/// Tools must explicitly select anything other than their existing wall limit.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ExecutionDeadline {
    #[default]
    WallTime,
    /// Expire only after this long without new structured work progress.
    ProgressInactivity,
    /// A separate owner supplies completion and execution admission/cancellation.
    /// Dropping this waiter does not establish that the owned work stopped.
    ExternallyManaged,
}
