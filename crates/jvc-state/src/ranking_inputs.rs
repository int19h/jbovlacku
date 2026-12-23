//! The public facts that ranking one word reads, as two wire objects.
//!
//! The server projects them from its evaluation. A client builds a small
//! `Evaluation` from them, attaches its private overlay, and calls the same
//! ranking code. The result is the same only while the objects carry every
//! field that ranking reads:
//!
//! - `selected_view`, `available`, and `reasons`
//! - in the view policy: `calculation`, `H`, `alpha`, `work`, the `identity`
//!   and `q` of each root, and the `identity` of each exclusion
//! - in a publication of the word: `id`, `kind`, `language`, `assignment`,
//!   `eligible`, `content_available`, and `status`
//! - whether the receipt of a publication is `effective`
//! - the judgments on those publications and on their rafsi assignments
//! - `lifecycle.key_actor` and `lifecycle.suspended`
//! - in a trust rule: `actor`, `subject`, `scope`, and `values`
//!
//! If ranking reads a new field, that field needs a place here.
//! `crates/jvc-runtime/tests/ranking_inputs.rs` compares both paths.
use super::*;
use serde_json::json;

const VERSION: u8 = 1;

/// The part that is the same for every word.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct RankingBase {
    pub version: u8,
    pub view: String,
    pub available: bool,
    pub reasons: BTreeSet<String>,
    /// Null when the evaluation has no policy for the view.
    #[serde(deserialize_with = "Option::deserialize")]
    pub policy: Option<RankingPolicy>,
    /// Only the keys that belong to another key's person. Every other key is
    /// its own person.
    pub key_actor: BTreeMap<String, String>,
    pub suspended: BTreeMap<String, BTreeSet<String>>,
    /// The rules whose scope names no word.
    pub trust: Vec<RankingRule>,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct RankingPolicy {
    pub calculation: String,
    #[serde(rename = "H")]
    pub h: Ratio,
    pub alpha: Ratio,
    pub work: u64,
    pub roots: Vec<RankingRoot>,
    pub excluded: Vec<String>,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct RankingRoot {
    pub identity: String,
    pub q: Ratio,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Ratio {
    pub numerator: i64,
    pub denominator: i64,
}
/// The field order gives the wire order of a rule list.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
pub struct RankingRule {
    pub actor: String,
    pub subject: String,
    pub scope: RankingScope,
    pub values: BTreeSet<String>,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
pub struct RankingScope {
    pub kind: String,
    pub word: String,
    pub language: String,
}

/// The part that belongs to one word.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct WordInputs {
    pub version: u8,
    /// Every publication of the word, sorted by ID. Ranking skips some of
    /// them, but the people of a ranking context come from all of them.
    pub publications: Vec<RankingPublication>,
    /// By publication ID or rafsi assignment ID, and then by person.
    pub judgments: BTreeMap<String, BTreeMap<String, Judgment>>,
    /// The rules whose scope names this word.
    pub trust: Vec<RankingRule>,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct RankingPublication {
    pub id: String,
    pub kind: String,
    #[serde(deserialize_with = "Option::deserialize")]
    pub language: Option<String>,
    #[serde(deserialize_with = "Option::deserialize")]
    pub assignment: Option<String>,
    pub eligible: Eligibility,
    pub content_available: bool,
    pub status: Status,
    /// The receipt interpretation of the publication is `effective`.
    pub effective: bool,
}

fn text(value: ValueView) -> String {
    value.as_str().unwrap_or_default().into()
}
/// A valid view body always has both integers. Ranking refuses a zero
/// denominator, as it refuses an absent one.
fn ratio(value: ValueView) -> Ratio {
    Ratio {
        numerator: value.index("numerator").as_i64().unwrap_or(0),
        denominator: value.index("denominator").as_i64().unwrap_or(0),
    }
}

impl Evaluation {
    pub fn ranking_base(&self) -> RankingBase {
        RankingBase {
            version: VERSION,
            view: self.selected_view.clone(),
            available: self.available,
            reasons: self.reasons.clone(),
            policy: self.policy.as_ref().map(|policy| {
                let policy = policy.view();
                let items = |name| policy.index(name).as_array().into_iter().flatten();
                RankingPolicy {
                    calculation: text(policy.index("calculation")),
                    h: ratio(policy.index("H")),
                    alpha: ratio(policy.index("alpha")),
                    work: policy.index("work").as_u64().unwrap_or(0),
                    roots: items("roots")
                        .map(|root| RankingRoot {
                            identity: text(root.index("identity")),
                            q: ratio(root.index("q")),
                        })
                        .collect(),
                    excluded: items("excluded")
                        .map(|item| text(item.index("identity")))
                        .collect(),
                }
            }),
            key_actor: self
                .lifecycle
                .key_actor
                .iter()
                .filter(|(key, actor)| key != actor)
                .map(|(key, actor)| (key.clone(), actor.clone()))
                .collect(),
            suspended: self.lifecycle.suspended.clone(),
            trust: self.ranking_rules("*"),
        }
    }

    /// One pass over the publications and the trust rules.
    pub fn word_inputs(&self, word: &str) -> WordInputs {
        let publications: Vec<_> = self
            .publications
            .values()
            .filter(|publication| publication.word == word)
            .map(|publication| RankingPublication {
                id: publication.id.clone(),
                kind: publication.kind.clone(),
                language: publication.language.clone(),
                assignment: publication.assignment.clone(),
                eligible: publication.eligible.clone(),
                content_available: publication.content_available,
                status: publication.status.clone(),
                effective: self
                    .receipts
                    .get(&publication.id)
                    .is_some_and(|receipt| receipt.interpretation == Interpretation::Effective),
            })
            .collect();
        // Many publications can claim one assignment.
        let targets: BTreeSet<&str> = publications
            .iter()
            .flat_map(|p| std::iter::once(&p.id).chain(&p.assignment))
            .map(String::as_str)
            .collect();
        let judgments = policy::judgments_for_targets(targets.into_iter(), &self.judgments);
        WordInputs {
            version: VERSION,
            publications,
            judgments,
            trust: self.ranking_rules(word),
        }
    }

    fn ranking_rules(&self, word: &str) -> Vec<RankingRule> {
        let mut rules: Vec<_> = self
            .trust
            .iter()
            .filter(|rule| rule.scope.view().index("word").as_str() == Some(word))
            .map(|rule| {
                let scope = rule.scope.view();
                RankingRule {
                    actor: rule.actor.clone(),
                    subject: rule.subject.clone(),
                    scope: RankingScope {
                        kind: text(scope.index("kind")),
                        word: text(scope.index("word")),
                        language: text(scope.index("language")),
                    },
                    values: rule.values.clone(),
                }
            })
            .collect();
        rules.sort_unstable();
        rules
    }

    /// Build the evaluation that ranks `word` as the full one does. The parts
    /// that ranking does not read stay empty or neutral.
    pub fn from_ranking_inputs(
        base: &RankingBase,
        word: &str,
        inputs: &WordInputs,
    ) -> jvc_core::Result<Self> {
        if base.version != VERSION || inputs.version != VERSION {
            return Err(jvc_core::Error::new(
                "ranking_inputs",
                "ranking input version is unsupported",
            ));
        }
        let mut result = empty_evaluation(&EvaluationOptions {
            selected_view: base.view.clone(),
            import_selections: BTreeMap::new(),
            overlay: None,
            limits: Limits::default(),
        });
        result.available = base.available;
        result.reasons = base.reasons.clone();
        result.policy = base.policy.as_ref().map(|policy| {
            json!({
                "calculation": policy.calculation,
                "H": policy.h,
                "alpha": policy.alpha,
                "work": policy.work,
                "roots": policy.roots,
                "excluded": policy
                    .excluded
                    .iter()
                    .map(|identity| json!({ "identity": identity }))
                    .collect::<Vec<_>>(),
            })
            .into()
        });
        result.lifecycle.key_actor = base.key_actor.clone();
        result.lifecycle.suspended = base.suspended.clone();
        result.judgments = inputs.judgments.clone();
        let scopes = arena::SharedArena::default();
        result.trust = base
            .trust
            .iter()
            .chain(&inputs.trust)
            .map(|rule| TrustRule {
                actor: rule.actor.clone(),
                subject: rule.subject.clone(),
                scope: CompactValue::from_arena(scopes.clone(), &json!(rule.scope)),
                values: rule.values.clone(),
            })
            .collect();
        for publication in &inputs.publications {
            result.receipts.insert(
                publication.id.clone(),
                Receipt {
                    interpretation: if publication.effective {
                        Interpretation::Effective
                    } else {
                        Interpretation::Inert
                    },
                    body: String::new(),
                    reasons: BTreeSet::new(),
                },
            );
            result.publications.insert(
                publication.id.clone(),
                Publication {
                    id: publication.id.clone(),
                    issuer: String::new(),
                    kind: publication.kind.clone(),
                    word: word.into(),
                    language: publication.language.clone(),
                    assignment: publication.assignment.clone(),
                    lineage: BTreeMap::new(),
                    imported: false,
                    source: None,
                    source_record: None,
                    account: None,
                    authority: Authority::None,
                    controller: None,
                    claim: None,
                    observations: BTreeSet::new(),
                    status_frontier: BTreeSet::new(),
                    deciding_claim: None,
                    controller_candidates: BTreeSet::new(),
                    witness_contributions: Contributions::default(),
                    missing: BTreeSet::new(),
                    content_available: publication.content_available,
                    eligible: publication.eligible.clone(),
                    status: publication.status.clone(),
                    reasons: BTreeSet::new(),
                },
            );
        }
        Ok(result)
    }
}
