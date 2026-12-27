//! Run every shared format vector on the native core.
//! See `crates/jvc-core/tests/fixtures/README.md` for the case format.
use jvc_core::{BodyAvailability, Error, verify_envelope};
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, BTreeSet};

struct Record {
    id: String,
    header: Value,
    /// The canonical envelope. A case with an invalid envelope has none.
    envelope: Option<String>,
    body: Option<Vec<u8>>,
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap()
}
fn bytes(value: &Value) -> Vec<u8> {
    hex::decode(text(value)).unwrap()
}
/// An expected error is a code, or a code with its exact message.
fn assert_error(name: &str, expected: &Value, error: &Error) {
    let expected = text(expected);
    assert!(
        expected == error.code || expected == error.to_string(),
        "{name}: expected {expected}, received {error}"
    );
}
fn accented(spelling: &str) -> bool {
    jvc_core::strip_acute_accents(spelling) != spelling
}

fn json_case(name: &str, case: &Value) {
    let result = jvc_core::canonicalize_json(&bytes(&case["input_hex"]));
    match case["expect"].get("error") {
        Some(expected) => assert_error(name, expected, &result.unwrap_err()),
        None => assert_eq!(result.unwrap(), bytes(&case["derived"]["canonical_hex"])),
    }
}
fn spelling_case(name: &str, case: &Value) {
    let spelling = text(&case["text"]);
    let id = jvc_core::word_id(&json!({"language":"jbo","spelling":spelling}));
    let short = jvc_core::word_id_for_lojban_spelling(spelling);
    assert_eq!(id, short, "{name}");
    assert_eq!(id.is_ok(), jvc_core::valid_word_id_spelling(spelling));
    match case["expect"].get("error") {
        Some(expected) => assert_error(name, expected, &id.unwrap_err()),
        None => {
            assert_eq!(id.unwrap(), text(&case["derived"]["id"]), "{name}");
            let plain = jvc_core::strip_acute_accents(spelling);
            assert_eq!(plain, text(&case["expect"]["plain"]), "{name}");
            let word = json!({"language":"jbo","spelling":plain});
            assert_eq!(
                jvc_core::canonical_value(&word).unwrap(),
                bytes(&case["derived"]["canonical_hex"])
            );
        }
    }
}
fn prepare_case(name: &str, case: &Value) {
    let source = text(&case["text"]);
    let expect = &case["expect"];
    let option = |result: jvc_core::Result<String>| result.map_or(Value::Null, Value::String);
    assert_eq!(
        option(jvc_core::author_spelling(source)),
        expect["spelling"],
        "{name}"
    );
    assert_eq!(
        option(jvc_core::compose_spelling(source)),
        expect["source"],
        "{name}"
    );
    assert_eq!(jvc_core::author_text(source), text(&expect["name"]));
}
fn rafsi_case(name: &str, case: &Value) {
    let word = jvc_core::word_id_for_lojban_spelling(text(&case["word"])).unwrap();
    let rafsi = text(&case["rafsi"]);
    let pair = jvc_core::rafsi_pair_id(&word, rafsi).ok();
    assert_eq!(pair.as_deref(), case["derived"]["id"].as_str(), "{name}");
    assert_eq!(pair.is_some(), case["expect"]["pair"], "{name}");
    let claim = jvc_core::validate_claim_rafsi(rafsi).is_ok();
    assert_eq!(claim, case["expect"]["claim"], "{name}");
    assert_eq!(claim, pair.is_some() && !accented(rafsi), "{name}");
}
fn address_case(name: &str, case: &Value) {
    let (address, expect) = (text(&case["text"]), &case["expect"]);
    assert_eq!(
        jvc_core::is_https_address(address),
        expect["address"],
        "{name}"
    );
    assert_eq!(
        jvc_core::is_https_origin(address),
        expect["origin"],
        "{name}"
    );
}
fn language_case(name: &str, case: &Value) {
    let valid = jvc_core::is_language_tag(text(&case["text"]));
    assert_eq!(valid, case["expect"]["valid"], "{name}");
}

/// Stored body bytes. Text parts keep malformed and repetitive bodies readable.
fn body(case: &Value) -> Option<Vec<u8>> {
    if let Some(parts) = case.get("body_text") {
        let parts = parts.as_array().unwrap().iter();
        return Some(
            parts
                .map(|part| match part {
                    Value::String(text) => text.clone(),
                    part => text(&part[1]).repeat(part[0].as_u64().unwrap() as usize),
                })
                .collect::<String>()
                .into_bytes(),
        );
    }
    case["derived"].get("body_hex").map(bytes)
}
fn record_case(name: &str, case: &Value) -> Record {
    let (derived, expect) = (&case["derived"], &case["expect"]);
    let header = bytes(&derived["header_hex"]);
    let id = text(&derived["id"]).to_owned();
    let body = body(case);
    let parsed: Value = serde_json::from_slice(&header).unwrap();
    let wire = json!({"id":id,"header":parsed,"signature":derived["signature"]});
    let event = verify_envelope(&serde_json::to_vec(&wire).unwrap());
    if let Some(expected) = expect.get("error") {
        assert_error(name, expected, &event.unwrap_err());
        return Record {
            id,
            header: parsed,
            envelope: None,
            body,
        };
    }
    let event = event.unwrap_or_else(|error| panic!("{name}: {error}"));
    assert_eq!(event.canonical_header(), header, "{name}");
    assert_eq!(event.id(), id, "{name}");
    match jvc_core::validate_action(event.header()) {
        Ok(()) => assert_eq!(expect["action"], "valid", "{name}"),
        Err(error) => assert_error(name, &expect["action"], &error),
    }
    match jvc_core::inspect_body(&event, body.as_deref()) {
        BodyAvailability::Absent => assert_eq!(expect["body"], "none", "{name}"),
        BodyAvailability::Missing => assert_eq!(expect["body"], "missing", "{name}"),
        BodyAvailability::Valid { .. } => assert_eq!(expect["body"], "valid", "{name}"),
        BodyAvailability::Invalid { reason } => {
            let expected = text(&expect["body"]);
            assert!(
                reason == expected || reason.split(':').next() == Some(expected),
                "{name}: expected {expected}, received {reason}"
            );
        }
    }
    Record {
        id,
        header: parsed,
        envelope: Some(String::from_utf8(event.canonical_envelope().unwrap()).unwrap()),
        body,
    }
}

