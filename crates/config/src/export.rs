//! Export and import of the persisted configuration as one document
//! (TOML or JSON), so a configuration can be versioned, reviewed and
//! moved between machines.

use std::sync::Arc;

use serde_json::{Map, Value};

use crate::store::{is_redacted, read_section, scope, write_section};
use crate::{ConfigError, ConfigStore, REDACTED, Result};

impl ConfigStore {
    pub fn export(&self, include_secrets: bool) -> Result<Value> {
        let mut sections = Map::new();
        for spec in crate::sections::SECTIONS {
            let values = self.section(spec.namespace)?;
            let values: Map<String, Value> = if include_secrets {
                values
            } else {
                values
                    .into_iter()
                    .map(|(key, value)| {
                        let secret = spec.field(&key).is_some_and(|f| f.secret);
                        let value = if secret && !value.is_null() {
                            Value::String(REDACTED.to_string())
                        } else {
                            value
                        };
                        (key, value)
                    })
                    .collect()
            };
            sections.insert(spec.namespace.to_string(), Value::Object(values));
        }
        Ok(serde_json::json!({ "sections": sections }))
    }

    /// Write an exported document into the database in one transaction.
    /// With `replace`, stored sections are overwritten wholesale; with
    /// `merge`, only the fields present in the document are written.
    /// `<redacted>` placeholders preserve the stored secret. Retired sections
    /// in older exports are ignored so the remaining settings can be imported.
    pub fn import(&self, document: &Value, replace: bool) -> Result<ImportReport> {
        let document = document.clone();
        let secrets = Arc::clone(&self.secrets);
        self.with_conn_cfg(move |handle| async move {
            let object = document
                .as_object()
                .ok_or_else(|| ConfigError::Invalid("configuration must be a table".into()))?;
            let mut report = ImportReport::default();
            let mut conn = handle.connect().await?;
            let tx = conn.transaction().await?;
            if let Some(Value::Object(sections)) = object.get("sections") {
                for (namespace, values) in sections {
                    if matches!(
                        namespace.as_str(),
                        "runtime.agent" | "runtime.memory" | "runtime.oauth"
                    ) {
                        continue;
                    }
                    let values = values.as_object().ok_or_else(|| {
                        ConfigError::Invalid(format!("{namespace} must be a table"))
                    })?;
                    let spec = crate::sections::spec(namespace)?;
                    // `replace` drops stored fields the document omits;
                    // `merge` keeps them.
                    let previous = read_section(&tx, namespace).await?;
                    let mut stored = if replace {
                        Map::new()
                    } else {
                        previous.clone()
                    };
                    let mut writes: Vec<(String, Value)> = Vec::new();
                    for (key, value) in values {
                        let field = spec.field(key).ok_or_else(|| {
                            ConfigError::UnknownField(namespace.clone(), key.clone())
                        })?;
                        if field.secret && is_redacted(value) {
                            if let Some(existing) = previous.get(key) {
                                stored.insert(key.clone(), existing.clone());
                                report.kept_secrets += 1;
                            }
                            continue;
                        }
                        if value.is_null() {
                            stored.remove(key);
                            continue;
                        }
                        writes.push((key.clone(), value.clone()));
                    }
                    for (key, value) in &writes {
                        stored.insert(key.clone(), value.clone());
                    }
                    crate::sections::validate_values(namespace, &stored)?;
                    for (key, value) in writes {
                        if spec.field(&key).is_some_and(|f| f.secret) {
                            stored.insert(
                                key.clone(),
                                Value::String(secrets.protect(
                                    &scope(namespace, "", &key),
                                    value.as_str().unwrap_or(""),
                                )),
                            );
                        }
                    }
                    write_section(&tx, namespace, &stored).await?;
                    report.sections.push(namespace.clone());
                }
            }
            tx.commit().await?;
            Ok(report)
        })
    }
}

/// What an import wrote.
#[derive(Debug, Default, Clone, PartialEq, Eq, serde::Serialize)]
pub struct ImportReport {
    /// Sections that were written.
    pub sections: Vec<String>,
    /// Secrets left as they were because the document held a placeholder.
    pub kept_secrets: usize,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn redacted_round_trip_preserves_active_secrets_and_ignores_retired_settings() {
        let source = ConfigStore::open_in_memory().unwrap();
        source
            .set_field("external.resources", "pubmed_api_key", json!("private"))
            .unwrap();
        source
            .set_field("runtime.display", "collapse_thinking", json!(true))
            .unwrap();
        let mut exported = source.export(false).unwrap();
        assert_eq!(
            exported["sections"]["external.resources"]["pubmed_api_key"],
            REDACTED
        );
        assert!(exported.get("providers").is_none());
        assert!(exported.get("model_groups").is_none());
        exported["sections"]["runtime.oauth"] = json!({ "gemini_client_secret": "legacy" });
        exported["providers"] = json!([{ "name": "legacy" }]);
        let target = ConfigStore::open_in_memory().unwrap();
        target
            .set_field("external.resources", "pubmed_api_key", json!("existing"))
            .unwrap();
        assert_eq!(target.import(&exported, true).unwrap().kept_secrets, 1);
        assert_eq!(
            target.section("external.resources").unwrap()["pubmed_api_key"],
            "existing"
        );
        assert_eq!(
            target.section("runtime.display").unwrap()["collapse_thinking"],
            true
        );
        assert!(
            target.export(true).unwrap()["sections"]
                .get("runtime.oauth")
                .is_none()
        );
    }

    #[test]
    fn an_invalid_document_is_atomic() {
        let store = ConfigStore::open_in_memory().unwrap();
        let bad = json!({ "sections": {
            "runtime.display": { "chat_only": true },
            "runtime.http": { "connect_timeout_secs": 0 },
        }});
        assert!(store.import(&bad, false).is_err());
        assert!(store.section("runtime.display").unwrap().is_empty());
    }

    #[test]
    fn replace_drops_fields_the_document_omits() {
        let store = ConfigStore::open_in_memory().unwrap();
        store
            .set_field("runtime.display", "chat_only", json!(true))
            .unwrap();
        store
            .import(
                &json!({"sections": {"runtime.display": {"collapse_tool_calls": true}}}),
                true,
            )
            .unwrap();
        let display = store.section("runtime.display").unwrap();
        assert_eq!(display["collapse_tool_calls"], true);
        assert!(display.get("chat_only").is_none());
    }
}
