//! The models and options that the instance suggests (`@usine/core/agent/model-catalog`).

use std::collections::BTreeMap;

use serde::Deserialize;

use crate::api::types::EFFORT_OPTION;

/// A value that an option suggests.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
pub struct ModelOptionChoice {
    /// The value that the harness gets.
    pub id: String,
    pub label: String,
    #[serde(default)]
    pub description: Option<String>,
    /// Whether the harness uses this value when it gets none.
    #[serde(default)]
    pub default: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ModelOption {
    /// An option with suggested values. It accepts any other text.
    Select {
        id: String,
        choices: Vec<ModelOptionChoice>,
    },
    /// An option of a kind that this app has no control for.
    #[serde(other)]
    Other,
}

/// A model that the catalog knows, and its options.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
pub struct CatalogModel {
    pub id: String,
    pub label: String,
    pub options: Vec<ModelOption>,
}

/// The models of one harness. `options` are those of a model that `models` doesn't list.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
struct HarnessModels {
    options: Vec<ModelOption>,
    models: Vec<CatalogModel>,
}

/// The models and options to suggest, by harness, from `GET /api/configuration/models`. The app
/// suggests them and accepts any other text. The default is empty: an instance that doesn't answer
/// has no suggestions.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize)]
#[serde(transparent)]
pub struct ModelCatalog(BTreeMap<String, HarnessModels>);

impl ModelCatalog {
    /// Returns the models to suggest for `harness`.
    pub fn models(&self, harness: &str) -> &[CatalogModel] {
        self.0.get(harness).map_or(&[], |entry| &entry.models)
    }

    /// Returns the model that replaces `model` when the harness changes from `previous` to `next`:
    /// the first one of `next`, or an empty text if it has none. Returns `None` if `model` stays,
    /// because the operator typed one that `previous` doesn't list.
    pub fn replacement_model(&self, previous: &str, next: &str, model: &str) -> Option<&str> {
        let model = model.trim();
        let mut listed = self.models(previous).iter();
        if previous == next || !model.is_empty() && !listed.any(|entry| entry.id == model) {
            return None;
        }
        Some(self.models(next).first().map_or("", |first| &first.id))
    }

    /// Returns the efforts to suggest for `model`: its own, or those of `harness` if it's unlisted.
    pub fn effort_choices(&self, harness: &str, model: &str) -> &[ModelOptionChoice] {
        let Some(entry) = self.0.get(harness) else {
            return &[];
        };
        let listed = entry.models.iter().find(|entry| entry.id == model.trim());
        let options = listed.map_or(&entry.options, |model| &model.options);
        let efforts = options.iter().find_map(|option| match option {
            ModelOption::Select { id, choices } if id == EFFORT_OPTION => Some(choices.as_slice()),
            _ => None,
        });
        efforts.unwrap_or_default()
    }
}

/// Returns the label of the choice that leaves the effort to the harness, such as `Default (Low)`,
/// or `Default` if `choices` don't name the one that the harness uses then.
pub fn default_label(choices: &[ModelOptionChoice]) -> String {
    let default = choices.iter().find(|choice| choice.default);
    default.map_or_else(
        || "Default".to_owned(),
        |choice| format!("Default ({})", choice.label),
    )
}

/// Returns the label of `effort` among `choices`, or `effort` as it is if they don't list it.
pub fn effort_label<'a>(choices: &'a [ModelOptionChoice], effort: &'a str) -> &'a str {
    let choice = choices.iter().find(|choice| choice.id == effort);
    choice.map_or(effort, |choice| &choice.label)
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::{ModelCatalog, default_label, effort_label};

    const CASES: &str = include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../packages/core/test/fixtures/model-options.json"
    ));

    /// Catches a control that offers something else than the web app for the same catalog entry.
    #[test]
    fn offers_what_the_web_app_offers() {
        let cases: Value = serde_json::from_str(CASES).expect("the shared cases");
        let catalog: ModelCatalog =
            serde_json::from_value(cases["catalog"].clone()).expect("a catalog");
        let text = |value: &Value| value.as_str().expect("a text").to_owned();
        let controls = cases["controls"].as_array().expect("controls");
        assert!(!controls.is_empty());
        for case in controls {
            let name = &case["name"];
            let [harness, model] = ["harness", "model"].map(|field| text(&case["brain"][field]));
            let models = catalog.models(&harness).iter();
            let models: Vec<_> = models.map(|model| model.id.as_str()).collect();
            assert_eq!(json!(models), case["models"], "{name}");
            let choices = catalog.effort_choices(&harness, &model);
            let default = default_label(choices);
            assert_eq!(json!(default), case["default"], "{name}");
            let effort = case["brain"]["effort"].as_str();
            let shown = effort.map_or(&*default, |effort| effort_label(choices, effort));
            assert_eq!(json!(shown), case["shown"], "{name}");
            let choices = choices.iter().map(|choice| {
                json!({
                    "id": choice.id,
                    "label": choice.label,
                    "description": choice.description,
                })
            });
            assert_eq!(Value::Array(choices.collect()), case["choices"], "{name}");
        }
    }
}
