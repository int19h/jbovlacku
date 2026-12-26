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
//! - in a publication of the word or of a conversion group: `id`, `kind`,
//!   `language`, `assignment`, `eligible`, `content_available`, `status`,
//!   `effective`, `imported`, `conversions`, `frame_reviewed`, and
//!   `missing_body`
//! - the conversion groups of the request, with their base publications and
//!   any separate `context_word` publications
//! - the judgments on those publications, on their rafsi assignments, and on
//!   the virtual targets of the groups
//! - `lifecycle.key_actor` and `lifecycle.suspended`
//! - in a trust rule: `actor`, `subject`, `scope`, and `values` (for the word
//!   and for every `context_word`)
//!
//! If ranking reads a new field, that field needs a place here.
//! `crates/jvc-runtime/tests/ranking_inputs.rs` compares both paths.
use super::*;
use serde_json::json;

const VERSION: u8 = 2;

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

/// One conversion group with the base publications that ranking reads, plus
/// the `context_word` publications when `context_word` differs from the
/// ranked word.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct RankingGroup {
    pub base_word: String,
    pub conversion: String,
    pub context_word: String,
    pub publications: Vec<RankingPublication>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub context_publications: Vec<RankingPublication>,
}

/// The part that belongs to one word.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct WordInputs {
    pub version: u8,
    /// Every publication of the word, sorted by ID. Ranking skips some of
    /// them, but the people of a ranking context come from all of them.
    pub publications: Vec<RankingPublication>,
    /// The conversion groups of the request, in request order.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub groups: Vec<RankingGroup>,
    /// By publication ID, rafsi assignment ID, or virtual ID, and then by person.
    pub judgments: BTreeMap<String, BTreeMap<String, Judgment>>,
    /// The rules whose scope names this word or a group's `context_word`.
    pub trust: Vec<RankingRule>,
}
impl WordInputs {
    pub fn conversion_groups(&self) -> Vec<ConversionGroup> {
        self.groups
            .iter()
            .map(|group| ConversionGroup {
                base_word: group.base_word.clone(),
                conversion: group.conversion.clone(),
                context_word: group.context_word.clone(),
            })
            .collect()
    }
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
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub imported: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub conversions: Vec<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub frame_reviewed: bool,
    /// True only when a causally retained publication lacks its body.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub missing_body: bool,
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
fn parse_conversion_bits(names: &[String]) -> Option<u8> {
    let mut mask = 0u8;
    let mut prev_bit = 0u8;
    for name in names {
        let bit = jvc_core::conversion_bit(name)?;
        if bit <= prev_bit {
            return None;
        }
        prev_bit = bit;
        mask |= bit;
    }
    Some(mask)
}

impl Evaluation {
    fn ranking_publication(&self, publication: &Publication) -> RankingPublication {
        RankingPublication {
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
            imported: publication.imported,
            conversions: jvc_core::conversion_names(publication.conversions)
                .into_iter()
                .map(str::to_owned)
                .collect(),
            frame_reviewed: publication.frame_reviewed,
            missing_body: self.base_has_missing_body(publication),
        }
    }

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
            trust: self.ranking_rules_for_words(&["*"]),
        }
    }

    /// One pass over the publications and the trust rules.
    pub fn word_inputs(&self, word: &str) -> WordInputs {
        let publications: Vec<_> = self
            .publications
            .values()
            .filter(|publication| publication.word == word)
            .map(|publication| self.ranking_publication(publication))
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
            groups: Vec::new(),
            judgments,
            trust: self.ranking_rules_for_words(&[word]),
        }
    }

    /// One pass over the publications and the trust rules, including the
    /// requested conversion groups.
    pub fn word_inputs_with_groups(
        &self,
        word: &str,
        groups: &[ConversionGroup],
    ) -> jvc_core::Result<WordInputs> {
        validate_conversion_groups(groups)?;
        if groups.is_empty() {
            return Ok(self.word_inputs(word));
        }
        let mut publications = Vec::new();
        let mut ranking_groups: Vec<RankingGroup> = groups
            .iter()
            .map(|group| RankingGroup {
                base_word: group.base_word.clone(),
                conversion: group.conversion.clone(),
                context_word: group.context_word.clone(),
                publications: Vec::new(),
                context_publications: Vec::new(),
            })
            .collect();
        let mut virtual_targets = BTreeSet::new();
        for publication in self.publications.values() {
            if publication.word == word {
                publications.push(self.ranking_publication(publication));
            }
            for (index, group) in groups.iter().enumerate() {
                if publication.word == group.base_word {
                    ranking_groups[index]
                        .publications
                        .push(self.ranking_publication(publication));
                    if let Some(candidate) = self.virtual_candidate(group, publication) {
                        virtual_targets.insert(candidate.id);
                    }
                }
                if group.context_word != word && publication.word == group.context_word {
                    ranking_groups[index]
                        .context_publications
                        .push(self.ranking_publication(publication));
                }
            }
        }
        let mut targets: BTreeSet<&str> = publications
            .iter()
            .chain(
                ranking_groups
                    .iter()
                    .flat_map(|group| &group.context_publications),
            )
            .flat_map(|p| std::iter::once(&p.id).chain(&p.assignment))
            .map(String::as_str)
            .collect();
        targets.extend(virtual_targets.iter().map(String::as_str));
        let judgments = policy::judgments_for_targets(targets.into_iter(), &self.judgments);
        let mut scoped_words = BTreeSet::from([word]);
        for group in groups {
            scoped_words.insert(group.context_word.as_str());
        }
        let scoped_words: Vec<&str> = scoped_words.into_iter().collect();
        Ok(WordInputs {
            version: VERSION,
            publications,
            groups: ranking_groups,
            judgments,
            trust: self.ranking_rules_for_words(&scoped_words),
        })
    }

    fn ranking_rules_for_words(&self, words: &[&str]) -> Vec<RankingRule> {
        let mut rules: Vec<_> = self
            .trust
            .iter()
            .filter(|rule| {
                rule.scope
                    .view()
                    .index("word")
                    .as_str()
                    .is_some_and(|w| words.contains(&w))
            })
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
        let groups = inputs.conversion_groups();
        validate_conversion_groups(&groups).map_err(|error| {
            if error.code == "resource_unavailable" {
                error
            } else {
                jvc_core::Error::new("ranking_inputs", error.message)
            }
        })?;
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
        let mut insert_publication = |owner_word: &str,
                                      publication: &RankingPublication|
         -> jvc_core::Result<()> {
            let conversions = parse_conversion_bits(&publication.conversions).ok_or_else(|| {
                jvc_core::Error::new("ranking_inputs", "invalid publication conversions")
            })?;
            let receipt = if publication.effective {
                Receipt {
                    interpretation: Interpretation::Effective,
                    body: if publication.content_available {
                        "valid".into()
                    } else {
                        "missing".into()
                    },
                    reasons: BTreeSet::new(),
                }
            } else if publication.missing_body && !publication.content_available {
                Receipt {
                    interpretation: Interpretation::Unavailable,
                    body: "missing".into(),
                    reasons: BTreeSet::from(["body_unavailable".to_owned()]),
                }
            } else {
                Receipt {
                    interpretation: Interpretation::Inert,
                    body: String::new(),
                    reasons: BTreeSet::new(),
                }
            };
            result.receipts.insert(publication.id.clone(), receipt);
            result.publications.insert(
                publication.id.clone(),
                Publication {
                    id: publication.id.clone(),
                    issuer: String::new(),
                    kind: publication.kind.clone(),
                    word: owner_word.into(),
                    language: publication.language.clone(),
                    assignment: publication.assignment.clone(),
                    lineage: BTreeMap::new(),
                    imported: publication.imported,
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
                    conversions,
                    frame_reviewed: publication.frame_reviewed,
                    eligible: publication.eligible.clone(),
                    status: publication.status.clone(),
                    reasons: BTreeSet::new(),
                },
            );
            Ok(())
        };
        for publication in &inputs.publications {
            insert_publication(word, publication)?;
        }
        for group in &inputs.groups {
            for publication in &group.publications {
                insert_publication(&group.base_word, publication)?;
            }
            for publication in &group.context_publications {
                insert_publication(&group.context_word, publication)?;
            }
        }
        Ok(result)
    }
}