type Records = BTreeMap<String, Record>;
fn evaluate(
    names: &BTreeSet<&str>,
    records: &Records,
    without: &[&str],
    view: &str,
    explicit: Option<&Value>,
) -> Value {
    let view = &records[view];
    // A state case carries its selections; pass them through unchanged. The short
    // form (every import set selects all supplied publications of its importer)
    // remains only for the import cases.
    let selections: Map<String, Value> = match explicit {
        Some(selections) => selections.as_object().unwrap().clone(),
        None => {
            let policy: Value = serde_json::from_slice(view.body.as_deref().unwrap()).unwrap();
            policy["import_sets"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(|set| {
                    let mut ids: Vec<_> = names
                        .iter()
                        .map(|name| &records[*name])
                        .filter(|record| {
                            record.header["issuer"] == set["importer"]
                                && record.header["action"]["origin"] == "import"
                        })
                        .map(|record| record.id.as_str())
                        .collect();
                    ids.sort_unstable();
                    (!ids.is_empty()).then(|| (text(&set["selection"]).to_owned(), json!(ids)))
                })
                .collect()
        }
    };
    let mut events = Vec::new();
    let mut bodies = Map::new();
    for name in names {
        let record = &records[*name];
        events.push(record.envelope.clone().unwrap());
        if let Some(body) = record.body.as_ref().filter(|_| !without.contains(name)) {
            let body = String::from_utf8(body.clone()).unwrap();
            bodies.insert(record.id.clone(), body.into());
        }
    }
    let input = json!({
        "events":events,"bodies":bodies,"selected_view":view.id,"import_selections":selections,
    });
    jvc_runtime::evaluate_bytes(&serde_json::to_vec(&input).unwrap()).unwrap()
}
fn names(value: &Value) -> Vec<&str> {
    value
        .as_array()
        .map_or_else(Vec::new, |names| names.iter().map(text).collect())
}
fn state_case(name: &str, case: &Value, records: &Records) {
    let view = text(&case["view"]);
    let set = names(&case["records"]).into_iter().chain([view]).collect();
    let state = evaluate(
        &set,
        records,
        &names(&case["without_bodies"]),
        view,
        Some(&case["derived"]["import_selections"]),
    );
    let checks = case["derived"]["expect"].as_array().unwrap();
    assert!(!checks.is_empty());
    for check in checks {
        let value = check[0]
            .as_array()
            .unwrap()
            .iter()
            .fold(&state, |value, key| &value[text(key)]);
        assert_eq!(*value, check[1], "{name}: {}", check[0]);
    }
}
/// The importers run in TypeScript. This checks the carriers that they must write.
fn import_case(name: &str, case: &Value, records: &Records) {
    let carriers = names(&case["expect"]["carriers"]);
    let view = *carriers.last().unwrap();
    let state = evaluate(
        &carriers.iter().copied().collect(),
        records,
        &[],
        view,
        None,
    );
    assert_eq!(state["available"], true, "{name}");
    for carrier in carriers {
        assert_eq!(
            state["receipts"][&records[carrier].id],
            json!({"body":"valid","interpretation":"effective","reasons":[]}),
            "{name}: {carrier}"
        );
    }
}

#[test]
fn every_shared_format_vector_has_its_expected_result() {
    let vectors: Value = serde_json::from_str(include_str!(
        "../../jvc-core/tests/fixtures/format-vectors.json"
    ))
    .unwrap();
    assert_eq!(vectors["format"], "jbovlacku-format-vectors-v1");
    let mut records = Records::new();
    let mut kinds = BTreeMap::<&str, usize>::new();
    for case in vectors["cases"].as_array().unwrap() {
        let (name, kind) = (text(&case["name"]), text(&case["kind"]));
        match kind {
            "json" => json_case(name, case),
            "spelling" => spelling_case(name, case),
            "prepare" => prepare_case(name, case),
            "rafsi" => rafsi_case(name, case),
            "address" => address_case(name, case),
            "language" => language_case(name, case),
            "record" => {
                records.insert(name.into(), record_case(name, case));
            }
            "state" => state_case(name, case, &records),
            "import" => import_case(name, case, &records),
            _ => panic!("{name}: this runner does not know the kind {kind}"),
        }
        *kinds.entry(kind).or_default() += 1;
    }
    assert_eq!(kinds.len(), 9, "{kinds:?}");
}
