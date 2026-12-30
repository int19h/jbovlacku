//! Ranking from the public ranking inputs gives the JSON that ranking the full
//! evaluation gives. These tests guard the wire: if ranking reads a field that
//! the wire lacks, the two results differ.
use jvc_core::virtual_definition_id_parts;
use jvc_runtime::{rank_word_state, rank_word_state_with_groups};
use jvc_state::{ConversionGroup, Evaluation, RANKING_PASSES, RankingBase, WordInputs};
use serde::{Serialize, de::DeserializeOwned};
use serde_json::{Map, Value, json};
use std::rc::Rc;

const EXACT: [&str; 2] = ["simple-routes-bounds-v1", "simple-routes-shun-v1"];

// People. The number is the key.
const READER: u8 = 1;
const SUBJECT: u8 = 2;
const ROOT_HALF: u8 = 3;
const ROOT_TWO: u8 = 4;
const ROOT_ZERO: u8 = 5;
/// A root that the view names by an old key.
const ROOT_MOVED: u8 = 6;
const EXCLUDED: u8 = 7;
/// Excluded by an old key.
const EXCLUDED_MOVED: u8 = 8;
const SUSPENDED: u8 = 9;
const ANN: u8 = 10;
const BOB: u8 = 11;
const CID: u8 = 12;
const DEE: u8 = 13;
/// Known only from a judgment on a publication of an unselected import.
const STRANGER: u8 = 14;
/// Known only from a judgment on a publication without an effective receipt.
const VISITOR: u8 = 15;
/// Known only from a cleared judgment.
const GUEST: u8 = 16;
/// Known to no public record.
const OUTSIDE: u8 = 17;
/// Ignored broadly by the reader in public, and trusted for one narrow scope.
const ALLY: u8 = 18;
/// Known only from a judgment on the canonical converted word's stored definition.
const CANON_JUDGE: u8 = 19;
/// Known only from a judgment on a virtual target.
const VIRTUAL_JUDGE: u8 = 20;
const OLD_ROOT: u8 = 0x86;
const OLD_EXCLUDED: u8 = 0x88;
const OLD_SUSPENDED: u8 = 0x89;
const OLD_ANN: u8 = 0x8a;
const OLD_READER: u8 = 0x81;

fn key(n: u8) -> String {
    format!("ed25519:{n:064x}")
}
fn id(prefix: &str, n: u32) -> String {
    format!("{prefix}{n:064x}")
}
fn view() -> String {
    id("jve1:", 0xff)
}
/// Its definitions are judged by people whom every kind of scope reaches.
fn scoped_word() -> String {
    id("jvw1:", 1)
}
/// It has definitions in several languages.
fn multilingual_word() -> String {
    id("jvw1:", 2)
}
/// Its publications cover the publication states.
fn states_word() -> String {
    id("jvw1:", 3)
}
/// It has one judged definition and no rules of its own.
fn quiet_word() -> String {
    id("jvw1:", 4)
}
/// It has native and imported definitions in one language, each with and without a judgment.
fn imported_word() -> String {
    id("jvw1:", 6)
}
/// Base word whose definitions feed conversion groups.
fn base_word() -> String {
    id("jvw1:", 7)
}
/// Second base word that holds a retained definition without a body.
fn missing_base_word() -> String {
    id("jvw1:", 8)
}
/// Canonical converted word (`te` + base).
fn canonical_converted_word() -> String {
    id("jvw1:", 9)
}
/// Alias converted word (`ter` + base lujvo).
fn alias_converted_word() -> String {
    id("jvw1:", 10)
}
fn words() -> [String; 6] {
    [
        scoped_word(),
        multilingual_word(),
        states_word(),
        quiet_word(),
        id("jvw1:", 5), // No publication names this word.
        imported_word(),
    ]
}
fn q(numerator: i64, denominator: i64) -> Value {
    json!({"numerator": numerator, "denominator": denominator})
}
fn scope(kind: &str, word: &str, language: &str) -> Value {
    json!({"kind": kind, "word": word, "language": language})
}
fn everything() -> Value {
    scope("*", "*", "*")
}
fn narrow() -> Value {
    scope("definition", &scoped_word(), "en")
}

