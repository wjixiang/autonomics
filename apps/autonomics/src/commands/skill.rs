//! Implementation of `autonomics skill` (`list`, `export`, `install`).

use std::collections::BTreeMap;
use std::path::PathBuf;

use acp::skills::is_skill_install_provider_id;
use acp::skills::list_installed;
use acp::skills::system::{SYSTEM_SKILLS, SystemSkill, export_system_skill, find_system_skill};
use color_eyre::eyre::{bail, eyre};
use serde_json::json;

use crate::cli::{SkillAction, SkillArgs, SkillExportArgs, SkillInstallArgs, SkillListArgs};

pub fn run_skill(args: SkillArgs) -> color_eyre::Result<()> {
    match args.action {
        SkillAction::List(list) => run_list(list),
        SkillAction::Export(export) => run_export(export),
        SkillAction::Install(install) => {
            let runtime = tokio::runtime::Runtime::new()
                .map_err(|e| eyre!("failed to build tokio runtime: {e}"))?;
            runtime.block_on(run_install(install))
        }
    }
}

fn select_skills(requested: &[String]) -> color_eyre::Result<Vec<&'static SystemSkill>> {
    if requested.is_empty() {
        return Ok(SYSTEM_SKILLS.iter().collect());
    }
    let mut selected = Vec::with_capacity(requested.len());
    for id in requested {
        let Some(skill) = find_system_skill(id) else {
            let available: Vec<_> = SYSTEM_SKILLS.iter().map(|s| s.id).collect();
            bail!(
                "unknown bundled skill `{id}`; available skills: {}",
                available.join(", ")
            );
        };
        if !selected
            .iter()
            .any(|existing: &&SystemSkill| existing.id == skill.id)
        {
            selected.push(skill);
        }
    }
    Ok(selected)
}

fn ledger_dir() -> PathBuf {
    let config = gateway::RuntimeConfig::builder().build();
    config.data_dir.join("acp-state").join("skills")
}

fn user_home() -> color_eyre::Result<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .ok_or_else(|| eyre!("cannot determine home directory (HOME/USERPROFILE unset)"))
}

fn run_list(args: SkillListArgs) -> color_eyre::Result<()> {
    let installed = list_installed(&ledger_dir()).unwrap_or_default();
    let installed_map: BTreeMap<&str, &acp::skills::ManagedSkillInstall> = installed
        .iter()
        .filter(|item| item.scope.is_global())
        .filter_map(|item| match &item.source {
            acp::skills::SkillInstallSource::System { id, .. } => Some((id.as_str(), item)),
            _ => None,
        })
        .collect();

    if args.json {
        let rows: Vec<_> = SYSTEM_SKILLS
            .iter()
            .map(|skill| {
                let record = installed_map.get(skill.id);
                let installed_version = record.and_then(|item| match &item.source {
                    acp::skills::SkillInstallSource::System { version, .. } => {
                        Some(version.as_str())
                    }
                    _ => None,
                });
                let placements: Vec<_> = record
                    .map(|item| {
                        item.placements
                            .iter()
                            .map(|p| json!({ "provider": p.provider, "path": p.skill_path }))
                            .collect()
                    })
                    .unwrap_or_default();
                json!({
                    "id": skill.id,
                    "version": skill.version,
                    "integration": skill.integration,
                    "access": skill.access,
                    "api_modules": skill.api_modules,
                    "files": skill.file_paths,
                    "installed_version": installed_version,
                    "placements": placements,
                })
            })
            .collect();
        println!("{}", serde_json::to_string_pretty(&rows)?);
        return Ok(());
    }

    for skill in SYSTEM_SKILLS {
        let installed_label = installed_map
            .get(skill.id)
            .and_then(|item| match &item.source {
                acp::skills::SkillInstallSource::System { version, .. } => {
                    Some(format!("installed {version}"))
                }
                _ => None,
            })
            .unwrap_or_else(|| "not installed".into());
        println!(
            "{}\t{}\t{:?}\t{}\t[{}]\t{}",
            skill.id,
            skill.version,
            skill.integration,
            installed_label,
            skill.api_modules.join(","),
            skill.file_paths.join(", ")
        );
    }
    Ok(())
}

fn run_export(args: SkillExportArgs) -> color_eyre::Result<()> {
    let skills = select_skills(&args.skills)?;
    std::fs::create_dir_all(&args.dir)?;
    for skill in skills {
        let dest = export_system_skill(skill, &args.dir)?;
        println!(
            "exported {} ({}) -> {} ({} files)",
            skill.id,
            skill.version,
            dest.display(),
            skill.file_paths.len()
        );
    }
    Ok(())
}

async fn run_install(args: SkillInstallArgs) -> color_eyre::Result<()> {
    let skills = select_skills(&args.skills)?;
    for provider in &args.providers {
        if !is_skill_install_provider_id(provider) {
            bail!("unsupported skill provider `{provider}`");
        }
    }
    let home = user_home()?;
    let ledger = ledger_dir();
    let env: BTreeMap<String, String> = std::env::vars().collect();
    for skill in skills {
        let (state, placements) = acp::skills::install::install_bundled_skill_global(
            home.clone(),
            ledger.clone(),
            env.clone(),
            skill.id,
            &args.providers,
        )
        .await
        .map_err(|err| eyre!("failed to install `{}`: {err}", skill.id))?;
        let version = state.version.as_deref().unwrap_or(skill.version);
        println!("installed {} ({version})", skill.id);
        for placement in placements {
            println!(
                "  [{:?}] {}: {}",
                placement.action,
                placement.provider,
                placement.path.display()
            );
        }
    }
    Ok(())
}
