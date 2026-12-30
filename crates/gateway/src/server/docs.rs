//! OpenAPI metadata for the gateway HTTP API.

use utoipa::openapi::security::{HttpAuthScheme, HttpBuilder, SecurityRequirement, SecurityScheme};
use utoipa::{Modify, OpenApi};

use super::{
    acp as acp_routes, acp_git as acp_git_routes, acp_mcp_skills, acp_native, acp_runners,
    acp_skill_lifecycle, acp_usage as acp_usage_routes, acp_versions,
    acp_workspaces as acp_workspace_routes, config, embedding, events, hydration, lifecycle,
    resources, settings, workspace_lsp,
};
use crate::control_plane::api as tasks;
use crate::proto::*;

#[derive(OpenApi)]
#[openapi(
    info(
        title = "Autonomics ARE Gateway API",
        version = env!("CARGO_PKG_VERSION"),
        description = "API for the Autonomics ARE gateway and research workspaces.",
    ),
    paths(
        lifecycle::gateway_status,
        tasks::list_projects,
        tasks::save_projects,
        tasks::confirm_schedule,
        tasks::task_action,
        tasks::start_task,
        tasks::session_plan,
        tasks::stop_session_goal,
        tasks::enable_session_goal_persistent,
        tasks::request_plan,
        tasks::plan_detail,
        tasks::decide_plan,
        tasks::control_goal,
        tasks::control_subtree,
        tasks::dispatch_tasks,
        tasks::turn_detail,
        tasks::recover_turn,
        tasks::turn_diff,
        tasks::select_candidate,
        tasks::review_task,
        tasks::save_checkpoint,
        tasks::continue_task,
        tasks::bind_task,
        tasks::claim_task,
        tasks::create_task,
        tasks::list_tasks,
        tasks::detail_task,
        tasks::delete_task,
        tasks::cancel_task,
        tasks::retry_task,
        tasks::reconcile_task,

        hydration::get_state,
        events::get_events,





        embedding::embedding_runtime,
        embedding::set_embedding_device,
        embedding::unload_embedding,
        embedding::install_embedding,
        embedding::remove_embedding,
        embedding::embedding_job,
        embedding::cancel_embedding,
        embedding::probe_embedding,
        embedding::embedding_catalog,
        embedding::embedding_profiles,
        embedding::register_embedding_profile,
        embedding::set_default_embedding_profile,
        embedding::get_embedding_config,
        embedding::put_embedding_config,
        settings::get_settings,
        settings::put_setting,
        config::get_config,
        config::get_config_section,
        config::put_config_section,
        acp_routes::list_presets,
        acp_routes::list_registry,
        acp_routes::deploy_registry_harness,
        acp_routes::list_harnesses,
        acp_routes::discover_harnesses,
        acp_routes::create_harness,
        acp_routes::update_harness,
        acp_routes::delete_harness,
        acp_routes::probe_harness,
        acp_versions::read,
        acp_versions::check,
        acp_versions::apply,
        acp_versions::restore,
        acp_versions::restore_binary,
        acp_runners::list_runners,
        acp_runners::check_runner,
        acp_runners::install_runner,
        acp_runners::restore_runner,
        acp_native::check_native,
        acp_native::deploy_native,
        acp_routes::probe_draft,
        acp_routes::list_sessions,
        acp_routes::create_session,
        acp_routes::get_session,
        acp_routes::list_session_events,
        acp_routes::update_session,
        acp_routes::delete_session,
        acp_routes::start_session,
        acp_routes::fork_session,
        acp_routes::distill_session,
        acp_routes::list_session_distillations,
        acp_routes::complete,
        acp_routes::answer_side_question,
        acp_routes::handoff_session,
        acp_routes::check_rewind_checkpoint,
        acp_routes::rewind_session,
        acp_routes::send_prompt,
        acp_routes::update_queued_prompt,
        acp_routes::delete_queued_prompt,
        acp_routes::reorder_queued_prompts,
        acp_routes::steer_queued_prompt,
        acp_routes::cancel_turn,
        acp_routes::stop_session,
        acp_routes::respond_permission,
        acp_routes::set_config_option,
        acp_routes::set_mode,
        acp_routes::set_model,
        acp_mcp_skills::install_mcp_via_acp,
        acp_mcp_skills::get_mcp_install_status,
        acp_mcp_skills::skill_inventory,
        acp_mcp_skills::skill_inventory_file,
        super::acp_skill_history::skill_history,
        super::acp_skill_history::mute_session_skill,
        acp_mcp_skills::resolve_skills,
        acp_mcp_skills::preview_skill_changes,
        acp_mcp_skills::apply_skill_changes,
        acp_skill_lifecycle::skill_collections,
        acp_skill_lifecycle::save_skill_collection,
        acp_skill_lifecycle::delete_skill_collection,
        acp_skill_lifecycle::export_skill_lock,
        acp_skill_lifecycle::export_skill_bundle,
        acp_skill_lifecycle::import_skill_bundle,
        acp_skill_lifecycle::read_project_skill_lock,
        acp_skill_lifecycle::write_project_skill_lock,
        acp_skill_lifecycle::check_project_skills,
        acp_skill_lifecycle::preview_project_skills,
        acp_skill_lifecycle::skill_drafts,
        acp_skill_lifecycle::edit_skill_draft,
        acp_skill_lifecycle::delete_skill_draft,
        acp_skill_lifecycle::package_skill_draft,
        acp_skill_lifecycle::export_skill_draft,
        acp_skill_lifecycle::trial_skill_draft,
        acp_mcp_skills::list_system_skills,
        acp_mcp_skills::preview_skill_management,
        acp_mcp_skills::apply_skill_management,
        acp_mcp_skills::preview_bulk_skill_adoption,
        acp_mcp_skills::apply_bulk_skill_adoption,
        acp_mcp_skills::list_global_system_skills,
        acp_mcp_skills::apply_global_system_skill,
        acp_mcp_skills::preview_system_skill,
        acp_usage_routes::get_usage,
        acp_usage_routes::refresh_usage,
        acp_usage_routes::update_preferences,
        acp_usage_routes::save_credential,
        acp_usage_routes::clear_credential,
        acp_workspace_routes::list_workspaces,
        acp_workspace_routes::create_workspace,
        acp_workspace_routes::get_workspace,
        acp_workspace_routes::update_workspace,
        acp_workspace_routes::delete_workspace,
        acp_workspace_routes::create_worktree,
        acp_workspace_routes::clean_work,
        acp_workspace_routes::list_outputs,
        acp_workspace_routes::get_git,
        acp_workspace_routes::get_git_diff,
        acp_workspace_routes::get_git_history,
        acp_git_routes::list_refs,
        acp_git_routes::list_stash,
        acp_git_routes::get_commit,
        acp_git_routes::get_commit_diff,
        acp_git_routes::change,
        acp_git_routes::ignore,
        acp_git_routes::commit,
        acp_git_routes::undo_commit,
        acp_git_routes::push,
        acp_git_routes::publish,
        acp_git_routes::pull,
        acp_git_routes::fetch,
        acp_git_routes::sync,
        acp_git_routes::checkout,
        acp_git_routes::create_branch,
        acp_git_routes::rename_branch,
        acp_git_routes::delete_branch,
        acp_git_routes::create_tag,
        acp_git_routes::delete_tag,
        acp_git_routes::merge,
        acp_git_routes::rebase,
        acp_git_routes::cherry_pick,
        acp_git_routes::progress,
        acp_git_routes::stash_push,
        acp_git_routes::stash_apply,
        acp_git_routes::stash_drop,
        acp_git_routes::init,
        acp_git_routes::add_remote,
        acp_git_routes::remove_remote,
        acp_workspace_routes::list_files,
        acp_workspace_routes::get_file,
        acp_workspace_routes::watch_files,
        workspace_lsp::workspace_servers,
        workspace_lsp::check_workspace_server,
        workspace_lsp::change_global_server,
        workspace_lsp::servers,
        workspace_lsp::check_server,
        workspace_lsp::server_status,
        workspace_lsp::change_server,
        workspace_lsp::definition,
        workspace_lsp::editor_query,
        workspace_lsp::diagnostic_events,
        acp_workspace_routes::save_text_file,
        acp_workspace_routes::save_binary_file,
        acp_workspace_routes::upload_file,
        acp_workspace_routes::copy_file,
        acp_workspace_routes::rename_file,
        acp_workspace_routes::delete_file,
        acp_workspace_routes::create_dir,
        acp_workspace_routes::list_host_directories,
        acp_workspace_routes::create_host_directory,
        resources::get_resources,
        resources::stop_process,
        resources::stop_all_sessions,
        resources::stop_all_lsp,
    ),
    components(schemas(
        GatewayStatus,
        GatewaySnapshot,
        resources::HostResourceSummary,
        resources::ProcessUsage,
        resources::AgentSessionResource,
        resources::LspServerResource,
        resources::SharedMcpResource,
        resources::WorkspaceResourceGroup,
        resources::ResourceTotals,
        resources::GatewayResourceSnapshot,
        resources::ManagedProcessKind,
        resources::StopResourceProcessRequest,
        resources::StopResourceProcessResponse,
        resources::StopBulkProcessesResponse,

        InstallJob,
        EmbeddingRuntimeStatus,
        EmbeddingProbe,
        EmbeddingCatalog,
        EmbeddingProfile,
        EmbeddingProfiles,
        EmbeddingPreset,
        ProfileSettings,
        ProfileRef,
        EmbeddingConfigView,
        SaveEmbeddingConfigRequest,
        SettingsMap,
        PutSettingRequest,
        acp_routes::PromptAcceptedResponse,
        acp_routes::DeployRegistryHarness,
        acp::PermissionMode,
        acp::McpAccessMode,
        acp::PresetCategory,
        acp::PresetAvailability,
        acp::HarnessConfig,
        acp::adapter_version::AdapterVersionState,
        acp::adapter_version::AdapterRunner,
        acp::runners::RunnerStatus,
        acp::runners::RunnerVersion,
        acp::runners::RunnerOffer,
        acp_runners::InstallRunner,
        acp_runners::RestoreRunner,
        acp::vendor_native::NativeCliOffer,
        acp_native::CheckNativeCli,
        acp_native::DeployNativeCli,
        acp::adapter_version::AdapterVerification,
        acp_versions::AdapterReleaseCheck,
        acp_versions::AdapterReleaseStatus,
        acp_versions::ApplyAdapterVersion,
        acp_versions::RestoreAdapterVersion,
        acp::HarnessInput,
        acp::HarnessPreset,
        acp::RegistryAgentEntry,
        acp::DiscoverHarnessesResult,
        acp::AgentInfo,
        acp::AgentCapabilitiesView,
        acp::AuthMethodView,
        acp::ProbeResult,
        acp::ConfigOptionChoice,
        acp::ConfigOption,
        acp::SessionModeInfo,
        acp::SessionModesState,
        acp::SessionModelInfo,
        acp::SessionModelsState,
        acp::AvailableCommand,
        acp::PlanEntry,
        acp::ToolCallLocation,
        acp::PermissionOption,
        acp::AgentQuestion,
        acp::QuestionChoice,
        acp::QuestionField,
        acp::QuestionFieldKind,
        acp::PendingPermission,
        acp::PermissionDecision,
        acp::QueuedPrompt,
        acp::UpdateQueuedPromptRequest,
        acp::ReorderQueuedPromptsRequest,
        acp::UsageInfo,
        acp::usage::UsageProviderId,
        acp::usage::UsageStatus,
        acp::usage::UsageFailureKind,
        acp::usage::RateLimitWindow,
        acp::usage::RateLimitBucket,
        acp::usage::ExtraUsageInfo,
        acp::usage::PrepaidBalance,
        acp::usage::PrepaidBalanceEntry,
        acp::usage::UsageMetadata,
        acp::usage::ProviderUsageSnapshot,
        acp::usage::UsagePercentageDisplay,
        acp::usage::StatusBarUsageMode,
        acp::usage::UsageWindowPreference,
        acp::usage::AccountUsagePreferences,
        acp::usage::ProviderCredentialStatus,
        acp::usage::AccountUsageState,
        acp::usage::RefreshUsageRequest,
        acp::usage::UpdateUsagePreferencesRequest,
        acp::usage::SaveUsageCredentialRequest,
        acp::SessionStatus,
        acp::SessionForkKind,
        acp::SessionForkedFrom,
        acp::SessionSummary,
        acp::StoredSessionEvent,
        acp::SessionEventsPage,
        acp::SessionDetail,
        acp::CreateSessionRequest,
        acp_routes::CreateAcpSessionRequest,
        acp::ResearchTask,
        acp::DistillationTriggerKind,
        acp::DistillationStatus,
        acp::DistilledWikiEntry,
        acp::WikiDistillationRecord,
        acp::DistillSessionRequest,
        acp::UpdateSessionRequest,
        acp::ForkSessionRequest,
        acp::RewindCheckpointReason,
        acp::RewindCheckpointStatus,
        acp::RewindSessionRequest,
        acp::RewindSessionResponse,
        acp::PromptFileMention,
        acp::PromptRequest,
        acp::SetConfigOptionRequest,
        acp::SetModeRequest,
        acp::SetModelRequest,
        acp::AcpGatewayEvent,
        acp::Workspace,
        acp::WorkspaceKind,
        acp::WorkspaceMount,
        acp::MountAccess,
        acp::MountSource,
        acp::CreateWorkspaceInput,
        acp::UpdateWorkspaceInput,
        acp::LspAccess,
        autonomics_lsp::DefinitionQuery,
        autonomics_lsp::Definition,
        autonomics_lsp::DefinitionResult,
        workspace_lsp::RegistryEntry,
        workspace_lsp::ChangeServer,
        workspace_lsp::install::InstallStatus,
        workspace_lsp::EditorQuery,
        workspace_lsp::EditorResult,
        acp::CreateWorktreeInput,
        acp::WorkspaceOutput,
        acp::ProducedOutput,
        acp::GitInfo,
        acp::GitDiffSummary,
        acp::GitChangedFile,
        acp::GitHistory,
        acp::GitHistoryCommit,
        acp::GitHistoryRef,
        acp::GitCommitStats,
        acp_workspace_routes::WorkspaceView,
        acp_workspace_routes::WorkspaceFileEntry,
        acp_workspace_routes::GitDiffResponse,
        acp::GitRefs, acp::GitStashEntry, acp::GitCommitDetail, acp::CommitInput, acp::PushInput,
        acp::PullInput, acp::FetchInput, acp::CheckoutInput, acp::CreateBranchInput,
        acp::DeleteRefInput, acp::CreateTagInput, acp::ProgressAction, acp::StashInput,
        acp_git_routes::GitOutput, acp_git_routes::ChangeRequest, acp_git_routes::ReferenceRequest,
        acp_git_routes::SyncRequest, acp_git_routes::PublishRequest, acp_git_routes::ProgressRequest,
        acp_git_routes::StashApplyRequest, acp_git_routes::InitRequest, acp_git_routes::RemoteRequest,
        acp_git_routes::RenameRequest, acp_git_routes::GitCommitCreated,
        acp_workspace_routes::CopyFileRequest,
        acp_workspace_routes::RenameFileRequest,
        acp_workspace_routes::CreateDirRequest,
        acp_workspace_routes::CreateHostDirectory,
        acp_workspace_routes::HostDirectory,
        acp_workspace_routes::HostDirectoryEntry,
    )),
    tags(
        (name = "tasks", description = "Project task trees, acceptance history and ACP execution attempts"),
        (name = "gateway", description = "Daemon lifecycle and health"),
        (name = "acp", description = "Independent external ACP harnesses and interactive sessions"),
        (name = "hydration", description = "Frontend state bootstrap and SSE"),


        (name = "embedding", description = "Embedding configuration for research data"),
        (name = "settings", description = "Display settings"),
    ),
    modifiers(&BearerSecurityAddon)
)]
pub(crate) struct ApiDoc;