struct Publications {
    publications: Map<String, Value>,
    receipts: Map<String, Value>,
    judgments: Map<String, Value>,
}
impl Publications {
    /// Adds a publication with ordinary states, and then applies `changes`.
    fn add(
        &mut self,
        word: &str,
        language: Option<&str>,
        assignment: Option<u32>,
        changes: Value,
    ) -> String {
        let event = id("jve1:", self.publications.len() as u32 + 1);
        let mut publication = json!({
            "id": event, "issuer": key(ANN), "word": word, "language": language,
            "kind": if assignment.is_some() { "rafsi.publish" } else { "definition.publish" },
            "assignment": assignment.map(|n| id("jvr1:", n)),
            "lineage": {}, "imported": false, "source": null, "source_record": null,
            "account": null, "authority": "native", "controller": null, "claim": null,
            "observations": [], "status_frontier": [], "deciding_claim": null,
            "controller_candidates": [], "missing": [], "reasons": [],
            "content_available": true, "conversions": 0, "frame_reviewed": false,
            "eligible": "eligible", "status": "active",
        });
        let mut interpretation = json!("effective");
        let mut receipt_body = json!("valid");
        let mut receipt_reasons = json!([]);
        let mut judgments = json!([[ROOT_TWO, "bless"]]);
        for (field, value) in changes.as_object().unwrap() {
            match field.as_str() {
                "interpretation" => interpretation = value.clone(),
                "receipt_body" => receipt_body = value.clone(),
                "receipt_reasons" => receipt_reasons = value.clone(),
                "judgments" => judgments = value.clone(),
                _ => publication[field] = value.clone(),
            }
        }
        let target = assignment.map_or(event.clone(), |n| id("jvr1:", n));
        for judgment in judgments.as_array().unwrap() {
            let person = key(judgment[0].as_u64().unwrap() as u8);
            self.judgments
                .entry(target.clone())
                .or_insert_with(|| json!({}))[person] = judgment[1].clone();
        }
        self.receipts.insert(
            event.clone(),
            json!({"interpretation": interpretation, "body": receipt_body, "reasons": receipt_reasons}),
        );
        self.publications.insert(event.clone(), publication);
        event
    }

    fn judge_virtual(&mut self, base: &str, conv: &str, rows: &[(u8, &str)]) -> String {
        let target = virtual_definition_id_parts(base, conv).unwrap();
        for (person, verdict) in rows {
            self.judgments
                .entry(target.clone())
                .or_insert_with(|| json!({}))[key(*person)] = json!(verdict);
        }
        target
    }
}

