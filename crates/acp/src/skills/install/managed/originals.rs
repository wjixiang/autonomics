//! Preserve every independent source when adopting and restore it on release.

use super::*;

impl OriginalSkill {
    fn path(&self) -> &Path {
        match self {
            Self::Folder { path, .. } | Self::Alias { path, .. } => path,
        }
    }
}

fn owns_placement_at(placement: &RecordedPlacement, path: &Path, canonical: &Path) -> bool {
    match placement.mode {
        PlacementMode::Symlink => links_to(path, canonical),
        PlacementMode::Copy => !path.is_symlink() && tree_is(path, placement.digest.as_deref()),
        PlacementMode::Canonical => false,
    }
}

impl SkillManagement {
    pub(super) fn originals_dir(&self) -> Result<PathBuf> {
        let dir = resolved_directory(&self.ledger_dir)?.join("originals");
        if resolved_directory(&dir)? != dir {
            return Err(AcpError::Conflict(
                "The skill backup directory moved.".into(),
            ));
        }
        Ok(dir)
    }

    pub(super) fn capture_originals(
        &self,
        primary: &Path,
        preview: &SkillManagementPreview,
        replacements: &BTreeMap<PathBuf, String>,
        journal: &mut Journal,
    ) -> Result<Vec<OriginalSkill>> {
        let dir = self.originals_dir()?;
        let mut originals = Vec::new();
        for link in &preview.links {
            let path = &link.path;
            let digest = if path == primary {
                &preview.digest
            } else if let Some(digest) = replacements.get(path) {
                digest
            } else {
                if resolves_skill_link(path, primary) {
                    originals.push(OriginalSkill::Alias {
                        path: path.clone(),
                        target: std::fs::read_link(path)
                            .map_err(|err| storage("skill-originals", err))?,
                    });
                }
                continue;
            };
            if dir.starts_with(path) || resolved_directory(path)? != *path {
                return Err(bulk_group_changed());
            }
            let snapshot = uuid::Uuid::new_v4();
            let destination = dir.join(snapshot.to_string());
            library::place_tree(
                &self.ledger_dir,
                journal,
                path,
                &destination,
                digest,
                PlacementMode::Copy,
            )?;
            originals.push(OriginalSkill::Folder {
                path: path.clone(),
                snapshot,
                digest: digest.clone(),
            });
        }
        Ok(originals)
    }

    pub(in crate::skills::install) fn return_preview(
        &self,
        ledger: &Ledger,
        record: &ManagedSkillInstall,
    ) -> Result<Vec<PathBuf>> {
        self.return_plan(ledger, record).map(|(paths, _)| paths)
    }

    fn return_plan(
        &self,
        ledger: &Ledger,
        record: &ManagedSkillInstall,
    ) -> Result<(Vec<PathBuf>, Option<String>)> {
        let SkillInstallSource::Adopted { former_path } = &record.source else {
            return Err(invalid("skill-not-adopted", &record.name));
        };
        let root = resolved_directory(&self.root)?;
        if !record.scope.is_global()
            || record.destination_identity != SkillScope::Global.identity(&self.home)
            || !is_valid_skill_name(&record.name)
            || record.canonical_path != root.join(&record.name)
            || resolved_directory(&record.canonical_path)? != record.canonical_path
            || !ledger.installs.contains(record)
        {
            return Err(bulk_group_changed());
        }
        let working_digest = match inspect_path(&record.canonical_path) {
            PathState::Missing => None,
            PathState::Present(meta) if meta.is_dir() && !meta.is_symlink() => {
                Some(package_digest(&record.canonical_path)?)
            }
            _ => return Err(bulk_group_changed()),
        };
        // Older ledgers prove the primary source only. Never infer other
        // original folders from links that could have been added later.
        let mut paths = vec![former_path.clone()];
        let mut primary_saved = false;
        if let Some(originals) = ledger.adopted_originals.get(&record.name) {
            let dir = self.originals_dir()?;
            for original in originals {
                if original.path() != former_path {
                    paths.push(original.path().to_owned());
                }
                if let OriginalSkill::Folder {
                    path,
                    snapshot,
                    digest,
                } = original
                {
                    primary_saved |= path == former_path;
                    let saved = dir.join(snapshot.to_string());
                    if resolved_directory(&saved)? != saved || !tree_is(&saved, Some(digest)) {
                        return Err(AcpError::Conflict(format!(
                            "Could not verify the original copy of {}.",
                            original.path().display()
                        )));
                    }
                }
            }
        }
        if working_digest.is_none() && !primary_saved {
            return Err(AcpError::Conflict(
                "The working copy is missing and no original snapshot is available.".into(),
            ));
        }
        let mut destinations: BTreeMap<_, _> = paths.iter().map(|path| (path, None)).collect();
        for placement in &record.placements {
            destinations.insert(&placement.skill_path, Some(placement));
        }
        for (path, placement) in destinations {
            let Some(parent) = path.parent() else {
                return Err(bulk_group_changed());
            };
            if !path.is_absolute()
                || path.starts_with(&root)
                || resolved_directory(parent)? != parent
            {
                return Err(bulk_group_changed());
            }
            if matches!(inspect_path(path), PathState::Missing) {
                continue;
            }
            if !placement.is_some_and(|p| owns_placement_at(p, path, &record.canonical_path)) {
                return Err(AcpError::Conflict(format!(
                    "Cannot return the skill while {} is occupied or modified.",
                    path.display()
                )));
            }
        }
        Ok((paths, working_digest))
    }

