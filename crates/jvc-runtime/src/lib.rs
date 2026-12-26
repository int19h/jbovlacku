//! Portable service entry points with separate wire and trusted host ports.
use jvc_core::{Error, Result, canonical_value, inspect_body, parse_json, verify_envelope};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use wasm_bindgen::prelude::*;

mod word_results;
pub use word_results::{
    WORD_RESULT_CONTRACT, WordResultPolicy, WordResultRequest, word_result_policy_binding_native,
};
mod ranking_preparation;
pub use ranking_preparation::{
    FloatParameter, PREPARATION_CONTRACT, PreparationContext, PreparationParameters,
    PreparationTarget, PreparationUsage, RankingPreparationDescriptor, RankingPreparationLimits,
    RankingPreparationPolicy, RankingPreparationRequest, RankingPreparationSummary,
    SETUP_UNITS_FIXED_ALLOWANCE, SETUP_UNITS_PER_ENTRY, SETUP_UNITS_PER_KEY_BYTE,
};
mod search_pattern;
pub use search_pattern::SearchPattern;

fn output(value: impl Serialize) -> std::result::Result<String, JsValue> {
    serde_json::to_string(&value).map_err(|e| JsValue::from_str(&e.to_string()))
}
fn fail(e: Error) -> JsValue {
    JsValue::from_str(&serde_json::to_string(&e).unwrap())
}
fn text(bytes: Vec<u8>) -> String {
    String::from_utf8(bytes).unwrap()
}
#[wasm_bindgen]
pub fn runtime_canonicalize(bytes: &[u8]) -> std::result::Result<String, JsValue> {
    jvc_core::canonicalize_json(bytes).map(text).map_err(fail)
}
#[wasm_bindgen]
pub fn definition_interpret(bytes: &[u8]) -> std::result::Result<String, JsValue> {
    output(jvc_core::interpret_definition(
        &parse_json(bytes).map_err(fail)?,
    ))
}
#[wasm_bindgen]
pub fn definition_omit_defaults(bytes: &[u8]) -> std::result::Result<String, JsValue> {
    output(jvc_core::omit_definition_defaults(
        &parse_json(bytes).map_err(fail)?,
    ))
}
#[wasm_bindgen]
pub fn virtual_definition_identifier(bytes: &[u8]) -> std::result::Result<String, JsValue> {
    output(jvc_core::virtual_definition_id(&parse_json(bytes).map_err(fail)?).map_err(fail)?)
}
#[wasm_bindgen]
pub fn definition_applicable_conversions(bytes: &[u8]) -> std::result::Result<String, JsValue> {
    output(jvc_core::applicable_conversions(
        &parse_json(bytes).map_err(fail)?,
    ))
}
#[wasm_bindgen]
pub fn definition_convert(bytes: &[u8], conversion: &str) -> std::result::Result<String, JsValue> {
    output(
        jvc_core::convert_definition(&parse_json(bytes).map_err(fail)?, conversion)
            .map_err(fail)?,
    )
}
#[wasm_bindgen]
pub fn runtime_verify_record(bytes: &[u8]) -> std::result::Result<String, JsValue> {
    let event = verify_envelope(bytes).map_err(fail)?;
    output(
        json!({"envelope":event.envelope(),"canonical":text(event.canonical_envelope().map_err(fail)?),"signature_bytes":event.signature_bytes(),"action_valid":jvc_core::validate_action(event.header()).is_ok()}),
    )
}
#[wasm_bindgen]
pub fn canonicalize_storage_wrapper(bytes: &[u8]) -> std::result::Result<String, JsValue> {
    let value = jvc_core::parse_transport_json(bytes).map_err(fail)?;
    serde_json_canonicalizer::to_vec(&value)
        .map(text)
        .map_err(|e| fail(Error::new("json", e.to_string())))
}
#[wasm_bindgen]
pub fn prepare_admission(bytes: &[u8]) -> std::result::Result<String, JsValue> {
    prepare(bytes)
        .and_then(|v| canonical_value(&v))
        .map(text)
        .map_err(fail)
}
fn prepare(bytes: &[u8]) -> Result<Value> {
    let value = jvc_core::parse_transport_json(bytes)?;
    let o = value
        .as_object()
        .ok_or_else(|| Error::new("transport", "request must be an object"))?;
    if o.len() != 2 || !o.contains_key("envelope") || !o.contains_key("body") {
        return Err(Error::new(
            "transport",
            "request must contain exactly envelope and body",
        ));
    }
    let e = canonical_value(&o["envelope"])?;
    let event = verify_envelope(&e)?;
    let body = if o["body"].is_null() {
        None
    } else {
        if !o["body"].is_object() {
            return Err(Error::new(
                "body_shape",
                "transport body must be an object or null",
            ));
        }
        Some(canonical_value(&o["body"])?)
    };
    if let Some(bytes) = &body {
        let descriptor = event
            .header()
            .content
            .as_ref()
            .ok_or_else(|| Error::new("body", "header has no content descriptor"))?;
        if bytes.len() > jvc_core::MAX_BODY_BYTES || bytes.len() as u64 != descriptor.bytes {
            return Err(Error::new(
                "body_length",
                "body length does not match the descriptor",
            ));
        }
        if jvc_core::hash_id("sha256:", b"", bytes) != descriptor.hash {
            return Err(Error::new(
                "body_hash",
                "body hash does not match the descriptor",
            ));
        }
    }
    let availability = inspect_body(&event, body.as_deref());
    Ok(
        json!({"id":event.id(),"envelope":text(e.clone()),"envelope_hash":jvc_core::hash_id("sha256:",b"",&e),"header":event.header(),"signature_bytes":event.signature_bytes(),"body":body.map(text),"body_status":match availability{jvc_core::BodyAvailability::Absent=>"none",jvc_core::BodyAvailability::Missing=>"missing",jvc_core::BodyAvailability::Invalid{..}=>"invalid",_=>"present"},"action_valid":jvc_core::validate_action(event.header()).is_ok()}),
    )
}
#[wasm_bindgen]
pub fn content_hash(bytes: &[u8]) -> String {
    jvc_core::hash_id("sha256:", b"", bytes)
}
fn try_canonical_selection(bytes: &[u8]) -> Option<Result<usize>> {
    if bytes == b"[]" {
        return Some(Ok(0));
    }
    if bytes.len() < 2 || bytes[0] != b'[' || bytes[bytes.len() - 1] != b']' {
        return None;
    }
    let inner = &bytes[1..bytes.len() - 1];
    if inner.len() % 72 != 71 {
        return None;
    }
    let count = (inner.len() + 1) / 72;
    let mut prev: Option<&str> = None;
    for i in 0..count {
        if i > 0 && inner[i * 72 - 1] != b',' {
            return None;
        }
        let item = &inner[i * 72..i * 72 + 71];
        if item[0] != b'"' || item[70] != b'"' {
            return None;
        }
        let Ok(id) = std::str::from_utf8(&item[1..70]) else {
            return None;
        };
        if !jvc_core::valid_id(id, "jve1:") || prev.is_some_and(|p| p >= id) {
            return None;
        }
        prev = Some(id);
    }
    Some(Ok(count))
}
fn stream_canonical_selection(bytes: &[u8]) -> std::result::Result<String, ()> {
    struct SelectionVisitor;
    impl<'de> serde::de::Visitor<'de> for SelectionVisitor {
        type Value = String;
        fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
            f.write_str("an identifier array")
        }
        fn visit_seq<A: serde::de::SeqAccess<'de>>(
            self,
            mut seq: A,
        ) -> std::result::Result<String, A::Error> {
            let mut canonical = String::new();
            canonical.push('[');
            let mut prev: Option<String> = None;
            let mut count = 0usize;
            while let Some(id) = seq.next_element::<String>()? {
                count += 1;
                if !jvc_core::valid_id(&id, "jve1:")
                    || prev.as_deref().is_some_and(|p| p >= id.as_str())
                {
                    return Err(serde::de::Error::custom("invalid identifier"));
                }
                if count > 1 {
                    canonical.push(',');
                }
                canonical.push('"');
                canonical.push_str(&id);
                canonical.push('"');
                prev = Some(id);
            }
            canonical.push(']');
            Ok(canonical)
        }
    }
    use serde::Deserializer as _;
    let mut d = serde_json::Deserializer::from_slice(bytes);
    let canonical = d.deserialize_seq(SelectionVisitor).map_err(|_| ())?;
    d.end().map_err(|_| ())?;
    Ok(canonical)
}
fn validate_selection_ids(bytes: &[u8]) -> Result<Vec<String>> {
    if bytes.len() > 16 * 1024 * 1024 {
        return Err(Error::new(
            "selection_size",
            "import selection exceeds 16 MiB",
        ));
    }
    let value = parse_json(bytes)?;
    let ids: Vec<String> = serde_json::from_value(value)
        .map_err(|_| Error::new("selection", "selection must be an identifier array"))?;
    jvc_core::sorted_ids(&ids, "jve1:", usize::MAX)?;
    Ok(ids)
}
fn format_canonical_ids(ids: &[String]) -> String {
    let mut canonical = String::with_capacity(if ids.is_empty() {
        2
    } else {
        ids.len() * 72 + 1
    });
    canonical.push('[');
    for (i, id) in ids.iter().enumerate() {
        if i > 0 {
            canonical.push(',');
        }
        canonical.push('"');
        canonical.push_str(id);
        canonical.push('"');
    }
    canonical.push(']');
    canonical
}
#[wasm_bindgen]
pub struct PreparedSelection {
    hash: String,
    canonical: Option<String>,
}
#[wasm_bindgen]
impl PreparedSelection {
    pub fn hash(&self) -> String {
        self.hash.clone()
    }
    pub fn canonical(&self) -> Option<String> {
        self.canonical.clone()
    }
}
#[wasm_bindgen]
pub fn prepare_selection_canonical(
    bytes: &[u8],
) -> std::result::Result<PreparedSelection, JsValue> {
    if bytes.len() > 16 * 1024 * 1024 {
        return Err(fail(Error::new(
            "selection_size",
            "import selection exceeds 16 MiB",
        )));
    }
    if let Some(result) = try_canonical_selection(bytes) {
        result.map_err(fail)?;
        return Ok(PreparedSelection {
            hash: content_hash(bytes),
            canonical: None,
        });
    }
    if let Ok(canonical) = stream_canonical_selection(bytes) {
        return Ok(PreparedSelection {
            hash: content_hash(canonical.as_bytes()),
            canonical: Some(canonical),
        });
    }
    let ids = validate_selection_ids(bytes).map_err(fail)?;
    let canonical = format_canonical_ids(&ids);
    Ok(PreparedSelection {
        hash: content_hash(canonical.as_bytes()),
        canonical: Some(canonical),
    })
}
#[wasm_bindgen]
pub fn prepare_selection(bytes: &[u8]) -> std::result::Result<String, JsValue> {
    let ids = validate_selection_ids(bytes).map_err(fail)?;
    let canonical = format_canonical_ids(&ids);
    let hash = content_hash(canonical.as_bytes());
    let len = canonical.len();
    output(json!({"hash":hash,"bytes":len,"count":ids.len(),"canonical":canonical,"ids":ids}))
}
#[derive(Clone, Debug, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct LimitsWire {
    #[serde(default)]
    events: Option<usize>,
    #[serde(default)]
    traversal: Option<usize>,
    claim_depth: usize,
}
impl Default for LimitsWire {
    fn default() -> Self {
        let defaults = jvc_state::Limits::default();
        Self {
            events: defaults.events,
            traversal: defaults.traversal,
            claim_depth: defaults.claim_depth,
        }
    }
}
impl From<LimitsWire> for jvc_state::Limits {
    fn from(wire: LimitsWire) -> Self {
        Self {
            events: wire.events,
            traversal: wire.traversal,
            claim_depth: wire.claim_depth,
        }
    }
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EvaluationWire {
    events: Vec<String>,
    bodies: BTreeMap<String, String>,
    selected_view: String,
    import_selections: BTreeMap<String, Vec<String>>,
    #[serde(default)]
    overlay: Option<Value>,
    #[serde(default)]
    limits: LimitsWire,
}
fn evaluation_input(bytes: &[u8]) -> Result<jvc_state::EvaluationInput> {
    evaluation_input_with_verifier(bytes, &mut jvc_core::EnvelopeVerifier::default())
}
fn evaluation_input_with_verifier(
    bytes: &[u8],
    verifier: &mut jvc_core::EnvelopeVerifier,
) -> Result<jvc_state::EvaluationInput> {
    let wire: EvaluationWire = serde_json::from_value(parse_json(bytes)?)
        .map_err(|e| Error::new("evaluation", e.to_string()))?;
    let events = wire
        .events
        .iter()
        .map(|s| verifier.verify(s.as_bytes()))
        .collect::<Result<Vec<_>>>()?;
    Ok(jvc_state::EvaluationInput {
        events,
        bodies: wire
            .bodies
            .into_iter()
            .map(|(k, v)| (k, v.into_bytes()))
            .collect(),
        selected_view: wire.selected_view,
        import_selections: wire.import_selections,
        overlay: wire.overlay,
        limits: wire.limits.into(),
    })
}
use jvc_state::{STATE_EXPORT_VERSION, StateExport};

const STATE_DELTA_LIMIT: usize = 1024 * 1024;
struct LimitedOutput(Vec<u8>);
impl std::io::Write for LimitedOutput {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        if bytes.len() > STATE_DELTA_LIMIT.saturating_sub(self.0.len()) {
            return Err(std::io::Error::other("state delta exceeds size limit"));
        }
        self.0.extend_from_slice(bytes);
        Ok(bytes.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}
/// The lifecycle entries a patch may name for the given actors. The
/// two maps are patched independently: an actor key may be present
/// in only one of them (a successor key is in `key_actor` without a
/// `groups` entry), and its entry still belongs in the patch. A key
/// present in neither map contradicts the change set, so there is
/// no patch: the caller returns `null` and refreshes fully.
type LifecyclePatch<'a, 'b> = (
    BTreeMap<&'b String, &'a String>,
    BTreeMap<&'b String, &'a BTreeSet<String>>,
);

fn lifecycle_patch<'a, 'b>(
    evaluation: &'a jvc_state::Evaluation,
    actors: &'b BTreeSet<String>,
) -> Option<LifecyclePatch<'a, 'b>> {
    let mut key_actor = BTreeMap::new();
    let mut groups = BTreeMap::new();
    for actor in actors {
        let key = evaluation.lifecycle.key_actor.get(actor);
        let group = evaluation.lifecycle.groups.get(actor);
        if key.is_none() && group.is_none() {
            return None;
        }
        if let Some(key) = key {
            key_actor.insert(actor, key);
        }
        if let Some(group) = group {
            groups.insert(actor, group);
        }
    }
    Some((key_actor, groups))
}

fn bounded_delta(value: impl Serialize) -> String {
    let mut writer = LimitedOutput(Vec::new());
    if serde_json::to_writer(&mut writer, &value).is_err() {
        return "null".into();
    }
    String::from_utf8(writer.0).unwrap()
}
thread_local! {
    static NEXT_SESSION: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
}
fn session_identity() -> String {
    NEXT_SESSION.with(|next| {
        let value = next
            .get()
            .checked_add(1)
            .expect("session identity exhausted");
        next.set(value);
        format!("session-{value}")
    })
}

pub fn evaluate_bytes(bytes: &[u8]) -> Result<Value> {
    let evaluation = jvc_state::evaluate(&evaluation_input(bytes)?);
    Ok(serde_json::to_value(StateExport::new(&evaluation)).unwrap())
}
pub fn write_evaluation(bytes: &[u8], writer: impl std::io::Write) -> Result<()> {
    let evaluation = jvc_state::evaluate(&evaluation_input(bytes)?);
    serde_json::to_writer(writer, &StateExport::new(&evaluation))
        .map_err(|error| Error::new("state_export", error.to_string()))
}
#[wasm_bindgen]
pub fn evaluate_records(bytes: &[u8]) -> std::result::Result<String, JsValue> {
    let evaluation = jvc_state::evaluate(&evaluation_input(bytes).map_err(fail)?);
    output(StateExport::new(&evaluation))
}
#[wasm_bindgen]
pub fn sign_record(seed: &[u8], bytes: &[u8]) -> std::result::Result<String, JsValue> {
    prepare_signing(bytes)?;
    let seed: &[u8; 32] = seed
        .try_into()
        .map_err(|_| fail(Error::new("key", "seed must contain 32 bytes")))?;
    let header = serde_json::from_value(parse_json(bytes).map_err(fail)?)
        .map_err(|e| fail(Error::new("header", e.to_string())))?;
    let event = jvc_core::sign_header(seed, header).map_err(fail)?;
    output(event.envelope())
}
#[wasm_bindgen]
pub fn identity(seed: &[u8]) -> std::result::Result<String, JsValue> {
    let seed: &[u8; 32] = seed
        .try_into()
        .map_err(|_| fail(Error::new("key", "seed must contain 32 bytes")))?;
    Ok(jvc_core::identity_from_seed(seed))
}
#[wasm_bindgen]
pub fn runtime_word_identifier(bytes: &[u8]) -> std::result::Result<String, JsValue> {
    jvc_core::word_id(&parse_json(bytes).map_err(fail)?).map_err(fail)
}
#[wasm_bindgen]
pub fn valid_word_id_spellings(spellings: &str) -> bool {
    spellings.split('\0').all(jvc_core::valid_word_id_spelling)
}
fn word_id_spellings_joined(spellings: &str) -> std::result::Result<String, Error> {
    let mut out = String::with_capacity(spellings.len() * 2);
    for (index, spelling) in spellings.split('\0').enumerate() {
        if index > 0 {
            out.push('\0');
        }
        let id = jvc_core::word_id_for_lojban_spelling(spelling)?;
        out.push_str(&id);
    }
    Ok(out)
}
#[wasm_bindgen]
pub fn word_id_spellings(spellings: &str) -> std::result::Result<String, JsValue> {
    word_id_spellings_joined(spellings).map_err(fail)
}

#[wasm_bindgen]
pub fn prepare_signing(bytes: &[u8]) -> std::result::Result<Vec<u8>, JsValue> {
    let value = parse_json(bytes).map_err(fail)?;
    let object = value
        .as_object()
        .ok_or_else(|| fail(Error::new("header", "header must be an object")))?;
    if object.len() != 6
        || ![
            "version", "issuer", "previous", "nonce", "action", "content",
        ]
        .iter()
        .all(|key| object.contains_key(*key))
    {
        return Err(fail(Error::new(
            "header",
            "header must contain exactly version, issuer, previous, nonce, action, content",
        )));
    }
    let header =
        serde_json::from_value(value).map_err(|e| fail(Error::new("header", e.to_string())))?;
    jvc_core::sshsig_signing_bytes(&header).map_err(fail)
}
#[wasm_bindgen]
pub fn finish_signing(bytes: &[u8], signature: &[u8]) -> std::result::Result<String, JsValue> {
    // The same strict header validation runs before the external signature is accepted.
    prepare_signing(bytes)?;
    let header = serde_json::from_value(parse_json(bytes).map_err(fail)?)
        .map_err(|e| fail(Error::new("header", e.to_string())))?;
    let signature: &[u8; 64] = signature.try_into().map_err(|_| {
        fail(Error::new(
            "signature",
            "Ed25519 signature must contain 64 bytes",
        ))
    })?;
    let event = jvc_core::envelope_from_signature(header, signature).map_err(fail)?;
    output(event.envelope())
}

fn ratio_value(value: &jvc_rank::Rational) -> Value {
    json!({"numerator":value.numer().to_string(),"denominator":value.denom().to_string()})
}
/// Bounded incoming-edge explanations listed with each reviewer.
const REVIEWER_INCOMING_LIMIT: usize = 16;
/// Reviewer details for one target: every actor with an effective verdict,
/// its influence interval, and a bounded list of potential incoming sources.
/// The list does not measure the credit that any route supplies.
/// At most `limit` entries are materialized, in actor order. The second
/// value says whether the list holds every reviewer.
fn reviewer_details(
    graph: &jvc_state::ContextGraph,
    ranking: &jvc_rank::Ranking,
    verdicts: &[jvc_rank::Verdict],
    limit: usize,
    block_reasons: bool,
) -> (Vec<Value>, bool) {
    let zero = jvc_rank::rational(0, 1);
    let mut incoming: Vec<Vec<usize>> = vec![Vec::new(); graph.actors.len()];
    for (from, row) in graph.rows.iter().enumerate() {
        for edge in row {
            if edge.to < incoming.len() {
                incoming[edge.to].push(from);
            }
        }
    }
    let total = verdicts
        .iter()
        .filter(|verdict| **verdict != jvc_rank::Verdict::Absent)
        .count();
    let listed = verdicts
        .iter()
        .enumerate()
        .filter(|(_, verdict)| **verdict != jvc_rank::Verdict::Absent)
        .take(limit)
        .map(|(index, verdict)| {
            let root = graph.roots.get(index).filter(|q| **q > zero);
            let sources = &incoming[index];
            let listed = sources
                .iter()
                .take(REVIEWER_INCOMING_LIMIT)
                .map(|from| json!(graph.actors[*from]))
                .collect::<Vec<_>>();
            let route_count = sources.len() + usize::from(root.is_some());
            let mut detail = json!({
                "identity": graph.actors[index],
                "verdict": match verdict { jvc_rank::Verdict::Bless => "bless", jvc_rank::Verdict::Curse => "curse", jvc_rank::Verdict::Absent => "absent" },
                "weight": ranking.weights.get(index).map(interval_value).unwrap_or(Value::Null),
                "root": root.map(ratio_value),
                "blocked": graph.blocked.contains(&index),
                "incoming": listed,
                "incoming_count": sources.len(),
                "incoming_complete": sources.len() <= REVIEWER_INCOMING_LIMIT,
                "multiple_routes": route_count > 1,
            });
            if block_reasons && graph.public_shun_blocked.contains(&index) {
                detail["public_shun_block"] = json!(true);
            }
            if block_reasons && graph.private_blocked.contains(&index) {
                detail["private_block"] = json!(true);
            }
            detail
        })
        .collect();
    (listed, total <= limit)
}
fn interval_value(interval: &jvc_rank::Interval) -> Value {
    json!([ratio_value(&interval.lower), ratio_value(&interval.upper)])
}
fn configuration_ratio(value: jvc_state::ValueView) -> Result<jvc_rank::Rational> {
    let n = value
        .index("numerator")
        .as_i64()
        .ok_or_else(|| Error::new("ranking", "configuration numerator unavailable"))?;
    let d = value
        .index("denominator")
        .as_i64()
        .filter(|n| *n > 0)
        .ok_or_else(|| Error::new("ranking", "configuration denominator unavailable"))?;
    Ok(jvc_rank::rational(n, d))
}
pub fn rank_word_bytes(bytes: &[u8], word: &str) -> Result<Value> {
    if !jvc_core::valid_id(word, "jvw1:") {
        return Err(Error::new("word", "word identifier is invalid"));
    }
    let evaluation = jvc_state::evaluate(&evaluation_input(bytes)?);
    rank_word_state(&evaluation, word, None)
}
/// Ranks one word. `reviewers_limit` asks for bounded reviewer details per
/// score. Without it, the aggregate lookup does no reviewer-detail work and
/// the scores carry no `reviewers` field.
pub fn rank_word_state(
    evaluation: &jvc_state::Evaluation,
    word: &str,
    reviewers_limit: Option<usize>,
) -> Result<Value> {
    rank_word_state_with_groups(evaluation, word, reviewers_limit, &[])
}

pub(crate) fn def_context_key(word: &str, language: Option<&str>) -> String {
    match language {
        Some(l) => format!("{word}\0\x01{l}"),
        None => format!("{word}\0\x00"),
    }
}

pub(crate) fn parse_conversion_groups_value(
    value: &Value,
    code: &'static str,
) -> Result<Vec<jvc_state::ConversionGroup>> {
    let Some(items) = value.as_array() else {
        return Err(Error::new(code, "conversion groups must be a JSON array"));
    };
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let Some(obj) = item.as_object() else {
            return Err(Error::new(code, "conversion group must be a JSON object"));
        };
        if obj.len() != 3 {
            return Err(Error::new(code, "conversion group has invalid fields"));
        }
        let (Some(base_word), Some(conversion), Some(context_word)) = (
            obj.get("base_word").and_then(Value::as_str),
            obj.get("conversion").and_then(Value::as_str),
            obj.get("context_word").and_then(Value::as_str),
        ) else {
            return Err(Error::new(code, "conversion group fields must be strings"));
        };
        out.push(jvc_state::ConversionGroup {
            base_word: base_word.into(),
            conversion: conversion.into(),
            context_word: context_word.into(),
        });
    }
    Ok(out)
}

/// Ranks one word with optional conversion groups.
pub fn rank_word_state_with_groups(
    evaluation: &jvc_state::Evaluation,
    word: &str,
    reviewers_limit: Option<usize>,
    groups: &[jvc_state::ConversionGroup],
) -> Result<Value> {
    jvc_state::validate_conversion_groups(groups)?;
    if evaluation
        .policy
        .as_ref()
        .and_then(|p| p.view().index("calculation").as_str().map(str::to_owned))
        .as_deref()
        == Some(jvc_rank::approximate::ALGORITHM)
    {
        return Err(Error::new(
            "unsupported_calculation",
            "view calculation profile is unsupported",
        ));
    }
    type ExactTargetEntry = (
        jvc_state::Context,
        bool,
        String,
        bool,
        jvc_rank::StartingKind,
    );
    let mut targets: BTreeMap<String, ExactTargetEntry> = BTreeMap::new();
    let mut extra_targets_by_context: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    for publication in evaluation.publications.values() {
        if publication.word == word && publication.eligible != jvc_state::Eligibility::NotSelected {
            if publication.kind == "definition.publish" {
                if evaluation
                    .receipts
                    .get(&publication.id)
                    .is_some_and(|receipt| {
                        receipt.interpretation == jvc_state::Interpretation::Effective
                    })
                {
                    let eligible = publication.eligible == jvc_state::Eligibility::Eligible
                        && publication.content_available
                        && matches!(
                            publication.status,
                            jvc_state::Status::Active | jvc_state::Status::Deprecated
                        );
                    targets.insert(
                        publication.id.clone(),
                        (
                            jvc_state::Context {
                                kind: "definition".into(),
                                word: word.into(),
                                language: publication.language.clone(),
                            },
                            eligible,
                            serde_json::to_value(&publication.status)
                                .unwrap()
                                .as_str()
                                .unwrap()
                                .into(),
                            true,
                            if publication.imported {
                                jvc_rank::StartingKind::Imported
                            } else {
                                jvc_rank::StartingKind::NativeReviewed
                            },
                        ),
                    );
                }
            } else if let Some(assignment) = &publication.assignment {
                let status = assignment_status(
                    targets.get(assignment).map(|t| t.2.as_str()),
                    &publication.eligible,
                );
                let active = status == "active";
                targets.insert(
                    assignment.clone(),
                    (
                        jvc_state::Context {
                            kind: "rafsi".into(),
                            word: word.into(),
                            language: None,
                        },
                        active,
                        status.into(),
                        false,
                        jvc_rank::StartingKind::NativeReviewed,
                    ),
                );
            }
        }
        for group in groups {
            if group.base_word != publication.word {
                continue;
            }
            let Some(vc) = evaluation.virtual_candidate(group, publication) else {
                continue;
            };
            extra_targets_by_context
                .entry(def_context_key(
                    &vc.context.word,
                    vc.context.language.as_deref(),
                ))
                .or_default()
                .insert(vc.id.clone());
            targets.insert(
                vc.id,
                (
                    vc.context,
                    vc.status.is_eligible_layer_candidate(),
                    vc.status.as_str().into(),
                    true,
                    if vc.frame_reviewed {
                        jvc_rank::StartingKind::NativeReviewed
                    } else {
                        jvc_rank::StartingKind::VirtualUnreviewed
                    },
                ),
            );
        }
    }
    let policy = evaluation.policy.as_ref();
    let profile = policy
        .map(|policy| {
            jvc_rank::Profile::from_name(
                policy
                    .view()
                    .index("calculation")
                    .as_str()
                    .unwrap_or_default(),
            )
            .ok_or_else(|| {
                Error::new(
                    "unsupported_calculation",
                    "view calculation profile is unsupported",
                )
            })
        })
        .transpose()?;
    let params = policy
        .map(|p| {
            Ok(jvc_rank::Parameters {
                h: configuration_ratio(p.view().index("H"))?,
                alpha: configuration_ratio(p.view().index("alpha"))?,
                work: evaluation
                    .overlay
                    .as_ref()
                    .and_then(|v| v["work"].as_u64())
                    .unwrap_or_else(|| p.view().index("work").as_u64().unwrap_or(0)),
            })
        })
        .transpose()?;
    let limits = jvc_rank::Limits::default();
    let empty_extra = BTreeSet::new();
    let mut graphs: BTreeMap<String, jvc_rank::Ranking> = BTreeMap::new();
    let mut unavailable = Vec::new();
    let mut definition_incomplete = false;
    type ScoredEntry = (
        jvc_rank::Candidate,
        jvc_rank::Score,
        String,
        bool,
        usize,
        jvc_rank::StartingKind,
    );
    let mut scores = Vec::new();
    let mut scored: BTreeMap<String, ScoredEntry> = BTreeMap::new();
    let mut exact = true;
    for (id, (context, eligible, status, definition, starting_kind)) in &targets {
        if status == "inactive" {
            continue;
        }
        if !eligible {
            unavailable.push(id.clone());
            if *definition {
                definition_incomplete = true;
            }
            continue;
        }
        let extra = if context.kind == "definition" {
            extra_targets_by_context
                .get(&def_context_key(&context.word, context.language.as_deref()))
                .unwrap_or(&empty_extra)
        } else {
            &empty_extra
        };
        let contextual = jvc_state::evaluate_context_with_targets(evaluation, context, extra);
        if !contextual.available || params.is_none() {
            unavailable.push(id.clone());
            if *definition {
                definition_incomplete = true;
            }
            exact = false;
            continue;
        }
        // Reuse weights only when the profile and the complete resolved graph match.
        let mut graph_description = json!({"calculation":contextual.calculation,"actors":contextual.actors,"roots":contextual.roots,"rows":contextual.rows});
        if profile == Some(jvc_rank::Profile::ShunV1) {
            graph_description["refusals"] = json!(contextual.refusals);
        }
        let graph_key = serde_json::to_string(&graph_description).unwrap();
        if !graphs.contains_key(&graph_key) {
            let graph = jvc_rank::Graph::with_refusals(
                profile.unwrap(),
                contextual.actors.clone(),
                contextual.roots.clone(),
                contextual
                    .rows
                    .iter()
                    .map(|row| {
                        row.iter()
                            .map(|e| jvc_rank::Edge {
                                to: e.to,
                                share: e.share.clone(),
                            })
                            .collect()
                    })
                    .collect(),
                contextual.refusals.clone(),
                &limits,
            );
            let ranking =
                graph.and_then(|g| jvc_rank::rank(&g, params.as_ref().unwrap(), limits.clone()));
            match ranking {
                Ok(ranking) => {
                    exact &= ranking.exact;
                    graphs.insert(graph_key.clone(), ranking);
                }
                Err(_) => {
                    unavailable.push(id.clone());
                    if *definition {
                        definition_incomplete = true;
                    }
                    exact = false;
                    continue;
                }
            }
        }
        let ranking = &graphs[&graph_key];
        let verdicts = contextual
            .actors
            .iter()
            .map(|actor| {
                match contextual
                    .judgments
                    .get(id)
                    .and_then(|judgments| judgments.get(actor))
                {
                    Some(jvc_state::Judgment::Bless) => jvc_rank::Verdict::Bless,
                    Some(jvc_state::Judgment::Curse) => jvc_rank::Verdict::Curse,
                    _ => jvc_rank::Verdict::Absent,
                }
            })
            .collect::<Vec<_>>();
        let candidate = jvc_rank::Candidate {
            id: id.clone(),
            verdicts,
            eligibility: jvc_rank::Eligibility::Eligible,
            deprecated: status == "deprecated",
        };
        match jvc_rank::score_with_limits(&candidate, &ranking.weights, &limits) {
            Ok(score) => {
                let deprecated_virtual = candidate.deprecated && id.starts_with("jvv1:");
                let reviewers = if deprecated_virtual {
                    0
                } else {
                    candidate
                        .verdicts
                        .iter()
                        .filter(|v| **v != jvc_rank::Verdict::Absent)
                        .count()
                };
                let mut entry = json!({"target":id,"support":interval_value(&score.support),"opposition":interval_value(&score.opposition),"net":interval_value(&score.net),"direct_reviewers":reviewers,"status":status});
                if let Some(limit) = reviewers_limit {
                    let detail_verdicts: &[jvc_rank::Verdict] = if deprecated_virtual {
                        &[]
                    } else {
                        &candidate.verdicts
                    };
                    let (details, complete) = reviewer_details(
                        &contextual,
                        ranking,
                        detail_verdicts,
                        limit,
                        evaluation
                            .overlay
                            .as_ref()
                            .is_some_and(|overlay| overlay["version"] == 2),
                    );
                    entry["reviewers"] = Value::Array(details);
                    entry["reviewers_complete"] = Value::Bool(complete);
                }
                scores.push(entry);
                scored.insert(
                    id.clone(),
                    (
                        candidate,
                        score,
                        graph_key,
                        *definition,
                        reviewers,
                        *starting_kind,
                    ),
                );
            }
            Err(_) => {
                unavailable.push(id.clone());
                if *definition {
                    definition_incomplete = true;
                }
                exact = false;
            }
        }
    }
    let ids = scored
        .iter()
        .filter(|(_, value)| value.3)
        .map(|(id, _)| id.clone())
        .collect::<Vec<_>>();
    if ids.len().saturating_mul(ids.len().saturating_sub(1)) / 2 > limits.max_candidate_pairs {
        return Err(Error::new(
            "resource_unavailable",
            "candidate pair limit exceeded",
        ));
    }
    let mut higher: BTreeMap<String, std::collections::BTreeSet<String>> = ids
        .iter()
        .map(|id| (id.clone(), Default::default()))
        .collect();
    let mut comparison_terms = 0usize;
    for (position, a) in ids.iter().enumerate() {
        for b in &ids[position + 1..] {
            let (ca, sa, ga, _, _, _) = &scored[a];
            let (cb, sb, gb, _, _, _) = &scored[b];
            if ca.deprecated != cb.deprecated {
                if ca.deprecated {
                    higher.get_mut(a).unwrap().insert(b.clone());
                } else {
                    higher.get_mut(b).unwrap().insert(a.clone());
                }
                continue;
            }
            if ga == gb {
                comparison_terms = comparison_terms
                    .checked_add(graphs[ga].weights.len())
                    .ok_or_else(|| {
                        Error::new("resource_unavailable", "candidate actor terms overflow")
                    })?;
                if comparison_terms > limits.max_candidate_actor_terms {
                    return Err(Error::new(
                        "resource_unavailable",
                        "candidate actor term limit exceeded",
                    ));
                }
            }
            let difference = if ga == gb {
                jvc_rank::difference_with_limits(ca, cb, &graphs[ga].weights, &limits)
                    .map_err(|e| Error::new("resource_unavailable", e.to_string()))?
            } else {
                jvc_rank::separate_difference(sa, sb)
            };
            let zero = jvc_rank::rational(0, 1);
            if difference.lower > zero {
                higher.get_mut(b).unwrap().insert(a.clone());
            }
            if difference.upper < zero {
                higher.get_mut(a).unwrap().insert(b.clone());
            }
        }
    }
    let mut layers = Vec::<Vec<String>>::new();
    while !higher.is_empty() {
        let layer = higher
            .iter()
            .filter(|(_, higher)| higher.is_empty())
            .map(|(id, _)| id.clone())
            .collect::<Vec<_>>();
        if layer.is_empty() {
            return Err(Error::new(
                "ranking",
                "certified preference relation has a cycle",
            ));
        }
        for id in &layer {
            higher.remove(id);
        }
        for h in higher.values_mut() {
            for id in &layer {
                h.remove(id);
            }
        }
        layers.push(layer);
    }
    if !definition_incomplete {
        let zero = jvc_rank::rational(0, 1);
        let unjudged: Vec<_> = ids
            .iter()
            .map(|id| {
                let (candidate, score, _, _, reviewers, kind) = &scored[id];
                jvc_rank::UnjudgedCandidate {
                    id: id.clone(),
                    unjudged_zero: !candidate.deprecated
                        && *reviewers == 0
                        && score.net.lower == zero
                        && score.net.upper == zero,
                    kind: *kind,
                }
            })
            .collect();
        jvc_rank::order_unjudged_layers(&mut layers, &unjudged)
            .map_err(|e| Error::new("ranking", e.to_string()))?;
    }
    let calculation = if graphs.is_empty() {
        Value::Null
    } else {
        let overlay = evaluation.overlay.as_deref().unwrap_or(&Value::Null);
        let suspensions=evaluation.lifecycle.suspended.iter().flat_map(|(identity,causes)|causes.iter().map(move|cause|json!({"identity":identity,"cause":cause,"reason":"incomplete_history"}))).collect::<Vec<_>>();
        json!({"algorithm":profile.unwrap().name(),"budget":params.as_ref().unwrap().work,"completed":graphs.values().map(|r|r.completed_work).sum::<u64>(),"exact":exact,"overlay":jvc_core::hash_id("sha256:",b"",&canonical_value(overlay)?),"incomplete_identities":evaluation.lifecycle.suspended.keys().collect::<Vec<_>>(),"suspensions":suspensions})
    };
    Ok(
        json!({"calculation":calculation,"scores":scores,"layers":layers,"unavailable_scores":unavailable}),
    )
}
#[wasm_bindgen]
pub fn rank_word(bytes: &[u8], word: &str) -> std::result::Result<String, JsValue> {
    output(rank_word_bytes(bytes, word).map_err(fail)?)
}

#[wasm_bindgen]
pub struct EvaluationSession {
    state: jvc_state::EvaluatedState,
    identity: String,
    base_identity: Option<String>,
    preparation: std::cell::RefCell<Option<ranking_preparation::SessionPreparation>>,
    preparation_generation: std::cell::Cell<u64>,
    word_results: std::cell::RefCell<Option<word_results::WordAttempt>>,
}
/// Build a session from original records without one combined request.
#[wasm_bindgen]
pub struct EvaluationSessionBuilder {
    prepared: jvc_state::PreparedEvaluationInput,
    verifier: jvc_core::EnvelopeVerifier,
    base: Option<jvc_state::EvaluatedState>,
    removed: Vec<String>,
    base_identity: Option<String>,
    retained_bodies: Option<Vec<[u8; 32]>>,
    has_import_selections: bool,
    inherited_import_selections: bool,
}
#[wasm_bindgen]
pub fn evaluation_checkpoint_version() -> String {
    jvc_state::CHECKPOINT_VERSION.into()
}
fn search_projection(
    id: &str,
    header: &jvc_core::Header,
    availability: &jvc_core::BodyAvailability,
) -> Value {
    let kind = header.action["kind"].as_str().unwrap_or_default();
    if !matches!(kind, "definition.publish" | "rafsi.publish") {
        return Value::Null;
    }
    let body = if let jvc_core::BodyAvailability::Valid { body } = availability {
        let interpreted;
        let body = if kind == "definition.publish" {
            interpreted = jvc_core::interpret_definition(body);
            &interpreted
        } else {
            body
        };
        let selected = if kind == "definition.publish" {
            &[
                "word",
                "language",
                "text",
                "glosses",
                "classification",
                "notes",
            ][..]
        } else {
            &["rafsi"][..]
        };
        let mut fields: serde_json::Map<String, Value> = body
            .as_object()
            .unwrap()
            .iter()
            .filter(|(key, _)| selected.contains(&key.as_str()))
            .map(|(key, value)| (key.clone(), value.clone()))
            .collect();
        if kind == "definition.publish" {
            if let Some(legacy) = body.get("legacy") {
                let legacy = if let Some(legacy) = legacy.as_object() {
                    let mut result = serde_json::Map::new();
                    if let Some(source) = legacy.get("source") {
                        result.insert("source".into(), source.clone());
                    }
                    if let Some(attribution) = legacy.get("attribution") {
                        let attribution = if let Some(fields) = attribution.as_object() {
                            Value::Object(
                                fields
                                    .iter()
                                    .filter(|(key, _)| {
                                        matches!(
                                            key.as_str(),
                                            "author" | "author_account" | "dates"
                                        )
                                    })
                                    .map(|(key, value)| (key.clone(), value.clone()))
                                    .collect(),
                            )
                        } else {
                            attribution.clone()
                        };
                        result.insert("attribution".into(), attribution);
                    }
                    Value::Object(result)
                } else {
                    legacy.clone()
                };
                fields.insert("legacy".into(), legacy);
            }
        }
        Value::Object(fields)
    } else {
        Value::Null
    };
    json!({"id":id,"issuer":header.issuer,"kind":kind,"word":header.action["word"],"body_hash":header.content.as_ref().map(|c| &c.hash),"body":body})
}
/// Retain complete authenticated evidence privately, apart from the lexical package.
fn semantic_projection(
    id: &str,
    header: &jvc_core::Header,
    availability: &jvc_core::BodyAvailability,
) -> Option<SemanticProjection> {
    if header.action["kind"] != "definition.publish" {
        return None;
    }
    let jvc_core::BodyAvailability::Valid { body } = availability else {
        return None;
    };
    let body = jvc_core::interpret_definition(body);
    Some(SemanticProjection {
        id: id.into(),
        issuer: header.issuer.clone(),
        kind: "definition.publish".into(),
        word: header.action["word"].as_str().unwrap_or_default().into(),
        body_hash: header.content.as_ref().unwrap().hash.clone(),
        body,
    })
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct SemanticProjection {
    id: String,
    issuer: String,
    kind: String,
    word: String,
    body_hash: String,
    body: Value,
}
fn required_semantic<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<Option<SemanticProjection>, D::Error> {
    Option::deserialize(deserializer)
}
// Versioned golden files in tests/fixtures are immutable. A projection change needs a new version.
// Versions 3 and 4 were used by intermediate commits of PR #35 and never released.
// Do not reuse them.
pub const HOST_RECORD_VERSION: u32 = 9;
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct HostRecord {
    version: u32,
    id: String,
    state: jvc_state::HostVerifiedRecord,
    package: Value,
    body_status: String,
    action_valid: bool,
}
/// Only private host storage can supply the admitted original bytes.
pub fn extract_host_record_bytes(envelope: &[u8], body: Option<&[u8]>) -> Result<Vec<u8>> {
    let event: jvc_core::Envelope =
        serde_json::from_slice(envelope).map_err(|e| Error::new("host_record", e.to_string()))?;
    let availability = jvc_core::inspect_host_stored_body(&event.header, body);
    let body_status = match &availability {
        jvc_core::BodyAvailability::Absent => "none",
        jvc_core::BodyAvailability::Missing => "missing",
        jvc_core::BodyAvailability::Valid { .. } => "present",
        jvc_core::BodyAvailability::Invalid { .. } => "invalid",
    }
    .into();
    let (state, package) = jvc_state::HostVerifiedRecord::extract_with(
        &event.id,
        &event.header,
        availability,
        |availability| search_projection(&event.id, &event.header, availability),
    );
    serde_json::to_vec(&HostRecord {
        version: HOST_RECORD_VERSION,
        id: event.id,
        state,
        package,
        body_status,
        action_valid: jvc_core::validate_action(&event.header).is_ok(),
    })
    .map_err(|e| Error::new("host_record", e.to_string()))
}
#[wasm_bindgen]
pub fn host_record_version() -> u32 {
    HOST_RECORD_VERSION
}
#[wasm_bindgen]
pub fn extract_host_verified_record(
    envelope: &[u8],
    body: Option<Vec<u8>>,
) -> std::result::Result<Vec<u8>, JsValue> {
    extract_host_record_bytes(envelope, body.as_deref()).map_err(fail)
}
#[wasm_bindgen]
pub fn inspect_host_stored_body(
    header: &[u8],
    body: Option<Vec<u8>>,
) -> std::result::Result<String, JsValue> {
    let header = serde_json::from_slice(header)
        .map_err(|e| fail(Error::new("host_record", e.to_string())))?;
    output(jvc_core::inspect_host_stored_body(&header, body.as_deref()))
}
/// Check a stored projection's extraction schema without authenticating it again.
#[wasm_bindgen]
pub fn check_host_verified_record(bytes: &[u8]) -> std::result::Result<String, JsValue> {
    decode_host_record(bytes)
        .map(|record| record.id)
        .map_err(fail)
}
fn decode_host_record(bytes: &[u8]) -> Result<HostRecord> {
    let record: HostRecord =
        serde_json::from_slice(bytes).map_err(|e| Error::new("host_record", e.to_string()))?;
    if record.version != HOST_RECORD_VERSION || record.id != record.state.id() {
        return Err(Error::new(
            "host_record",
            "extraction version or event ID does not match",
        ));
    }
    Ok(record)
}

pub const SEMANTIC_PROJECTION_VERSION: u32 = 5;
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct HostSemanticRecord {
    version: u32,
    id: String,
    kind: String,
    body_hash: Option<String>,
    #[serde(deserialize_with = "required_semantic")]
    semantic: Option<SemanticProjection>,
    body_status: String,
    action_valid: bool,
}
/// The caller supplies admitted private originals. Evaluation never reads this record.
pub fn extract_host_semantic_record_bytes(envelope: &[u8], body: Option<&[u8]>) -> Result<Vec<u8>> {
    let event: jvc_core::Envelope = serde_json::from_slice(envelope)
        .map_err(|e| Error::new("semantic_record", e.to_string()))?;
    let availability = jvc_core::inspect_host_stored_body(&event.header, body);
    let body_status = match &availability {
        jvc_core::BodyAvailability::Absent => "none",
        jvc_core::BodyAvailability::Missing => "missing",
        jvc_core::BodyAvailability::Valid { .. } => "present",
        jvc_core::BodyAvailability::Invalid { .. } => "invalid",
    }
    .into();
    serde_json::to_vec(&HostSemanticRecord {
        version: SEMANTIC_PROJECTION_VERSION,
        id: event.id.clone(),
        kind: event.header.action["kind"]
            .as_str()
            .unwrap_or_default()
            .into(),
        body_hash: event.header.content.as_ref().map(|c| c.hash.clone()),
        semantic: semantic_projection(&event.id, &event.header, &availability),
        body_status,
        action_valid: jvc_core::validate_action(&event.header).is_ok(),
    })
    .map_err(|e| Error::new("semantic_record", e.to_string()))
}
#[wasm_bindgen]
pub fn semantic_projection_version() -> u32 {
    SEMANTIC_PROJECTION_VERSION
}
#[wasm_bindgen]
pub fn extract_host_semantic_record(
    envelope: &[u8],
    body: Option<Vec<u8>>,
) -> std::result::Result<Vec<u8>, JsValue> {
    extract_host_semantic_record_bytes(envelope, body.as_deref()).map_err(fail)
}
#[wasm_bindgen]
pub fn check_host_semantic_record(bytes: &[u8]) -> std::result::Result<String, JsValue> {
    decode_host_semantic_record(bytes)
        .map(|record| record.id)
        .map_err(fail)
}
fn decode_host_semantic_record(bytes: &[u8]) -> Result<HostSemanticRecord> {
    let record: HostSemanticRecord =
        serde_json::from_slice(bytes).map_err(|e| Error::new("semantic_record", e.to_string()))?;
    if record.version != SEMANTIC_PROJECTION_VERSION {
        return Err(Error::new(
            "semantic_record",
            "semantic extraction version does not match",
        ));
    }
    let expected = record.action_valid
        && record.body_status == "present"
        && record.kind == "definition.publish";
    if expected != record.semantic.is_some() {
        return Err(Error::new(
            "host_record",
            "semantic projection availability does not match",
        ));
    }
    if let Some(semantic) = &record.semantic {
        let body = &semantic.body;
        let frame_valid = body["frame"].is_null()
            || (body["frame"].is_object() && body["frame"]["places"].is_array());
        // Decode the derived schema without authenticating or validating original bodies again.
        let valid = semantic.id == record.id
            && semantic.kind == "definition.publish"
            && record.body_hash.as_deref() == Some(&semantic.body_hash)
            && body.is_object()
            && body.get("frame").is_some()
            && body.get("legacy").is_some()
            && frame_valid
            && body["language"].is_string()
            && ["word", "classification", "etymology", "license"]
                .iter()
                .all(|key| body[key].is_object())
            && (body["legacy"].is_null() || body["legacy"].is_object())
            && [
                "text", "glosses", "notes", "operands", "examples", "labels", "sources",
            ]
            .iter()
            .all(|key| body[key].is_array());
        if !valid {
            return Err(Error::new(
                "host_record",
                "semantic projection fields do not match their record",
            ));
        }
    }
    Ok(record)
}

#[wasm_bindgen]
pub struct ProjectedRecord {
    envelope: String,
    body_status: String,
    row: Vec<u8>,
}

#[wasm_bindgen]
impl ProjectedRecord {
    pub fn envelope(&self) -> String {
        self.envelope.clone()
    }
    pub fn body_status(&self) -> String {
        self.body_status.clone()
    }
    pub fn row(&self) -> Vec<u8> {
        self.row.clone()
    }
}

#[wasm_bindgen]
#[derive(Default)]
pub struct RecordProjector {
    verifier: jvc_core::EnvelopeVerifier,
}

#[wasm_bindgen]
impl RecordProjector {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self::default()
    }
    pub fn project(
        &mut self,
        envelope: &[u8],
        body: Option<Vec<u8>>,
    ) -> std::result::Result<ProjectedRecord, JsValue> {
        project_with_verifier(&mut self.verifier, envelope, body)
    }
}

fn project_with_verifier(
    verifier: &mut jvc_core::EnvelopeVerifier,
    envelope: &[u8],
    body: Option<Vec<u8>>,
) -> std::result::Result<ProjectedRecord, JsValue> {
    let event = verifier.verify(envelope).map_err(fail)?;
    let availability = jvc_core::inspect_body(&event, body.as_deref());
    let body_status = match &availability {
        jvc_core::BodyAvailability::Absent => "none",
        jvc_core::BodyAvailability::Missing => "missing",
        jvc_core::BodyAvailability::Valid { .. } => "present",
        jvc_core::BodyAvailability::Invalid { .. } => "invalid",
    }
    .into();
    let row = jvc_state::ProjectionRow::from_availability(&event, availability)
        .encode()
        .map_err(fail)?;
    Ok(ProjectedRecord {
        envelope: String::from_utf8(event.canonical_envelope().map_err(fail)?).unwrap(),
        body_status,
        row,
    })
}

#[wasm_bindgen]
pub fn project_record(
    envelope: &[u8],
    body: Option<Vec<u8>>,
) -> std::result::Result<ProjectedRecord, JsValue> {
    project_with_verifier(&mut jvc_core::EnvelopeVerifier::default(), envelope, body)
}

#[wasm_bindgen]
pub fn max_incremental_records() -> usize {
    jvc_state::MAX_INCREMENTAL_RECORDS
}

/// Streaming SHA-256 digest prefixed with "sha256:".
#[wasm_bindgen]
pub struct ContentDigest {
    hash: sha2::Sha256,
}

#[wasm_bindgen]
impl ContentDigest {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        use sha2::Digest;
        Self {
            hash: sha2::Sha256::new(),
        }
    }
    pub fn update(&mut self, bytes: &[u8]) {
        use sha2::Digest;
        self.hash.update(bytes);
    }
    pub fn finish(self) -> String {
        use sha2::Digest;
        format!("sha256:{}", hex::encode(self.hash.finalize()))
    }
}