fn evaluation_json(calculation: &str) -> Value {
    let mut all = Publications {
        publications: Map::new(),
        receipts: Map::new(),
        judgments: Map::new(),
    };
    let word = scoped_word();
    let judged = |rows: Value| json!({ "judgments": rows });
    all.add(
        &word,
        Some("en"),
        None,
        judged(json!([
            [SUBJECT, "bless"],
            [ANN, "bless"],
            [BOB, "curse"],
            [ROOT_ZERO, "bless"]
        ])),
    );
    all.add(
        &word,
        Some("en"),
        None,
        judged(json!([
            [ALLY, "bless"],
            [CID, "bless"],
            [DEE, "curse"],
            [ANN, "clear"],
            [ROOT_TWO, "conflicted"],
            [EXCLUDED, "bless"]
        ])),
    );
    all.add(
        &word,
        Some("en"),
        None,
        judged(json!([
            [ROOT_MOVED, "bless"],
            [SUSPENDED, "bless"],
            [EXCLUDED_MOVED, "curse"],
            [ROOT_HALF, "curse"]
        ])),
    );
    all.add(
        &word,
        None,
        Some(1),
        judged(json!([[ANN, "bless"], [DEE, "bless"], [BOB, "curse"]])),
    );
    all.add(
        &word,
        None,
        Some(1),
        json!({"issuer": key(BOB), "judgments": [[CID, "bless"]]}),
    );
    all.add(
        &word,
        None,
        Some(1),
        json!({"issuer": key(CID), "eligible": "inactive", "judgments": []}),
    );
    all.add(
        &word,
        None,
        Some(2),
        judged(json!([
            [DEE, "conflicted"],
            [CID, "clear"],
            [ROOT_HALF, "curse"]
        ])),
    );
    // Three of these languages have the graph of "fr" and one more person each.
    // That person has no weight, but the ranking counts the work of each
    // different graph. So a lost person changes the result.
    let word = multilingual_word();
    let both = json!([[ROOT_TWO, "bless"], [ROOT_HALF, "curse"]]);
    for language in ["en", "jbo", "fr", "eo"] {
        all.add(&word, Some(language), None, judged(both.clone()));
    }
    all.add(
        &word,
        Some("jbo"),
        None,
        json!({"eligible": "not_selected", "judgments": [[STRANGER, "bless"]]}),
    );
    all.add(
        &word,
        Some("eo"),
        None,
        json!({"interpretation": "inert", "judgments": [[VISITOR, "bless"]]}),
    );
    all.add(
        &word,
        Some("ru"),
        None,
        judged(json!([
            [ROOT_TWO, "bless"],
            [ROOT_HALF, "curse"],
            [GUEST, "clear"]
        ])),
    );
    let word = states_word();
    for eligible in ["eligible", "inactive", "unknown", "not_selected"] {
        for status in [
            "active",
            "deprecated",
            "conflicted",
            "uncertain",
            "unavailable",
        ] {
            all.add(
                &word,
                Some("en"),
                None,
                json!({"eligible": eligible, "status": status}),
            );
        }
    }
    all.add(&word, Some("en"), None, json!({"content_available": false}));
    for interpretation in ["pending", "suspended", "inert", "unavailable"] {
        all.add(
            &word,
            Some("en"),
            None,
            json!({"interpretation": interpretation}),
        );
    }
    for (assignment, eligible) in [
        (3, "inactive"),
        (3, "unknown"),
        (4, "inactive"),
        (5, "not_selected"),
        (6, "unknown"),
        (6, "eligible"),
    ] {
        all.add(&word, None, Some(assignment), json!({"eligible": eligible}));
    }
    all.add(&quiet_word(), Some("en"), None, json!({}));
    // Imported definitions come before native ones in ID order, so any rule
    // that puts native definitions first changes the layers on the full path.
    let word = imported_word();
    for (imported, judgments) in [
        (true, json!([[READER, "bless"]])),
        (false, json!([[READER, "bless"]])),
        (true, json!([])),
        (false, json!([])),
    ] {
        all.add(
            &word,
            Some("en"),
            None,
            if imported {
                json!({
                    "imported": true,
                    "authority": "none",
                    "source": "jbovlaste",
                    "judgments": judgments,
                })
            } else {
                judged(judgments)
            },
        );
    }

    let rule = |actor: u8, subject: u8, scope: Value, values: &[&str]| json!({"actor": key(actor), "subject": key(subject), "scope": scope, "values": values});
    let mut key_actor: Map<String, Value> =
        (1..=20).map(|n| (key(n), Value::String(key(n)))).collect();
    for (old, person) in [
        (OLD_ROOT, ROOT_MOVED),
        (OLD_EXCLUDED, EXCLUDED_MOVED),
        (OLD_SUSPENDED, SUSPENDED),
        (OLD_ANN, ANN),
        (OLD_READER, READER),
    ] {
        key_actor.insert(key(old), key(person).into());
    }
    json!({
        "selected_view": view(), "available": true, "reasons": [],
        "receipts": all.receipts,
        "lifecycle": {
            "key_actor": key_actor, "groups": {}, "successor": {}, "retired": [], "compromised": [],
            "suspended": {key(SUSPENDED): [id("jve1:", 0xe1), id("jve1:", 0xe2)]},
        },
        "publications": all.publications,
        "accounts": {}, "registers": {}, "judgments": all.judgments,
        "policy": {
            "calculation": calculation, "H": q(3, 1), "alpha": q(1, 2), "work": 1_000_000,
            "roots": [
                {"identity": key(ROOT_HALF), "q": q(1, 2)},
                {"identity": key(ROOT_TWO), "q": q(2, 1)},
                {"identity": key(ROOT_ZERO), "q": q(0, 1)},
                {"identity": key(OLD_ROOT), "q": q(3, 2)},
                {"identity": key(EXCLUDED), "q": q(1, 1)},
                {"identity": key(EXCLUDED_MOVED), "q": q(1, 1)},
                {"identity": key(SUSPENDED), "q": q(1, 1)},
            ],
            "excluded": [
                {"identity": key(EXCLUDED), "evidence": []},
                {"identity": key(OLD_EXCLUDED), "evidence": []},
            ],
        },
        "overlay": null, "policies": [], "policy_history": {}, "selections": {},
        "trust": [
            rule(READER, SUBJECT, everything(), &["heed"]),
            rule(READER, SUBJECT, narrow(), &["shun"]),
            rule(READER, ALLY, everything(), &["shun"]),
            rule(READER, ALLY, narrow(), &["heed"]),
            rule(READER, ANN, everything(), &["heed"]),
            rule(READER, BOB, scope("definition", "*", "en"), &["shun"]),
            rule(ROOT_TWO, ANN, everything(), &["heed"]),
            rule(ROOT_TWO, BOB, scope("definition", "*", "en"), &["heed"]),
            rule(ROOT_HALF, CID, scope("*", "*", "en"), &["heed"]),
            rule(ROOT_HALF, BOB, scope("rafsi", "*", "*"), &["heed"]),
            rule(ROOT_MOVED, DEE, scope("*", &scoped_word(), "*"), &["heed"]),
            rule(ROOT_MOVED, BOB, narrow(), &["heed"]),
            rule(ANN, SUBJECT, everything(), &["heed"]),
            rule(ANN, ALLY, everything(), &["heed"]),
            rule(SUBJECT, CID, everything(), &["heed"]),
            rule(ROOT_TWO, CID, scope("definition", "*", "en"), &["shun"]),
            rule(ANN, DEE, everything(), &["heed", "shun"]),
            rule(ROOT_TWO, DEE, everything(), &["heed"]),
            rule(ROOT_TWO, DEE, narrow(), &["clear"]),
            rule(BOB, ANN, scope("definition", &states_word(), "en"), &["heed"]),
        ],
    })
}
fn evaluation(value: Value) -> Evaluation {
    serde_json::from_value(value).unwrap()
}