    fn restore_original(
        &self,
        original: OriginalSkill,
        primary: &Path,
        restored_working_copy: bool,
        journal: &mut Journal,
    ) -> Result<()> {
        match original {
            OriginalSkill::Folder {
                path,
                snapshot,
                digest,
            } => {
                let saved = self.originals_dir()?.join(snapshot.to_string());
                if path != primary || !restored_working_copy {
                    library::place_tree(
                        &self.ledger_dir,
                        journal,
                        &saved,
                        &path,
                        &digest,
                        PlacementMode::Canonical,
                    )?;
                }
                self.back_up_package(&saved, &digest, journal)?;
            }
            OriginalSkill::Alias { path, target } => {
                let parent = path.parent().ok_or_else(bulk_group_changed)?;
                std::fs::create_dir_all(parent).map_err(|err| storage("skill-return-link", err))?;
                step(
                    &self.ledger_dir,
                    journal,
                    JournalStep::RestoredLink {
                        path: path.clone(),
                        target: target.clone(),
                    },
                )?;
                make_symlink(&target, &path, true)
                    .map_err(|err| storage("skill-return-link", err))?;
                if !resolves_skill_link(&path, primary) {
                    return Err(bulk_group_changed());
                }
            }
        }
        Ok(())
    }

    pub(in crate::skills::install) fn return_skill(
        &self,
        mut ledger: Ledger,
        record: &ManagedSkillInstall,
        operation_id: String,
    ) -> Result<()> {
        let (paths, working_digest) = self.return_plan(&ledger, record)?;
        let primary = &paths[0];
        let mut journal = Journal {
            id: operation_id,
            name: record.name.clone(),
            destination_identity: record.destination_identity.clone(),
            canonical_path: record.canonical_path.clone(),
            started_at: chrono::Utc::now().timestamp_millis(),
            steps: Vec::new(),
        };
        write_journal(&self.ledger_dir, &journal)?;
        let result = (|| {
            let mut removed = BTreeSet::new();
            for placement in &record.placements {
                let path = &placement.skill_path;
                if !removed.insert(path) || matches!(inspect_path(path), PathState::Missing) {
                    continue;
                }
                let backup = self.back_up(path, &mut journal)?;
                if !owns_placement_at(placement, &backup, &record.canonical_path) {
                    return Err(bulk_group_changed());
                }
            }
            // The primary takes the user's current edited version. Every
            // other folder gets its own pre-adoption content.
            if let Some(digest) = &working_digest {
                library::place_tree(
                    &self.ledger_dir,
                    &mut journal,
                    &record.canonical_path,
                    primary,
                    digest,
                    PlacementMode::Canonical,
                )?;
            }
            if let Some(originals) = ledger.adopted_originals.remove(&record.name) {
                for original in originals {
                    self.restore_original(
                        original,
                        primary,
                        working_digest.is_some(),
                        &mut journal,
                    )?;
                }
            }
            if let Some(digest) = &working_digest {
                self.back_up_package(&record.canonical_path, digest, &mut journal)?;
            } else if !matches!(inspect_path(&record.canonical_path), PathState::Missing) {
                return Err(bulk_group_changed());
            }
            ledger.installs.retain(|item| item != record);
            ledger.library.remove(&record.name);
            ledger
                .receipts
                .insert(journal.id.clone(), record.name.clone());
            write_ledger(&self.ledger_dir, &ledger)
        })();
        self.finish(&journal, result.is_ok());
        result
    }
}