impl Default for ContentDigest {
    fn default() -> Self {
        Self::new()
    }
}

/// XOR of SHA-256(record ID, little-endian u64 row length, row bytes) per row.
#[wasm_bindgen]
pub struct ProjectionDigest {
    digest: [u8; 32],
}

#[wasm_bindgen]
impl ProjectionDigest {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self { digest: [0; 32] }
    }
    pub fn update(&mut self, id: &str, row: &[u8]) {
        use sha2::Digest;
        let mut hash = sha2::Sha256::new();
        hash.update(id.as_bytes());
        hash.update((row.len() as u64).to_le_bytes());
        hash.update(row);
        for (target, contribution) in self.digest.iter_mut().zip(hash.finalize()) {
            *target ^= contribution;
        }
    }
    pub fn finish(self) -> String {
        format!("sha256:{}", hex::encode(self.digest))
    }
}

impl Default for ProjectionDigest {
    fn default() -> Self {
        Self::new()
    }
}

fn add_original_record(
    builder: &mut EvaluationSessionBuilder,
    envelope: &[u8],
    body: Option<&[u8]>,
    expected_id: Option<&str>,
) -> std::result::Result<String, JsValue> {
    let event = builder.verifier.verify(envelope).map_err(fail)?;
    if expected_id.is_some_and(|expected| expected != event.id()) {
        return Err(JsValue::from_str(&format!(
            "Record {} is not cached. Download the records again.",
            expected_id.unwrap()
        )));
    }
    let content = builder
        .prepared
        .add_record_with(&event, body, |availability| {
            search_projection(event.id(), event.header(), availability)
        });
    output(content)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EvaluationOptionsWire {
    selected_view: String,
    #[serde(default)]
    import_selections: Option<BTreeMap<String, Vec<String>>>,
    #[serde(default)]
    overlay: Option<Value>,
    #[serde(default)]
    limits: LimitsWire,
}

#[wasm_bindgen]
impl EvaluationSessionBuilder {
    #[wasm_bindgen(constructor)]
    pub fn new(options: &[u8]) -> std::result::Result<Self, JsValue> {
        let wire: EvaluationOptionsWire =
            serde_json::from_value(parse_json(options).map_err(fail)?)
                .map_err(|e| fail(Error::new("evaluation", e.to_string())))?;
        let has_import_selections = wire.import_selections.is_some();
        let options = jvc_state::EvaluationOptions {
            selected_view: wire.selected_view,
            import_selections: wire.import_selections.unwrap_or_default(),
            overlay: wire.overlay.map(Into::into),
            limits: wire.limits.into(),
        };
        Ok(Self {
            prepared: jvc_state::PreparedEvaluationInput::new(options),
            verifier: jvc_core::EnvelopeVerifier::default(),
            base: None,
            removed: Vec::new(),
            base_identity: None,
            retained_bodies: None,
            has_import_selections,
            inherited_import_selections: false,
        })
    }
    pub fn clear_import_selections(&mut self) {
        self.prepared.clear_import_selections();
        self.has_import_selections = true;
        self.inherited_import_selections = false;
    }
    pub fn set_import_selection(
        &mut self,
        hash: &str,
        canonical: &str,
    ) -> std::result::Result<(), JsValue> {
        let bytes = canonical.as_bytes();
        let ids = if let Some(Ok(count)) = try_canonical_selection(bytes) {
            let mut ids = Vec::with_capacity(count);
            if count > 0 {
                let inner = &bytes[1..bytes.len() - 1];
                for i in 0..count {
                    let item = &inner[i * 72..i * 72 + 71];
                    ids.push(std::str::from_utf8(&item[1..70]).unwrap().to_owned());
                }
            }
            ids
        } else {
            serde_json::from_value(parse_json(bytes).map_err(fail)?)
                .map_err(|e| fail(Error::new("evaluation", e.to_string())))?
        };
        if self.inherited_import_selections {
            self.prepared.clear_import_selections();
            self.inherited_import_selections = false;
        }
        self.has_import_selections = true;
        self.prepared.insert_import_selection(hash.to_owned(), ids);
        Ok(())
    }
    pub fn add_record(
        &mut self,
        envelope: &[u8],
        body: Option<Vec<u8>>,
    ) -> std::result::Result<String, JsValue> {
        add_original_record(self, envelope, body.as_deref(), None)
    }
    pub fn add_record_text(
        &mut self,
        envelope: &str,
        body: Option<String>,
        expected_id: Option<String>,
    ) -> std::result::Result<String, JsValue> {
        add_original_record(
            self,
            envelope.as_bytes(),
            body.as_ref().map(|body| body.as_bytes()),
            expected_id.as_deref(),
        )
    }
    pub fn set_retained_bodies(&mut self, hashes: &[u8]) -> std::result::Result<(), JsValue> {
        if hashes.len() % 32 != 0
            || hashes
                .chunks_exact(32)
                .zip(hashes.chunks_exact(32).skip(1))
                .any(|(left, right)| left >= right)
        {
            return Err(JsValue::from_str(
                "Retained body hashes are not packed, sorted, and unique.",
            ));
        }
        self.retained_bodies = Some(
            hashes
                .chunks_exact(32)
                .map(|chunk| chunk.try_into().unwrap())
                .collect(),
        );
        Ok(())
    }
    pub fn add_projection_row(
        &mut self,
        bytes: &[u8],
        expected_id: Option<String>,
        body_retained: Option<bool>,
    ) -> std::result::Result<(), JsValue> {
        let mut row = jvc_state::ProjectionRow::decode(bytes).map_err(fail)?;
        let retained = body_retained.unwrap_or_else(|| {
            self.retained_bodies.as_ref().is_none_or(|hashes| {
                row.body_hash().is_none_or(|hash| {
                    let Ok(hash) = hex::decode(&hash["sha256:".len()..]) else {
                        return false;
                    };
                    let Ok(hash) = <[u8; 32]>::try_from(hash) else {
                        return false;
                    };
                    hashes.binary_search(&hash).is_ok()
                })
            })
        });
        if (body_retained.is_some() || self.retained_bodies.is_some())
            && retained
            && row.body_is_missing()
        {
            return Err(JsValue::from_str(
                "A projection body is retained by the snapshot but missing.",
            ));
        }
        row.apply_body_retention(retained);
        if expected_id
            .as_deref()
            .is_some_and(|expected| expected != row.id())
        {
            return Err(JsValue::from_str(
                "Projection row event ID does not match its key.",
            ));
        }
        self.prepared.add_projection_row(row);
        Ok(())
    }
    /// The host must obtain this record from its private admission store.
    pub fn add_host_verified_record(
        &mut self,
        bytes: &[u8],
    ) -> std::result::Result<String, JsValue> {
        let record = decode_host_record(bytes).map_err(fail)?;
        self.prepared.add_host_verified_record(record.state);
        output(record.package)
    }
    pub fn finish(self) -> EvaluationSession {
        let Self {
            prepared,
            verifier,
            base,
            removed,
            base_identity,
            retained_bodies,
            has_import_selections: _,
            inherited_import_selections: _,
        } = self;
        drop(verifier);
        drop(retained_bodies);
        EvaluationSession {
            identity: session_identity(),
            preparation: Default::default(),
            preparation_generation: Default::default(),
            word_results: Default::default(),
            base_identity,
            state: match base {
                Some(base) => base.advance(prepared, &removed),
                None => prepared.into_state(),
            },
        }
    }
    pub fn remove_record(&mut self, id: &str) {
        self.removed.push(id.into());
    }
}
#[wasm_bindgen]

impl EvaluationSession {
    #[wasm_bindgen(constructor)]
    pub fn new(bytes: &[u8]) -> std::result::Result<EvaluationSession, JsValue> {
        let state = jvc_state::EvaluatedState::from_input(&evaluation_input(bytes).map_err(fail)?);
        Ok(Self {
            state,
            identity: session_identity(),
            preparation: Default::default(),
            preparation_generation: Default::default(),
            word_results: Default::default(),
            base_identity: None,
        })
    }
    pub fn fork(&self, options: &[u8]) -> std::result::Result<EvaluationSessionBuilder, JsValue> {
        let mut builder = EvaluationSessionBuilder::new(options)?;
        if !builder.has_import_selections {
            builder.prepared.inherit_import_selections(&self.state);
            builder.inherited_import_selections = true;
        }
        builder.base = Some(self.state.clone());
        builder.base_identity = Some(self.identity.clone());
        Ok(builder)
    }
    pub fn checkpoint(&self, binding: &str) -> std::result::Result<Vec<u8>, JsValue> {
        self.state.checkpoint(binding).map_err(fail)
    }
    pub fn result_checkpoint(&self, binding: &str) -> std::result::Result<Vec<u8>, JsValue> {
        self.state.result_checkpoint(binding).map_err(fail)
    }
    /// Records come from private storage, independently of the result checkpoint.
    pub fn restore_host_result_checkpoint(
        bytes: &[u8],
        binding: &str,
        records: &[u8],
    ) -> std::result::Result<EvaluationSession, JsValue> {
        let records: Vec<HostRecord> = serde_json::from_slice(records)
            .map_err(|e| fail(Error::new("host_record", e.to_string())))?;
        if records
            .iter()
            .any(|r| r.version != HOST_RECORD_VERSION || r.id != r.state.id())
        {
            return Err(fail(Error::new(
                "host_record",
                "extraction version or event ID does not match",
            )));
        }
        Ok(Self {
            identity: session_identity(),
            preparation: Default::default(),
            preparation_generation: Default::default(),
            word_results: Default::default(),
            base_identity: None,
            state: jvc_state::EvaluatedState::restore_host_result_checkpoint(
                bytes,
                binding,
                records.into_iter().map(|r| r.state).collect(),
            )
            .map_err(fail)?,
        })
    }
    /// The host must check an independent trusted digest and exact binding first.
    pub fn restore_host_checkpoint(
        bytes: &[u8],
        binding: &str,
    ) -> std::result::Result<EvaluationSession, JsValue> {
        Ok(Self {
            identity: session_identity(),
            preparation: Default::default(),
            preparation_generation: Default::default(),
            word_results: Default::default(),
            base_identity: None,
            state: jvc_state::EvaluatedState::restore_host_checkpoint(bytes, binding)
                .map_err(fail)?,
        })
    }
    pub fn with_overlay(
        &self,
        overlay: Option<Vec<u8>>,
    ) -> std::result::Result<EvaluationSession, JsValue> {
        Ok(Self {
            state: self.state.with_overlay(overlay_value(overlay)?),
            identity: session_identity(),
            preparation: Default::default(),
            preparation_generation: Default::default(),
            word_results: Default::default(),
            base_identity: None,
        })
    }
    pub fn summary(&self) -> std::result::Result<String, JsValue> {
        #[derive(Serialize)]
        struct Summary<'a> {
            available: bool,
            reasons: &'a BTreeSet<String>,
            selected_view: &'a str,
            events: usize,
        }
        let evaluation = self.state.evaluation();
        output(Summary {
            available: evaluation.available,
            reasons: &evaluation.reasons,
            selected_view: &evaluation.selected_view,
            events: self.state.event_count(),
        })
    }
    pub fn actors(&self) -> std::result::Result<String, JsValue> {
        output(&self.state.evaluation().lifecycle.key_actor)
    }
    pub fn update_statistics(&self) -> std::result::Result<String, JsValue> {
        output(self.state.statistics())
    }
    pub fn state_identity(&self) -> String {
        self.identity.clone()
    }
    /// A bounded patch for the exact parent session, or JSON null.
    pub fn state_delta(&self) -> String {
        let (Some(base), Some(changes)) = (&self.base_identity, self.state.judgment_changes())
        else {
            return "null".into();
        };
        let e = self.state.evaluation();
        let receipts: BTreeMap<_, _> = changes
            .receipts
            .iter()
            .map(|k| (k, &e.receipts[k]))
            .collect();
        let registers: BTreeMap<_, _> = changes
            .registers
            .iter()
            .map(|k| (k, &e.registers[k]))
            .collect();
        let judgments: BTreeMap<_, BTreeMap<_, _>> = changes
            .judgments
            .iter()
            .map(|(target, actors)| {
                (
                    target,
                    actors
                        .iter()
                        .map(|actor| (actor, &e.judgments[target][actor]))
                        .collect(),
                )
            })
            .collect();
        let Some((key_actor, groups)) = lifecycle_patch(e, &changes.actors) else {
            return "null".into();
        };
        #[derive(Serialize)]
        struct Delta<'a, R: Serialize, G: Serialize, J: Serialize, L: Serialize> {
            version: u8,
            base_session: &'a str,
            receipts: R,
            registers: G,
            judgments: J,
            lifecycle: L,
        }
        #[derive(Serialize)]
        struct Lifecycle<K: Serialize, G: Serialize> {
            key_actor: K,
            groups: G,
        }
        bounded_delta(Delta {
            version: STATE_EXPORT_VERSION,
            base_session: base,
            receipts,
            registers,
            judgments,
            lifecycle: Lifecycle { key_actor, groups },
        })
    }
    pub fn state(&self) -> std::result::Result<String, JsValue> {
        output(StateExport::new(self.state.evaluation()))
    }
    pub fn rank(&self, word: &str) -> std::result::Result<String, JsValue> {
        output(rank_word_state(self.state.evaluation(), word, None).map_err(fail)?)
    }
    /// Ranks one word with at most `reviewers` reviewer details per score.
    pub fn rank_with_reviewers(
        &self,
        word: &str,
        reviewers: usize,
    ) -> std::result::Result<String, JsValue> {
        output(rank_word_state(self.state.evaluation(), word, Some(reviewers)).map_err(fail)?)
    }
    /// Ranks one word with optional reviewer limit and conversion groups.
    pub fn rank_groups(
        &self,
        word: &str,
        reviewers: Option<usize>,
        groups: &[u8],
    ) -> std::result::Result<String, JsValue> {
        if groups.len() > 65536 {
            return Err(fail(Error::new(
                "resource_unavailable",
                "conversion groups exceed 65536 bytes",
            )));
        }
        let groups =
            parse_conversion_groups_value(&parse_json(groups).map_err(fail)?, "conversion")
                .map_err(fail)?;
        output(
            rank_word_state_with_groups(self.state.evaluation(), word, reviewers, &groups)
                .map_err(fail)?,
        )
    }
    /// The word-independent public inputs of a local ranking, as canonical JSON.
    pub fn ranking_base(&self) -> std::result::Result<String, JsValue> {
        let base = serde_json::to_value(self.state.evaluation().ranking_base())
            .map_err(|e| fail(Error::new("ranking_inputs", e.to_string())))?;
        canonical_value(&base).map(text).map_err(fail)
    }
    /// The public inputs of a local ranking that belong to one word.
    pub fn ranking_inputs(&self, word: &str) -> std::result::Result<String, JsValue> {
        output(self.state.evaluation().word_inputs(word))
    }
    /// The public inputs of a local ranking that belong to one word with
    /// optional conversion groups.
    pub fn ranking_inputs_with_groups(
        &self,
        word: &str,
        groups: &[u8],
    ) -> std::result::Result<String, JsValue> {
        if groups.len() > 65536 {
            return Err(fail(Error::new(
                "resource_unavailable",
                "conversion groups exceed 65536 bytes",
            )));
        }
        let groups =
            parse_conversion_groups_value(&parse_json(groups).map_err(fail)?, "conversion")
                .map_err(fail)?;
        output(
            self.state
                .evaluation()
                .word_inputs_with_groups(word, &groups)
                .map_err(fail)?,
        )
    }
}