fn overlay(issuer: Option<u8>, roots: &[(u8, Value)], trust: &[Value], blocked: &[Value]) -> Value {
    let sorted = |mut items: Vec<Value>| {
        items.sort_by_key(|item| jvc_core::canonical_value(item).unwrap());
        items
    };
    let roots = roots
        .iter()
        .map(|(person, q)| json!({"identity": key(*person), "q": q}))
        .collect();
    json!({
        "version": 2, "base_view": view(), "root_changes": sorted(roots),
        "trust": sorted(trust.to_vec()), "blocked": sorted(blocked.to_vec()),
        "work": null, "public_shun_issuer": issuer.map(key),
    })
}
fn private(issuer: u8, subject: u8, scope: Value, value: &str, weight: Value) -> Value {
    json!({"issuer": key(issuer), "subject": key(subject), "scope": scope, "value": value, "weight": weight})
}
fn as_root(person: u8) -> Vec<(u8, Value)> {
    vec![(person, q(1, 1))]
}
fn reader() -> Value {
    overlay(Some(READER), &as_root(READER), &[], &[])
}
fn reader_with_clear() -> Value {
    let clear = private(READER, SUBJECT, narrow(), "clear", Value::Null);
    overlay(Some(READER), &as_root(READER), &[clear], &[])
}
fn reader_clearing_narrow_trust() -> Value {
    let clear = private(READER, ALLY, narrow(), "clear", Value::Null);
    overlay(Some(READER), &as_root(READER), &[clear], &[])
}
fn outside_root() -> Value {
    overlay(
        Some(OUTSIDE),
        &as_root(OUTSIDE),
        &[
            private(OUTSIDE, SUBJECT, everything(), "heed", Value::Null),
            private(OUTSIDE, BOB, narrow(), "heed", q(1, 3)),
        ],
        &[],
    )
}
fn overlays() -> Vec<(&'static str, Option<Value>)> {
    let mut blocks = overlay(
        Some(READER),
        &[
            (READER, q(1, 1)),
            (ROOT_HALF, Value::Null),
            (ROOT_ZERO, q(3, 4)),
        ],
        &[
            private(READER, DEE, everything(), "heed", q(5, 2)),
            private(READER, CID, everything(), "shun", Value::Null),
            private(READER, ANN, scope("definition", "*", "en"), "heed", q(1, 3)),
        ],
        &[
            json!({"identity": key(OLD_ANN), "scope": scope("rafsi", "*", "*")}),
            json!({"identity": key(BOB), "scope": scope("*", &scoped_word(), "*")}),
        ],
    );
    blocks["work"] = json!(5_000);
    let mut other_view = reader();
    other_view["base_view"] = json!(id("jve1:", 0xfe));
    let mut version1 = overlay(
        None,
        &[],
        &[],
        &[json!({"identity": key(ANN), "scope": everything()})],
    );
    version1["version"] = json!(1);
    version1
        .as_object_mut()
        .unwrap()
        .remove("public_shun_issuer");
    let old_key = private(OLD_READER, DEE, everything(), "heed", Value::Null);
    vec![
        ("site", None),
        ("anonymous", Some(overlay(None, &[], &[], &[]))),
        ("reader", Some(reader())),
        ("private clear", Some(reader_with_clear())),
        (
            "private clear of narrow trust",
            Some(reader_clearing_narrow_trust()),
        ),
        ("root outside the graph", Some(outside_root())),
        ("blocks, weights, and work", Some(blocks)),
        (
            "suspended issuer",
            Some(overlay(Some(SUSPENDED), &[], &[], &[])),
        ),
        (
            "suspended issuer by an old key",
            Some(overlay(Some(OLD_SUSPENDED), &[], &[], &[])),
        ),
        (
            "issuer by an old key",
            Some(overlay(
                Some(OLD_READER),
                &as_root(OLD_READER),
                &[old_key],
                &[],
            )),
        ),
        ("another base view", Some(other_view)),
        ("version 1", Some(version1)),
    ]
}

fn over_the_wire<T: Serialize + DeserializeOwned>(value: &T) -> T {
    serde_json::from_slice(&serde_json::to_vec(value).unwrap()).unwrap()
}
fn rank(evaluation: &Evaluation, overlay: &Option<Value>, word: &str) -> jvc_core::Result<Value> {
    let scoped = evaluation.with_overlay(overlay.clone().map(Rc::new), |issuer| {
        evaluation.lifecycle.is_suspended(issuer)
    });
    rank_word_state(&scoped, word, Some(64))
}
/// Ranks on both paths, and gives the result that they share.
fn both(full: &Evaluation, overlay: &Option<Value>, word: &str) -> jvc_core::Result<Value> {
    let base: RankingBase = over_the_wire(&full.ranking_base());
    let inputs: WordInputs = over_the_wire(&full.word_inputs(word));
    let small = Evaluation::from_ranking_inputs(&base, word, &inputs).unwrap();
    let expected = rank(full, overlay, word);
    assert_eq!(rank(&small, overlay, word), expected);
    expected
}
fn net(result: &Value, target: &str) -> Value {
    result["scores"]
        .as_array()
        .unwrap()
        .iter()
        .find(|score| score["target"] == target)
        .unwrap()["net"]
        .clone()
}

#[test]
fn ranking_inputs_give_the_ranking_of_the_full_evaluation() {
    for calculation in EXACT {
        let full = evaluation(evaluation_json(calculation));
        let ranker = jvc_runtime::PersonalRanker::new(
            &serde_json::to_vec(&full.ranking_base()).unwrap(),
        )
        .unwrap();
        for (label, overlay) in overlays() {
            for word in words() {
                let result = both(&full, &overlay, &word).unwrap();
                let bytes = ranker
                    .rank(
                        &word,
                        &serde_json::to_vec(&full.word_inputs(&word)).unwrap(),
                        overlay.as_ref().map(|v| serde_json::to_vec(v).unwrap()),
                        Some(64),
                    )
                    .unwrap();
                assert_eq!(bytes, result.to_string(), "{calculation}, {label}, {word}");
                let refused = [
                    "suspended issuer",
                    "suspended issuer by an old key",
                    "another base view",
                ]
                .contains(&label);
                assert_eq!(
                    result["scores"].as_array().unwrap().is_empty(),
                    refused || word == words()[4],
                    "{calculation}, {label}, {word}"
                );
            }
        }
    }
}