/// Mount prefixes whose router is only guarded when a token is configured.
const OPTIONALLY_AUTHENTICATED: &[&str] = &["/api/v1/bib/", "/api/v1/wiki/"];

impl ApiDoc {
    /// Match the optional environment-token guard on the bibliography and
    /// wiki routers: without a token those routes accept anonymous requests.
    pub(crate) fn for_server(optional_auth_required: bool) -> utoipa::openapi::OpenApi {
        let mut doc = Self::openapi();
        if !optional_auth_required {
            for (path, item) in &mut doc.paths.paths {
                if path.starts_with("/api/v1/wiki/") && super::router::is_managed_wiki_path(path) {
                    continue;
                }
                if !OPTIONALLY_AUTHENTICATED
                    .iter()
                    .any(|prefix| path.starts_with(prefix))
                {
                    continue;
                }
                for operation in [
                    &mut item.get,
                    &mut item.post,
                    &mut item.put,
                    &mut item.patch,
                    &mut item.delete,
                    &mut item.head,
                    &mut item.options,
                    &mut item.trace,
                ]
                .into_iter()
                .flatten()
                {
                    operation
                        .security
                        .get_or_insert_with(Vec::new)
                        .push(SecurityRequirement::default());
                }
            }
        }
        doc
    }
}