fn overlay_value(overlay: Option<Vec<u8>>) -> std::result::Result<Option<Value>, JsValue> {
    overlay
        .map(|bytes| parse_json(&bytes).map_err(fail))
        .transpose()
        .map(|value| value.filter(|value| !value.is_null()))
}

/// Ranks words from the public ranking inputs of a server and a private
/// overlay. It holds one ranking base and no records.
#[wasm_bindgen]
pub struct PersonalRanker {
    base: jvc_state::RankingBase,
}
#[wasm_bindgen]
impl PersonalRanker {
    #[wasm_bindgen(constructor)]
    pub fn new(base: &[u8]) -> std::result::Result<PersonalRanker, JsValue> {
        Ok(Self {
            base: ranking_wire(base)?,
        })
    }
    /// Gives the result that `EvaluationSession::rank_with_reviewers` gives
    /// for the full evaluation with the same overlay.
    pub fn rank(
        &self,
        word: &str,
        inputs: &[u8],
        overlay: Option<Vec<u8>>,
        reviewers: Option<usize>,
    ) -> std::result::Result<String, JsValue> {
        let inputs: jvc_state::WordInputs = ranking_wire(inputs)?;
        let groups = inputs.conversion_groups();
        let evaluation =
            jvc_state::Evaluation::from_ranking_inputs(&self.base, word, &inputs).map_err(fail)?;
        let evaluation = evaluation
            .with_overlay(overlay_value(overlay)?.map(std::rc::Rc::new), |issuer| {
                evaluation.lifecycle.is_suspended(issuer)
            });
        output(rank_word_state_with_groups(&evaluation, word, reviewers, &groups).map_err(fail)?)
    }
}
fn ranking_wire<T: serde::de::DeserializeOwned>(bytes: &[u8]) -> std::result::Result<T, JsValue> {
    serde_json::from_slice(bytes).map_err(|e| fail(Error::new("ranking_inputs", e.to_string())))
}