#[test]
fn ranking_inputs_keep_an_unavailable_evaluation_unavailable() {
    for (available, reasons, policy) in [
        (false, json!(["view_unavailable"]), false),
        (false, json!(["view_unavailable"]), true),
        (false, json!(["resource_unavailable"]), true),
        // The reason refuses the ranking by itself.
        (true, json!(["resource_unavailable"]), true),
    ] {
        let mut value = evaluation_json(EXACT[0]);
        value["available"] = json!(available);
        value["reasons"] = reasons;
        if !policy {
            value["policy"] = Value::Null;
        }
        let full = evaluation(value);
        for (_, overlay) in overlays() {
            let result = both(&full, &overlay, &scoped_word()).unwrap();
            assert_eq!(result["scores"], json!([]));
            assert_eq!(result["unavailable_scores"].as_array().unwrap().len(), 5);
        }
    }
}

#[test]
fn ranking_inputs_give_the_same_error() {
    let full = evaluation(evaluation_json("simple-routes-shun-f64-v1"));
    let error = both(&full, &None, &scoped_word()).unwrap_err();
    assert_eq!(error.code, "unsupported_calculation");
}

#[test]
fn a_private_clear_exposes_the_broader_public_rule() {
    let judged_by_ann = id("jve1:", 1);
    let judged_by_ally = id("jve1:", 2);
    let reviewer = |result: &Value, target: &str, person: u8| {
        result["scores"]
            .as_array()
            .unwrap()
            .iter()
            .find(|score| score["target"] == target)
            .unwrap()["reviewers"]
            .as_array()
            .unwrap()
            .iter()
            .find(|entry| entry["identity"] == key(person))
            .unwrap()
            .clone()
    };
    let mut cleared_ally_weights = Vec::new();
    for calculation in EXACT {
        let full = evaluation(evaluation_json(calculation));
        let rank_scoped = |overlay| both(&full, &Some(overlay), &scoped_word()).unwrap();
        let score = |overlay, target: &str| net(&rank_scoped(overlay), target);
        // Form 1: narrow trust under a broad ignore rule. The Clear ends the
        // reader's trust in Ally without creating a public-shun block.
        let before = rank_scoped(reader());
        let after = rank_scoped(reader_clearing_narrow_trust());
        assert_ne!(net(&before, &judged_by_ally), net(&after, &judged_by_ally));
        let ally_before = reviewer(&before, &judged_by_ally, ALLY);
        let ally_after = reviewer(&after, &judged_by_ally, ALLY);
        assert_eq!(ally_before["blocked"], false);
        assert_eq!(ally_after["blocked"], false);
        assert_ne!(ally_before["weight"], ally_after["weight"]);
        cleared_ally_weights.push(ally_after["weight"].clone());
        // Form 2: narrow ignore rule under a broad trust. The public shun still
        // blocks the subject, while the broader heed takes a share of the row.
        let after_shun_clear = rank_scoped(reader_with_clear());
        assert_ne!(
            net(&before, &judged_by_ann),
            net(&after_shun_clear, &judged_by_ann)
        );
        assert_eq!(
            reviewer(&after_shun_clear, &judged_by_ann, SUBJECT)["public_shun_block"],
            true
        );
        // Without that block, the subject's own judgment counts.
        let without_issuer = |mut overlay: Value| {
            overlay["public_shun_issuer"] = Value::Null;
            overlay
        };
        assert_ne!(
            score(without_issuer(reader()), &judged_by_ann),
            score(without_issuer(reader_with_clear()), &judged_by_ann)
        );
    }
    // Under simple-routes-shun-v1 the exposed broad shun also refuses routes
    // through the reader, while independent trust from Root Two still counts.
    assert_ne!(cleared_ally_weights[0], cleared_ally_weights[1]);
}

#[test]
fn a_private_root_outside_the_public_graph_gives_scores() {
    for calculation in EXACT {
        let mut value = evaluation_json(calculation);
        value["policy"]["roots"] = json!([]);
        let full = evaluation(value);
        let target = id("jve1:", 1);
        let score = |overlay| net(&both(&full, &overlay, &scoped_word()).unwrap(), &target);
        let zero = json!([
            {"numerator": "0", "denominator": "1"},
            {"numerator": "0", "denominator": "1"}
        ]);
        assert_eq!(score(None), zero);
        assert_ne!(score(Some(outside_root())), zero);
    }
}