struct BearerSecurityAddon;

impl Modify for BearerSecurityAddon {
    fn modify(&self, openapi: &mut utoipa::openapi::OpenApi) {
        openapi.merge(api_server::bib_openapi::BibliographyApiDoc::openapi());
        openapi.merge(api_server::wiki_openapi::WikiApiDoc::openapi());
        let security = vec![SecurityRequirement::new(
            "bearer_auth",
            Vec::<String>::new(),
        )];
        for path_item in openapi.paths.paths.values_mut() {
            for operation in [
                &mut path_item.get,
                &mut path_item.put,
                &mut path_item.post,
                &mut path_item.delete,
                &mut path_item.options,
                &mut path_item.head,
                &mut path_item.patch,
                &mut path_item.trace,
            ]
            .into_iter()
            .flatten()
            {
                operation.security = Some(security.clone());
            }
        }
        let components = openapi.components.get_or_insert_with(Default::default);
        components.add_security_scheme(
            "bearer_auth",
            SecurityScheme::Http(
                HttpBuilder::new()
                    .scheme(HttpAuthScheme::Bearer)
                    .bearer_format("opaque")
                    .description(Some(
                    "Gateway bearer token. The daemon writes it to gateway.token unless AUTONOMICS_HTTP_API_TOKEN is set."
                        .to_string(),
                    ))
                    .build(),
            ),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wiki_documentation_is_merged_without_operation_id_clashes() {
        let doc = serde_json::to_value(ApiDoc::for_server(true)).unwrap();
        let paths = doc["paths"].as_object().unwrap();
        // The merge must carry the api-server wiki contract over verbatim;
        // count against that doc instead of a hardcoded size so the two
        // cannot drift apart again.
        let wiki_doc =
            serde_json::to_value(api_server::wiki_openapi::WikiApiDoc::openapi()).unwrap();
        let wiki_contract = wiki_doc["paths"].as_object().unwrap();
        let expected_wiki_operations: usize = wiki_contract
            .values()
            .map(|item| {
                item.as_object()
                    .unwrap()
                    .iter()
                    .filter(|(_, operation)| operation["operationId"].is_string())
                    .count()
            })
            .sum();
        let wiki: Vec<_> = paths
            .iter()
            .filter(|(path, _)| path.starts_with("/api/v1/wiki/"))
            .collect();
        assert_eq!(
            wiki.len(),
            wiki_contract.len(),
            "wiki paths missing from the merged doc"
        );
        let mut ids = std::collections::BTreeSet::new();
        let mut operations = 0;
        let mut wiki_operations = 0;
        for (path, item) in paths {
            for (method, operation) in item.as_object().unwrap() {
                let Some(id) = operation["operationId"].as_str() else {
                    continue;
                };
                operations += 1;
                if path.starts_with("/api/v1/wiki/") {
                    wiki_operations += 1;
                    assert!(id.starts_with("wiki_"), "{method} {path}: {id}");
                    assert!(
                        operation["tags"][0] == "wiki"
                            || operation["tags"][0]
                                .as_str()
                                .is_some_and(|t| t.starts_with("wiki-")),
                        "{method} {path}: {:?}",
                        operation["tags"]
                    );
                }
                assert!(ids.insert(id), "duplicate operationId {id}");
            }
        }
        assert_eq!(wiki_operations, expected_wiki_operations);
        assert!(ids.len() >= operations);
        let tags: Vec<_> = doc["tags"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|t| t["name"].as_str())
            .filter(|t| t.starts_with("wiki"))
            .collect();
        assert_eq!(
            tags,
            [
                "wiki",
                "wiki-entries",
                "wiki-versions",
                "wiki-search",
                "wiki-links",
                "wiki-attachments",
                "wiki-artifacts",
                "wiki-cells"
            ]
        );
    }

    #[test]
    fn optional_auth_matches_server_configuration() {
        let optional = serde_json::to_value(ApiDoc::for_server(false)).unwrap();
        let required = serde_json::to_value(ApiDoc::for_server(true)).unwrap();
        let operation = |doc: &serde_json::Value, path: &str| {
            doc["paths"][path]["get"]["security"]
                .as_array()
                .unwrap_or_else(|| panic!("missing GET security metadata for {path}"))
                .clone()
        };
        assert!(
            operation(&optional, "/api/v1/bib/articles")
                .iter()
                .any(|rule| rule == &serde_json::json!({}))
        );
        assert!(
            !operation(&required, "/api/v1/bib/articles")
                .iter()
                .any(|rule| rule == &serde_json::json!({}))
        );
        assert!(
            !operation(&optional, "/api/v1/wiki/search/semantic/v2")
                .iter()
                .any(|rule| rule == &serde_json::json!({}))
        );
        for path in [
            "/api/v1/wiki/entries",
            "/api/v1/wiki/search",
            "/api/v1/wiki/entries/{id}/attachments/{attachment_id}/raw",
        ] {
            assert!(
                operation(&optional, path)
                    .iter()
                    .any(|rule| rule == &serde_json::json!({})),
                "{path} should accept anonymous requests without a token"
            );
            assert!(
                !operation(&required, path)
                    .iter()
                    .any(|rule| rule == &serde_json::json!({})),
                "{path} should require auth with a token"
            );
        }
        assert!(
            !operation(&optional, "/api/v1/acp/sessions")
                .iter()
                .any(|rule| rule == &serde_json::json!({}))
        );
    }
}