fn assignment_status(current: Option<&str>, eligibility: &jvc_state::Eligibility) -> &'static str {
    if current == Some("active") || *eligibility == jvc_state::Eligibility::Eligible {
        "active"
    } else if current == Some("unavailable") || *eligibility != jvc_state::Eligibility::Inactive {
        "unavailable"
    } else {
        "inactive"
    }
}
#[cfg(test)]
mod admission_tests {
    use super::*;
    use jvc_core::{Header, body_descriptor, identity_from_seed, sign_header};

    #[test]
    fn admitted_bodies_round_trip_through_the_git_carrier() {
        let mut lines = Vec::new();
        for (index, body) in [
            json!({"name":7}),
            json!([]),
            json!(false),
            json!(7),
            json!("text"),
            Value::Null,
        ]
        .into_iter()
        .enumerate()
        {
            let bytes = canonical_value(&body).unwrap();
            let envelope = sign_header(
                &[231; 32],
                Header {
                    version: 1,
                    issuer: identity_from_seed(&[231; 32]),
                    previous: vec![],
                    nonce: format!("{index:032x}"),
                    action: json!({"kind":"identity.profile"}),
                    content: Some(body_descriptor(&bytes).unwrap()),
                },
            )
            .unwrap();
            let record = json!({"envelope":envelope.envelope(),"body":body});
            let prepared = prepare(&canonical_value(&record).unwrap());
            if !body.is_null() && !body.is_object() {
                assert_eq!(prepared.unwrap_err().code, "body_shape");
                continue;
            }
            let prepared = prepared.unwrap();
            assert_eq!(
                prepared["body_status"],
                if body.is_null() { "missing" } else { "invalid" }
            );
            lines.extend(canonical_value(&record).unwrap());
            lines.push(b'\n');
        }
        let snapshot = jvc_carrier::Snapshot::from_jsonl(&lines).unwrap();
        assert_eq!(snapshot.manifest().unwrap().events.count, 2);
        assert_eq!(snapshot.manifest().unwrap().bodies.count, 1);
        assert_eq!(
            jvc_carrier::Snapshot::from_jsonl(&snapshot.to_jsonl().unwrap())
                .unwrap()
                .manifest()
                .unwrap(),
            snapshot.manifest().unwrap()
        );
    }
}