#[test]
fn ranking_inputs_have_the_documented_wire_form() {
    let mut value = evaluation_json(EXACT[0]);
    value["policy"]["roots"] = json!([{"identity": key(OLD_ROOT), "q": q(3, 2)}]);
    // The input order of the rules does not show in the wire form.
    let rule = |subject: u8, scope: Value| json!({"actor": key(READER), "subject": key(subject), "scope": scope, "values": ["heed"]});
    value["trust"] = json!([
        rule(BOB, everything()),
        rule(BOB, scope("*", &quiet_word(), "*")),
        rule(ANN, scope("definition", "*", "en")),
        rule(ANN, everything()),
        rule(ANN, narrow()),
    ]);
    let full = evaluation(value);
    let base = full.ranking_base();
    assert_eq!(over_the_wire(&base), base);
    assert_eq!(
        serde_json::to_value(&base).unwrap(),
        json!({
            "version": 2, "view": view(), "available": true, "reasons": [],
            "policy": {
                "calculation": EXACT[0], "H": q(3, 1), "alpha": q(1, 2), "work": 1_000_000,
                "roots": [{"identity": key(OLD_ROOT), "q": q(3, 2)}],
                "excluded": [key(EXCLUDED), key(OLD_EXCLUDED)],
            },
            "key_actor": {
                key(OLD_READER): key(READER), key(OLD_ROOT): key(ROOT_MOVED),
                key(OLD_EXCLUDED): key(EXCLUDED_MOVED), key(OLD_SUSPENDED): key(SUSPENDED),
                key(OLD_ANN): key(ANN),
            },
            "suspended": {key(SUSPENDED): [id("jve1:", 0xe1), id("jve1:", 0xe2)]},
            "trust": [
                rule(ANN, everything()),
                rule(ANN, scope("definition", "*", "en")),
                rule(BOB, everything()),
            ],
        })
    );
    let inputs = full.word_inputs(&quiet_word());
    assert_eq!(over_the_wire(&inputs), inputs);
    let quiet = id("jve1:", 46);
    assert_eq!(
        serde_json::to_value(&inputs).unwrap(),
        json!({
            "version": 2,
            "publications": [{
                "id": quiet, "kind": "definition.publish", "language": "en", "assignment": null,
                "eligible": "eligible", "content_available": true, "status": "active",
                "effective": true,
            }],
            "judgments": {quiet: {key(ROOT_TWO): "bless"}},
            "trust": [rule(BOB, scope("*", &quiet_word(), "*"))],
        })
    );
    let inputs = full.word_inputs(&scoped_word());
    assert_eq!(over_the_wire(&inputs), inputs);
    assert_eq!(json!(inputs.trust), json!([rule(ANN, narrow())]));
    for claim in &inputs.publications[3..6] {
        assert_eq!(json!(claim.assignment), id("jvr1:", 1));
    }
    assert_eq!(inputs.judgments[&id("jvr1:", 1)].len(), 4);
}

#[test]
fn i2_version_one_and_unknown_ranking_input_versions_are_refused() {
    let full = evaluation(evaluation_json(EXACT[0]));
    let (base, inputs) = (full.ranking_base(), full.word_inputs(&quiet_word()));
    let refused = |base: &RankingBase, inputs: &WordInputs| {
        Evaluation::from_ranking_inputs(base, &quiet_word(), inputs)
            .unwrap_err()
            .code
            == "ranking_inputs"
    };
    for bad_version in [0, 1, 3] {
        let (mut bad_base, mut bad_inputs) = (base.clone(), inputs.clone());
        bad_base.version = bad_version;
        bad_inputs.version = bad_version;
        assert!(refused(&bad_base, &inputs), "base version {bad_version}");
        assert!(refused(&base, &bad_inputs), "inputs version {bad_version}");
        assert!(
            refused(&bad_base, &bad_inputs),
            "both version {bad_version}"
        );
    }
}