#[cfg(test)]
mod aggregation_tests {
    use super::assignment_status;
    use jvc_state::Eligibility;
    #[test]
    fn unavailable_assignment_claim_survives_both_identifier_orders() {
        for claims in [
            [Eligibility::Inactive, Eligibility::Unknown],
            [Eligibility::Unknown, Eligibility::Inactive],
        ] {
            let mut status = None;
            for claim in claims {
                status = Some(assignment_status(status, &claim));
            }
            assert_eq!(status, Some("unavailable"));
            assert_eq!(assignment_status(status, &Eligibility::Eligible), "active");
        }
    }
}

#[cfg(test)]
mod state_output_tests {
    use super::*;

    #[test]
    fn evaluation_input_checks_each_distinct_key_once_and_every_signature() {
        let mut events = Vec::new();
        for i in 0..12u8 {
            let seed = [1 + i % 2; 32];
            let event = jvc_core::sign_header(
                &seed,
                jvc_core::Header {
                    version: 1,
                    issuer: jvc_core::identity_from_seed(&seed),
                    previous: vec![],
                    nonce: format!("{i:032x}"),
                    action: json!({"kind":"identity.merge"}),
                    content: None,
                },
            )
            .unwrap();
            events.push(String::from_utf8(event.canonical_envelope().unwrap()).unwrap());
        }
        let mut wire = json!({"events":events,"bodies":{},"selected_view":"unused",
            "import_selections":{}});
        let mut verifier = jvc_core::EnvelopeVerifier::default();
        let input =
            evaluation_input_with_verifier(&serde_json::to_vec(&wire).unwrap(), &mut verifier)
                .unwrap();
        assert_eq!(input.events.len(), 12);
        assert_eq!(verifier.public_key_checks(), 2);
        let mut bad: Value = serde_json::from_str(wire["events"][11].as_str().unwrap()).unwrap();
        // Re-encode the decoded SSHSIG without adding a test dependency.
        let encode = |bytes: &[u8]| {
            const ALPHABET: &[u8; 64] =
                b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
            bytes
                .chunks(3)
                .flat_map(|chunk| {
                    let a = chunk[0];
                    let b = chunk.get(1).copied().unwrap_or(0);
                    let c = chunk.get(2).copied().unwrap_or(0);
                    [
                        ALPHABET[(a >> 2) as usize],
                        ALPHABET[(((a & 3) << 4) | (b >> 4)) as usize],
                        if chunk.len() > 1 {
                            ALPHABET[(((b & 15) << 2) | (c >> 6)) as usize]
                        } else {
                            b'='
                        },
                        if chunk.len() > 2 {
                            ALPHABET[(c & 63) as usize]
                        } else {
                            b'='
                        },
                    ]
                })
                .map(char::from)
                .collect::<String>()
        };
        let mut signature = input.events[11].signature_bytes().to_vec();
        assert_eq!(encode(&signature), bad["signature"].as_str().unwrap());
        let end = signature.len();
        let scalar = &mut signature[end - 32..];
        let was_zero = scalar.iter().all(|byte| *byte == 0);
        scalar.fill(0);
        if was_zero {
            scalar[0] = 1;
        }
        bad["signature"] = json!(encode(&signature));
        wire["events"][11] = json!(serde_json::to_string(&bad).unwrap());
        let error =
            evaluation_input_with_verifier(&serde_json::to_vec(&wire).unwrap(), &mut verifier)
                .unwrap_err();
        assert_eq!(error, Error::new("signature", "Ed25519 equation failed"));
        assert_eq!(verifier.public_key_checks(), 2);
    }

    #[test]
    fn lifecycle_patch_includes_an_actor_present_in_only_one_map() {
        let mut evaluation = jvc_state::evaluate(
            &evaluation_input(include_bytes!("../tests/invalid-overlay.json")).unwrap(),
        );
        // A successor key: in `key_actor`, with no `groups` entry.
        evaluation
            .lifecycle
            .key_actor
            .insert("key-only".into(), "actor".into());
        evaluation
            .lifecycle
            .groups
            .insert("group-only".into(), BTreeSet::from(["group".to_string()]));
        let actors: BTreeSet<String> = ["key-only".into(), "group-only".into()].into();
        let (key_actor, groups) =
            lifecycle_patch(&evaluation, &actors).expect("actors present in one map still patch");
        assert_eq!(key_actor.len(), 1);
        assert!(key_actor.contains_key(&"key-only".to_string()));
        assert_eq!(groups.len(), 1);
        assert!(groups.contains_key(&"group-only".to_string()));
    }

    #[test]
    fn lifecycle_patch_refuses_an_actor_present_in_neither_map() {
        let evaluation = jvc_state::evaluate(
            &evaluation_input(include_bytes!("../tests/invalid-overlay.json")).unwrap(),
        );
        let actors: BTreeSet<String> = ["absent".into()].into();
        assert!(lifecycle_patch(&evaluation, &actors).is_none());
    }