fn extended_virtual_evaluation_json(
    calculation: &str,
) -> (
    Value,
    ConversionGroup,
    ConversionGroup,
    (String, String, String, String),
) {
    let mut value = evaluation_json(calculation);
    let mut all = Publications {
        publications: serde_json::from_value(value["publications"].take()).unwrap(),
        receipts: serde_json::from_value(value["receipts"].take()).unwrap(),
        judgments: serde_json::from_value(value["judgments"].take()).unwrap(),
    };
    let base_w = base_word();
    let missing_base_w = missing_base_word();
    let canon_w = canonical_converted_word();
    let alias_w = alias_converted_word();

    // Give the native definition the earlier ID so the import must move ahead of it.
    // If the ranking inputs lose the import flag, the order is wrong.
    let d_canon_native_unjudged = all.add(
        &canon_w,
        Some("en"),
        None,
        json!({"imported": false, "frame_reviewed": true, "judgments": []}),
    );
    let d_canon_import_unjudged = all.add(
        &canon_w,
        Some("en"),
        None,
        json!({"imported": true, "judgments": []}),
    );
    assert!(d_canon_native_unjudged < d_canon_import_unjudged);

    // Stored judged definition on canonical_word so its judge CANON_JUDGE enters the
    // `(definition, canonical_word, "en")` context even when ranking `alias_word`!
    all.add(
        &canon_w,
        Some("en"),
        None,
        json!({"judgments": [[CANON_JUDGE, "bless"]]}),
    );

    // Stored unjudged imported and native definitions on alias_word too, plus a judged one.
    let d_alias_native_unjudged = all.add(
        &alias_w,
        Some("en"),
        None,
        json!({"imported": false, "frame_reviewed": true, "judgments": []}),
    );
    let d_alias_import_unjudged = all.add(
        &alias_w,
        Some("en"),
        None,
        json!({"imported": true, "judgments": []}),
    );
    assert!(d_alias_native_unjudged < d_alias_import_unjudged);
    all.add(
        &alias_w,
        Some("en"),
        None,
        json!({"judgments": [[ANN, "bless"], [BOB, "curse"]]}),
    );

    // Base publications on base_word (conversions bitmask 3 = se | te):
    // 1. Unreviewed imported active base (unjudged virtual -> category 3).
    let b_unrev = all.add(
        &base_w,
        Some("en"),
        None,
        json!({"imported": true, "conversions": 3, "frame_reviewed": false, "judgments": []}),
    );
    // 2. Reviewed imported active base (judged virtual).
    let b_rev_judged = all.add(
        &base_w,
        Some("en"),
        None,
        json!({"imported": true, "conversions": 3, "frame_reviewed": true}),
    );
    all.judge_virtual(
        &b_rev_judged,
        "te",
        &[(VIRTUAL_JUDGE, "bless"), (CID, "curse"), (READER, "bless")],
    );
    // 3. Native active base (unjudged virtual -> category 2).
    all.add(
        &base_w,
        Some("en"),
        None,
        json!({"imported": false, "conversions": 3, "frame_reviewed": true, "judgments": []}),
    );
    // 4. Deprecated base with three judgments on its virtual.
    let b_dep = all.add(
        &base_w,
        Some("en"),
        None,
        json!({"conversions": 3, "frame_reviewed": true, "status": "deprecated"}),
    );
    all.judge_virtual(
        &b_dep,
        "te",
        &[(ROOT_TWO, "bless"), (ANN, "bless"), (BOB, "curse")],
    );
    // 5. Valid body lacking "te" (conversions = 1 = se only).
    let b_no_te = all.add(&base_w, Some("en"), None, json!({"conversions": 1}));
    let _ = (b_unrev, b_no_te);
    // 6. Unselected import with "te".
    all.add(
        &base_w,
        Some("en"),
        None,
        json!({"imported": true, "conversions": 3, "eligible": "not_selected"}),
    );

    // Second base word holding a retained base WITHOUT a body (real missing-body receipt state)
    // plus an invalid-body base (must produce none, not unavailable).
    let b_missing = all.add(
        &missing_base_w,
        Some("en"),
        None,
        json!({
            "content_available": false,
            "eligible": "unknown",
            "interpretation": "unavailable",
            "receipt_body": "missing",
            "receipt_reasons": ["body_unavailable"],
            "judgments": []
        }),
    );
    all.judge_virtual(&b_missing, "te", &[(ROOT_TWO, "bless")]);
    all.add(
        &missing_base_w,
        Some("en"),
        None,
        json!({
            "content_available": false,
            "eligible": "unknown",
            "interpretation": "unavailable",
            "receipt_body": "invalid:schema",
            "receipt_reasons": ["body_unavailable"],
            "judgments": []
        }),
    );

    value["publications"] = Value::Object(all.publications);
    value["receipts"] = Value::Object(all.receipts);
    value["judgments"] = Value::Object(all.judgments);

    // Trust rules scoped to `context_word` (`canon_w`) AND to `alias_w`, including an edge
    // through CANON_JUDGE so losing `context_publications` on `alias_w` would alter scores!
    let rule = |actor: u8, subject: u8, scope: Value, values: &[&str]| json!({"actor": key(actor), "subject": key(subject), "scope": scope, "values": values});
    let rules = value["trust"].as_array_mut().unwrap();
    rules.push(rule(
        ROOT_TWO,
        VIRTUAL_JUDGE,
        scope("definition", &canon_w, "en"),
        &["heed"],
    ));
    rules.push(rule(
        ROOT_TWO,
        CANON_JUDGE,
        scope("definition", &canon_w, "en"),
        &["heed"],
    ));
    rules.push(rule(
        CANON_JUDGE,
        VIRTUAL_JUDGE,
        scope("definition", &canon_w, "en"),
        &["heed"],
    ));
    rules.push(rule(
        READER,
        VIRTUAL_JUDGE,
        scope("definition", &canon_w, "en"),
        &["shun"],
    ));
    rules.push(rule(
        ROOT_HALF,
        ANN,
        scope("definition", &alias_w, "en"),
        &["heed"],
    ));

    let clean_group = ConversionGroup {
        base_word: base_w,
        conversion: "te".into(),
        context_word: canon_w.clone(),
    };
    let missing_group = ConversionGroup {
        base_word: missing_base_w,
        conversion: "se".into(),
        context_word: id("jvw1:", 11),
    };
    (
        value,
        clean_group,
        missing_group,
        (
            d_canon_import_unjudged,
            d_canon_native_unjudged,
            d_alias_import_unjudged,
            d_alias_native_unjudged,
        ),
    )
}

#[test]
fn i1_virtual_groups_context_rules_missing_body_and_imported_zero_order_match_full_evaluation() {
    for calculation in EXACT {
        let (
            value,
            clean_group,
            mut missing_group,
            (canon_imp_id, canon_nat_id, alias_imp_id, alias_nat_id),
        ) = extended_virtual_evaluation_json(calculation);
        // Set missing_group conversion to "te" so it matches the blessed virtual on b_missing.
        missing_group.conversion = "te".into();
        let full = evaluation(value);
        let canon_w = canonical_converted_word();
        let alias_w = alias_converted_word();
        let ranker = jvc_runtime::PersonalRanker::new(
            &serde_json::to_vec(&full.ranking_base()).unwrap(),
        )
        .unwrap();

        for (label, overlay) in overlays() {
            let refused = [
                "suspended issuer",
                "suspended issuer by an old key",
                "another base view",
            ]
            .contains(&label);

            for word in [&canon_w, &alias_w] {
                for groups in [
                    vec![clean_group.clone()],
                    vec![clean_group.clone(), missing_group.clone()],
                ] {
                    let base: RankingBase = over_the_wire(&full.ranking_base());
                    let inputs: WordInputs =
                        over_the_wire(&full.word_inputs_with_groups(word, &groups).unwrap());
                    assert_eq!(inputs.conversion_groups(), groups);
                    let small = Evaluation::from_ranking_inputs(&base, word, &inputs).unwrap();

                    let rank_with = |ev: &Evaluation, gs: &[ConversionGroup]| {
                        let scoped = ev.with_overlay(overlay.clone().map(Rc::new), |issuer| {
                            ev.lifecycle.is_suspended(issuer)
                        });
                        serde_json::to_vec(
                            &rank_word_state_with_groups(&scoped, word, Some(64), gs).unwrap(),
                        )
                        .unwrap()
                    };
                    let expected_bytes = rank_with(&full, &groups);
                    let bytes = ranker
                        .rank(
                            word,
                            &serde_json::to_vec(&inputs).unwrap(),
                            overlay.as_ref().map(|v| serde_json::to_vec(v).unwrap()),
                            Some(64),
                        )
                        .unwrap();
                    assert_eq!(bytes.as_bytes(), expected_bytes);
                    let actual_bytes = rank_with(&small, &inputs.conversion_groups());
                    assert_eq!(
                        actual_bytes,
                        expected_bytes,
                        "{calculation}, {label}, {word}, groups={}",
                        groups.len()
                    );

                    if !refused && groups.len() == 1 {
                        let parsed: Value = serde_json::from_slice(&actual_bytes).unwrap();
                        assert!(parsed["unavailable_scores"].as_array().unwrap().is_empty());
                        let flat_layers: Vec<&str> = parsed["layers"]
                            .as_array()
                            .unwrap()
                            .iter()
                            .flat_map(|layer| layer.as_array().unwrap())
                            .map(|v| v.as_str().unwrap())
                            .collect();
                        // The import comes first despite its later ID.
                        let (imp_id, nat_id) = if word == &canon_w {
                            (&canon_imp_id, &canon_nat_id)
                        } else {
                            (&alias_imp_id, &alias_nat_id)
                        };
                        let pos_nat = flat_layers.iter().position(|id| id == nat_id).unwrap();
                        let pos_imp = flat_layers.iter().position(|id| id == imp_id).unwrap();
                        assert!(
                            pos_imp < pos_nat,
                            "{calculation}, {label}: imported {imp_id} must precede native {nat_id}"
                        );
                    }
                    if !refused && groups.len() == 2 {
                        let parsed: Value = serde_json::from_slice(&actual_bytes).unwrap();
                        assert_eq!(
                            parsed["unavailable_scores"].as_array().unwrap().len(),
                            1,
                            "missing-body base produces one unavailable virtual; invalid-body produces none"
                        );
                    }
                }
            }
        }
    }
}

#[test]
fn a_ranking_walks_all_publications_once_and_resolves_each_context_once() {
    // The walks over all publications and the context resolutions of one call.
    fn passes<T>(call: impl FnOnce() -> T) -> ((usize, usize), T) {
        RANKING_PASSES.set((0, 0));
        let result = call();
        (RANKING_PASSES.get(), result)
    }
    for calculation in EXACT {
        let (value, group, mut missing_group, _) = extended_virtual_evaluation_json(calculation);
        missing_group.conversion = "te".into();
        let full = evaluation(value);
        let mut cases: Vec<(String, Vec<ConversionGroup>, usize)> = words()
            .into_iter()
            // One context for each language, and one for all rafsi.
            .zip([2, 5, 2, 1, 0, 1])
            .map(|(word, contexts)| (word, Vec::new(), contexts))
            .collect();
        let groups = vec![group.clone(), missing_group];
        let mut se_group = group.clone();
        se_group.conversion = "se".into();
        cases.extend([
            // Two groups give their virtual definitions to one context.
            (canonical_converted_word(), vec![group.clone(), se_group], 1),
            (canonical_converted_word(), groups.clone(), 1),
            (alias_converted_word(), groups, 2),
        ]);
        for (word, groups, contexts) in cases {
            let (projection, inputs) = passes(|| full.word_inputs_with_groups(&word, &groups));
            assert_eq!(projection, (1, 0), "{word}");
            let small =
                Evaluation::from_ranking_inputs(&full.ranking_base(), &word, &inputs.unwrap())
                    .unwrap();
            for evaluation in [&full, &small] {
                let (count, result) =
                    passes(|| rank_word_state_with_groups(evaluation, &word, Some(64), &groups));
                result.unwrap();
                assert_eq!(count, (1, contexts), "{calculation}, {word}");
            }
        }
    }
}