    #[test]
    fn state_delta_writer_accepts_the_limit_and_falls_back_above_it() {
        let at_limit = "x".repeat(STATE_DELTA_LIMIT - 2);
        assert_eq!(bounded_delta(&at_limit).len(), STATE_DELTA_LIMIT);
        assert_eq!(bounded_delta(format!("{at_limit}x")), "null");
    }

    #[test]
    fn borrowed_state_output_keeps_unavailable_fields() {
        let state = jvc_state::EvaluatedState::from_input(
            &evaluation_input(include_bytes!("../tests/invalid-overlay.json")).unwrap(),
        );
        let evaluation = state.evaluation();
        let mut saved: Value =
            serde_json::from_slice(&state.checkpoint("oracle").unwrap()).unwrap();
        let mut previous = saved["evaluation"].take();
        previous["state_export_version"] = json!(STATE_EXPORT_VERSION);
        for publication in previous["publications"]
            .as_object_mut()
            .unwrap()
            .values_mut()
        {
            let row = publication.as_object_mut().unwrap();
            for field in [
                "observations",
                "controller_candidates",
                "witness_contributions",
            ] {
                row.remove(field);
            }
            let bits = row["conversions"].as_u64().unwrap() as u8;
            row.insert(
                "conversions".into(),
                json!(jvc_core::conversion_names(bits)),
            );
            row.insert("account_control".into(), Value::Null);
            row.insert("account_authority_applied".into(), json!(false));
        }
        previous["publication_statuses"] = json!(
            evaluation
                .publications
                .keys()
                .filter_map(
                    |id| jvc_state::publication_status(evaluation, id).map(|status| (id, status))
                )
                .collect::<BTreeMap<_, _>>()
        );
        previous["account_controls"] = json!(
            evaluation
                .accounts
                .iter()
                .map(|(key, account)| (
                    key,
                    jvc_state::account_control(
                        evaluation,
                        "",
                        &account.account.origin,
                        account.account.account
                    )
                ))
                .collect::<BTreeMap<_, _>>()
        );
        assert_eq!(
            serde_json::to_value(StateExport::new(evaluation)).unwrap(),
            previous
        );
    }

    #[test]
    fn word_id_spellings_joined_rejects_empty_input() {
        assert!(!valid_word_id_spellings(""));
        assert!(word_id_spellings_joined("").is_err());
        let expected = jvc_core::word_id_for_lojban_spelling("cukta").unwrap();
        assert_eq!(word_id_spellings_joined("cukta").unwrap(), expected);
    }
}
