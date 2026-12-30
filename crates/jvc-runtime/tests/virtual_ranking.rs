//! Virtual candidate ranking tests (R1 to R6 and E7) across both exact and float paths.
use jvc_core::{
    Header, PLACE_CONVERSION_RULE, body_descriptor, canonical_value, hash_id, identity_from_seed,
    sign_header, verify_envelope, virtual_definition_id, virtual_definition_id_parts, word_id,
};
use jvc_runtime::{
    EvaluationSession, RankingPreparationLimits, RankingPreparationPolicy,
    RankingPreparationRequest, WordResultPolicy, WordResultRequest, rank_word_state_with_groups,
};
use jvc_state::{ConversionGroup, EvaluationInput, Limits, evaluate};
use serde_json::{Value, json};
use std::collections::BTreeMap;

const EXACT_PROFILE: &str = "simple-routes-shun-v1";
const FLOAT_PROFILE: &str = "simple-routes-shun-f64-v1";
const PROFILES: [&str; 2] = [EXACT_PROFILE, FLOAT_PROFILE];

fn key(seed: u8) -> String {
    identity_from_seed(&[seed; 32])
}

fn jbo_word(spelling: &str) -> String {
    word_id(&json!({"language": "jbo", "spelling": spelling})).unwrap()
}

fn descriptor(base: &str, conversion: &str) -> Value {
    json!({
        "base": base,
        "conversion": conversion,
        "rule": PLACE_CONVERSION_RULE,
    })
}

fn vid(base: &str, conversion: &str) -> String {
    virtual_definition_id_parts(base, conversion).unwrap()
}

fn native_body(spelling: &str, count: u64) -> Value {
    let mut body: Value = serde_json::from_str(include_str!(
        "../../jvc-core/tests/fixtures/definition.json"
    ))
    .unwrap();
    body["word"] = json!({"language": "jbo", "spelling": spelling});
    body["text"] = json!([[1, " relates to ", 2]]);
    let places: Vec<Value> = (1..=count)
        .map(|index| {
            json!({
                "index": index,
                "description": [[format!("place {index}")]],
                "glosses": [],
                "type_hints": [],
                "defaults": [],
                "constraints": [],
                "derivation": []
            })
        })
        .collect();
    body["frame"] = json!({
        "role": "predicate",
        "arity": {"mode": "fixed", "count": count},
        "places": places,
        "constraints": [],
        "tail": null
    });
    body
}

fn imported_body(spelling: &str, count: u64, review: &str, record_id: u64) -> Value {
    let mut body = native_body(spelling, count);
    body["legacy"] = json!({
        "source": "fixture",
        "snapshot": format!("sha256:{}", "f".repeat(64)),
        "extraction": "fixture-v1",
        "record": {"kind": "definition", "id": record_id},
        "locator": "fixture",
        "original": {},
        "attribution": {
            "author": "importer",
            "editor": null,
            "author_account": null,
            "dates": {}
        },
        "conversion": {
            "method": "literal",
            "tool": "fixture",
            "version": "1",
            "model": null,
            "review": review,
            "mappings": [],
            "warnings": []
        },
        "limitations": []
    });
    body
}

struct Fixture {
    nonce: usize,
    events: Vec<String>,
    bodies: BTreeMap<String, Vec<u8>>,
    import_selections: BTreeMap<String, Vec<String>>,
    selected_view: String,
    overlay: Option<Value>,
}

impl Fixture {
    fn new() -> Self {
        Self {
            nonce: 0,
            events: Vec::new(),
            bodies: BTreeMap::new(),
            import_selections: BTreeMap::new(),
            selected_view: String::new(),
            overlay: None,
        }
    }

    fn add_with_nonce(
        &mut self,
        seed: u8,
        nonce: &str,
        mut previous: Vec<String>,
        action: Value,
        body: Option<Value>,
        retain_body: bool,
    ) -> String {
        previous.sort();
        previous.dedup();
        let bytes = body.map(|b| canonical_value(&b).unwrap());
        let header = Header {
            version: 1,
            issuer: key(seed),
            previous,
            nonce: nonce.to_owned(),
            action,
            content: bytes.as_ref().map(|b| body_descriptor(b).unwrap()),
        };
        let raw = sign_header(&[seed; 32], header)
            .unwrap()
            .canonical_envelope()
            .unwrap();
        let verified = verify_envelope(&raw).unwrap();
        let id = verified.id().to_owned();
        self.events.push(String::from_utf8(raw).unwrap());
        if retain_body && let Some(b) = bytes {
            assert!(
                matches!(
                    jvc_core::inspect_body(&verified, Some(&b)),
                    jvc_core::BodyAvailability::Valid { .. }
                ),
                "retained fixture body must be schema-valid: {:?}",
                jvc_core::inspect_body(&verified, Some(&b))
            );
            self.bodies.insert(id.clone(), b);
        }
        id
    }

    fn add(
        &mut self,
        seed: u8,
        previous: Vec<String>,
        action: Value,
        body: Option<Value>,
    ) -> String {
        self.nonce += 1;
        let nonce = format!("{:032x}", self.nonce);
        self.add_with_nonce(seed, &nonce, previous, action, body, true)
    }

    fn add_missing_body(
        &mut self,
        seed: u8,
        previous: Vec<String>,
        action: Value,
        body_for_hash: Value,
    ) -> String {
        self.nonce += 1;
        let nonce = format!("{:032x}", self.nonce);
        self.add_with_nonce(seed, &nonce, previous, action, Some(body_for_hash), false)
    }

    fn add_invalid_body(
        &mut self,
        seed: u8,
        previous: Vec<String>,
        action: Value,
        invalid_body: Value,
    ) -> String {
        self.nonce += 1;
        let nonce = format!("{:032x}", self.nonce);
        let bytes = canonical_value(&invalid_body).unwrap();
        let id = self.add_with_nonce(seed, &nonce, previous, action, Some(invalid_body), false);
        self.bodies.insert(id.clone(), bytes);
        id
    }

    fn selection(&mut self, mut ids: Vec<String>) -> String {
        ids.sort();
        ids.dedup();
        let hash = hash_id("sha256:", b"", &canonical_value(&json!(ids)).unwrap());
        self.import_selections.insert(hash.clone(), ids);
        hash
    }

    fn set_view(&mut self, calculation: &str, roots: &[(u8, i64, i64)], import_sets: Value) {
        self.set_view_with_work(calculation, roots, import_sets, 10_000, (1, 2));
    }

    fn set_view_with_work(
        &mut self,
        calculation: &str,
        roots: &[(u8, i64, i64)],
        mut import_sets: Value,
        work: u64,
        alpha: (i64, i64),
    ) {
        let mut roots_json: Vec<Value> = roots
            .iter()
            .map(|(seed, n, d)| {
                json!({
                    "identity": key(*seed),
                    "q": {"numerator": n, "denominator": d}
                })
            })
            .collect();
        roots_json.sort_by(|a, b| a["identity"].as_str().cmp(&b["identity"].as_str()));
        if let Some(items) = import_sets.as_array_mut() {
            items.sort_by(|a, b| {
                (
                    a["source"].as_str(),
                    a["importer"].as_str(),
                    a["selection"].as_str(),
                )
                    .cmp(&(
                        b["source"].as_str(),
                        b["importer"].as_str(),
                        b["selection"].as_str(),
                    ))
            });
        }
        let body = json!({
            "name": "virtual-ranking",
            "description": [],
            "roots": roots_json,
            "rafsi_threshold": {"numerator": 1, "denominator": 1},
            "H": {"numerator": 3, "denominator": 1},
            "alpha": {"numerator": alpha.0, "denominator": alpha.1},
            "excluded": [],
            "calculation": calculation,
            "work": work,
            "import_sets": import_sets,
            "account_witnesses": [],
            "account_authority": false,
            "notes": []
        });
        self.selected_view = self.add(
            90,
            vec![],
            json!({"kind": "view.publish", "parents": []}),
            Some(body),
        );
    }

    fn judge_virtual(
        &mut self,
        seed: u8,
        previous: Vec<String>,
        base: &str,
        conv: &str,
        value: &str,
    ) -> String {
        let d = descriptor(base, conv);
        let target = virtual_definition_id(&d).unwrap();
        self.add(
            seed,
            previous,
            json!({
                "kind": "judgment.set",
                "target": target,
                "value": value,
                "virtual": d
            }),
            None,
        )
    }

    fn judge_stored(
        &mut self,
        seed: u8,
        previous: Vec<String>,
        target: &str,
        value: &str,
    ) -> String {
        self.add(
            seed,
            previous,
            json!({
                "kind": "judgment.set",
                "target": target,
                "value": value
            }),
            None,
        )
    }

    fn trust(&mut self, actor: u8, subject: u8, scope: Value, value: &str) -> String {
        self.add(
            actor,
            vec![],
            json!({
                "kind": "trust.set",
                "subject": key(subject),
                "scope": scope,
                "value": value
            }),
            None,
        )
    }

    fn evaluation_input(&self) -> EvaluationInput {
        EvaluationInput {
            events: self
                .events
                .iter()
                .map(|e| verify_envelope(e.as_bytes()).unwrap())
                .collect(),
            bodies: self.bodies.clone(),
            selected_view: self.selected_view.clone(),
            overlay: self.overlay.clone(),
            import_selections: self.import_selections.clone(),
            limits: Limits::default(),
        }
    }

    fn wire_bytes(&self) -> Vec<u8> {
        let bodies: BTreeMap<String, String> = self
            .bodies
            .iter()
            .map(|(k, v)| (k.clone(), String::from_utf8(v.clone()).unwrap()))
            .collect();
        serde_json::to_vec(&json!({
            "events": self.events,
            "bodies": bodies,
            "selected_view": self.selected_view,
            "overlay": self.overlay,
            "import_selections": self.import_selections,
        }))
        .unwrap()
    }
}

#[derive(Debug)]
struct UnifiedRankResult {
    raw: Value,
    layers: Vec<Vec<String>>,
    unavailable_ids: Vec<String>,
}

impl UnifiedRankResult {
    fn score(&self, target: &str) -> Option<&Value> {
        self.raw["scores"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["target"] == target)
    }

    fn net_positive(&self, target: &str, profile: &str) -> bool {
        let s = self.score(target).expect("score must exist");
        if profile == FLOAT_PROFILE {
            s["net"][0].as_f64().unwrap() > 0.0
        } else {
            s["net"][0]["numerator"]
                .as_str()
                .unwrap()
                .parse::<i64>()
                .unwrap()
                > 0
        }
    }

    fn is_zero_score(&self, target: &str, profile: &str) -> bool {
        let s = self.score(target).expect("score must exist");
        for field in ["support", "opposition", "net"] {
            if profile == FLOAT_PROFILE {
                if s[field] != json!([0.0, 0.0]) {
                    return false;
                }
            } else if s[field]
                != json!([
                    {"numerator": "0", "denominator": "1"},
                    {"numerator": "0", "denominator": "1"}
                ])
            {
                return false;
            }
        }
        true
    }
}

fn rank_in_profile(
    fixture: &Fixture,
    profile: &str,
    word: &str,
    groups: &[ConversionGroup],
    reviewers: Option<usize>,
) -> jvc_core::Result<UnifiedRankResult> {
    if profile == FLOAT_PROFILE {
        let session = EvaluationSession::new(&fixture.wire_bytes()).unwrap();
        let descriptor = session.ranking_descriptor_native(&RankingPreparationPolicy {
            core_binding: format!("sha256:{}", "a".repeat(64)),
            limits: RankingPreparationLimits::default(),
        })?;
        let summary = session.prepare_ranking_native(&RankingPreparationRequest {
            owner_session: descriptor.owner_session.clone(),
            descriptor_binding: descriptor.binding.clone(),
            word: word.to_owned(),
            groups: groups.to_vec(),
        })?;
        let policy = WordResultPolicy {
            reviewers,
            ..WordResultPolicy::default()
        };
        let started = session.start_word_results_native(&WordResultRequest {
            owner_session: descriptor.owner_session,
            descriptor_binding: descriptor.binding,
            preparation_id: summary.preparation_id,
            policy,
        })?;
        let token = started["token"].as_str().unwrap().to_owned();
        loop {
            let snap = session.step_word_results_native(&token, 4096)?;
            if snap["phase"] != "running" {
                break;
            }
        }
        let bytes = session.take_word_result_native(&token)?;
        let raw: Value = serde_json::from_slice(&bytes).unwrap();
        let layers: Vec<Vec<String>> = serde_json::from_value(raw["layers"].clone()).unwrap();
        let unavailable_ids: Vec<String> = raw["unavailable_scores"]
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| entry["target"].as_str().unwrap().to_owned())
            .collect();
        Ok(UnifiedRankResult {
            raw,
            layers,
            unavailable_ids,
        })
    } else {
        let evaluation = evaluate(&fixture.evaluation_input());
        let raw = rank_word_state_with_groups(&evaluation, word, reviewers, groups)?;
        let layers: Vec<Vec<String>> = serde_json::from_value(raw["layers"].clone()).unwrap();
        let unavailable_ids: Vec<String> =
            serde_json::from_value(raw["unavailable_scores"].clone()).unwrap();
        Ok(UnifiedRankResult {
            raw,
            layers,
            unavailable_ids,
        })
    }
}

#[test]
fn r1_base_state_table_and_group_limit_in_both_paths() {
    for profile in PROFILES {
        let mut f = Fixture::new();
        let base_word = jbo_word("vecnu");
        let canonical_word = jbo_word("te vecnu");

        // Row 1a: unselected import -> none.
        let p_unselected = f.add(
            11,
            vec![],
            json!({"kind": "definition.publish", "word": base_word, "language": "en", "parents": [], "origin": "import"}),
            Some(imported_body("vecnu", 4, "reviewed", 1)),
        );
        // Row 1b: non-effective receipt (own_history_pending) -> none.
        let absent_prev = format!("jve1:{:064x}", 0xdead);
        let p_pending = f.add(
            12,
            vec![absent_prev],
            json!({"kind": "definition.publish", "word": base_word, "language": "en", "parents": [], "origin": "native"}),
            Some(native_body("vecnu", 4)),
        );
        // Row 1c: invalid body -> none.
        let p_invalid = f.add_invalid_body(
            13,
            vec![],
            json!({"kind": "definition.publish", "word": base_word, "language": "en", "parents": [], "origin": "native"}),
            json!({"word": {"language": "jbo", "spelling": "vecnu"}, "broken": true}),
        );
        // Row 2: valid body whose conversions lack "te" (2 places only) -> none.
        let p_no_te = f.add(
            14,
            vec![],
            json!({"kind": "definition.publish", "word": base_word, "language": "en", "parents": [], "origin": "native"}),
            Some(native_body("vecnu", 2)),
        );
        // Row 3: missing body -> unavailable.
        let p_missing = f.add_missing_body(
            15,
            vec![],
            json!({"kind": "definition.publish", "word": base_word, "language": "en", "parents": [], "origin": "native"}),
            native_body("vecnu", 4),
        );
        // Row 4: eligible, valid body with "te", active -> active.
        let p_active = f.add(
            16,
            vec![],
            json!({"kind": "definition.publish", "word": base_word, "language": "en", "parents": [], "origin": "native"}),
            Some(native_body("vecnu", 4)),
        );
        // Row 5: eligible, valid body with "te", deprecated -> deprecated.
        let p_deprecated = f.add(
            17,
            vec![],
            json!({"kind": "definition.publish", "word": base_word, "language": "en", "parents": [], "origin": "native"}),
            Some(native_body("vecnu", 4)),
        );
        f.add(
            17,
            vec![p_deprecated.clone()],
            json!({"kind": "status.set", "target": p_deprecated, "value": "deprecated"}),
            None,
        );
        // Row 6a: conflicted status -> unavailable.
        let p_conflicted = f.add(
            18,
            vec![],
            json!({"kind": "definition.publish", "word": base_word, "language": "en", "parents": [], "origin": "native"}),
            Some(native_body("vecnu", 4)),
        );
        f.add(
            18,
            vec![p_conflicted.clone()],
            json!({"kind": "status.set", "target": p_conflicted, "value": "deprecated"}),
            None,
        );
        f.add(
            18,
            vec![p_conflicted.clone()],
            json!({"kind": "status.set", "target": p_conflicted, "value": "active"}),
            None,
        );
        // Row 6b: unknown eligibility (importer selection missing from store) -> unavailable.
        let p_unknown_sel = f.add(
            19,
            vec![],
            json!({"kind": "definition.publish", "word": base_word, "language": "en", "parents": [], "origin": "import"}),
            Some(imported_body("vecnu", 4, "reviewed", 2)),
        );
        let missing_selection_hash = format!("sha256:{}", "9".repeat(64));

        f.judge_virtual(1, vec![], &p_active, "te", "bless");
        f.set_view(
            profile,
            &[(1, 1, 1)],
            json!([{"source": "fixture", "importer": key(19), "selection": missing_selection_hash}]),
        );

        let group = ConversionGroup {
            base_word: base_word.clone(),
            conversion: "te".into(),
            context_word: canonical_word.clone(),
        };
        let result = rank_in_profile(&f, profile, &canonical_word, &[group], None).unwrap();

        for absent_base in [&p_unselected, &p_pending, &p_invalid, &p_no_te] {
            let v = vid(absent_base, "te");
            assert!(
                result.score(&v).is_none(),
                "{profile}: {v} must have no score"
            );
            assert!(
                !result.unavailable_ids.contains(&v),
                "{profile}: {v} must not be in unavailable_scores"
            );
            assert!(
                !result.layers.iter().flatten().any(|id| id == &v),
                "{profile}: {v} must not be in layers"
            );
        }

        let v_active = vid(&p_active, "te");
        let v_deprecated = vid(&p_deprecated, "te");
        let mut expected_unavailable = vec![
            vid(&p_missing, "te"),
            vid(&p_conflicted, "te"),
            vid(&p_unknown_sel, "te"),
        ];
        expected_unavailable.sort();
        assert_eq!(result.unavailable_ids, expected_unavailable, "{profile}");
        assert_eq!(
            result.score(&v_active).unwrap()["status"],
            "active",
            "{profile}"
        );
        assert!(result.net_positive(&v_active, profile), "{profile}");
        assert_eq!(
            result.score(&v_deprecated).unwrap()["status"],
            "deprecated",
            "{profile}"
        );
        assert_eq!(
            result.layers,
            vec![vec![v_active], vec![v_deprecated]],
            "{profile}"
        );

        // Group limit: 16 groups accepted, 17 groups refused with resource_unavailable.
        let make_groups = |n: usize| -> Vec<ConversionGroup> {
            (0..n)
                .map(|i| ConversionGroup {
                    base_word: format!("jvw1:{:064x}", i + 1),
                    conversion: "se".into(),
                    context_word: format!("jvw1:{:064x}", i + 100),
                })
                .collect()
        };
        assert!(rank_in_profile(&f, profile, &canonical_word, &make_groups(16), None).is_ok());
        assert_eq!(
            rank_in_profile(&f, profile, &canonical_word, &make_groups(17), None)
                .unwrap_err()
                .code,
            "resource_unavailable",
            "{profile}"
        );
    }
}

#[test]
fn r2_page_independence_between_canonical_and_alias_word_in_both_paths() {
    for profile in PROFILES {
        let mut f = Fixture::new();
        let base_word = jbo_word("vecnu");
        let canonical_word = jbo_word("te vecnu");
        let alias_word = jbo_word("tervecnu");

        // Stored definition on the canonical word with its own judge (seed 2).
        // Seed 2 appears nowhere in roots, trust, base_word, or alias_word, so
        // seed 2 enters `(definition, canonical_word, "en")` ONLY via stored
        // publications of `context_word`.
        let d_canonical = f.add(
            20,
            vec![],
            json!({"kind": "definition.publish", "word": canonical_word, "language": "en", "parents": [], "origin": "native"}),
            Some(native_body("te vecnu", 3)),
        );
        f.judge_stored(2, vec![], &d_canonical, "bless");

        // Stored definition on the alias word with its own judge (seed 5).
        let d_alias = f.add(
            21,
            vec![],
            json!({"kind": "definition.publish", "word": alias_word, "language": "en", "parents": [], "origin": "native"}),
            Some(native_body("tervecnu", 3)),
        );
        f.judge_stored(5, vec![], &d_alias, "bless");

        // Two base definitions of vecnu, producing virtuals v1 and v2.
        let b1 = f.add(
            22,
            vec![],
            json!({"kind": "definition.publish", "word": base_word, "language": "en", "parents": [], "origin": "native"}),
            Some(native_body("vecnu", 4)),
        );
        let b2 = f.add(
            23,
            vec![],
            json!({"kind": "definition.publish", "word": base_word, "language": "en", "parents": [], "origin": "native"}),
            Some(native_body("vecnu", 4)),
        );
        f.judge_virtual(3, vec![], &b1, "te", "bless");
        f.judge_virtual(4, vec![], &b2, "te", "curse");

        // Root 1 heeds virtual judges 3 and 4.
        let all_scope = json!({"kind": "*", "word": "*", "language": "*"});
        f.trust(1, 3, all_scope.clone(), "heed");
        f.trust(1, 4, all_scope, "heed");
        f.set_view(profile, &[(1, 2, 1)], json!([]));

        let group = ConversionGroup {
            base_word,
            conversion: "te".into(),
            context_word: canonical_word.clone(),
        };
        let on_canonical = rank_in_profile(
            &f,
            profile,
            &canonical_word,
            std::slice::from_ref(&group),
            Some(16),
        )
        .unwrap();
        let on_alias = rank_in_profile(
            &f,
            profile,
            &alias_word,
            std::slice::from_ref(&group),
            Some(16),
        )
        .unwrap();

        if profile != FLOAT_PROFILE {
            let session = EvaluationSession::new(&f.wire_bytes()).unwrap();
            let groups = serde_json::to_vec(&[json!({
                "base_word": group.base_word, "conversion": group.conversion,
                "context_word": group.context_word,
            })])
            .unwrap();
            for (word, expected) in [(&canonical_word, &on_canonical), (&alias_word, &on_alias)] {
                let bytes = session.rank_groups(word, Some(16), &groups).unwrap();
                assert_eq!(bytes, expected.raw.to_string());
            }
        }

        let v1 = vid(&b1, "te");
        let v2 = vid(&b2, "te");
        assert!(
            on_canonical.net_positive(&v1, profile),
            "{profile}: v1 must be positive"
        );
        assert!(
            !on_canonical.is_zero_score(&v2, profile),
            "{profile}: v2 must be negative"
        );
        assert_eq!(
            on_canonical.score(&v1).unwrap()["direct_reviewers"],
            1,
            "{profile}"
        );
        assert_eq!(
            on_canonical.score(&v2).unwrap()["direct_reviewers"],
            1,
            "{profile}"
        );

        for v in [&v1, &v2] {
            let s_canon = serde_json::to_vec(on_canonical.score(v).unwrap()).unwrap();
            let s_alias = serde_json::to_vec(on_alias.score(v).unwrap()).unwrap();
            assert_eq!(
                s_canon, s_alias,
                "{profile}: virtual score bytes must match across canonical and alias pages"
            );
        }

        if profile == FLOAT_PROFILE {
            let session = EvaluationSession::new(&f.wire_bytes()).unwrap();
            let descriptor = session
                .ranking_descriptor_native(&RankingPreparationPolicy {
                    core_binding: format!("sha256:{}", "a".repeat(64)),
                    limits: RankingPreparationLimits::default(),
                })
                .unwrap();
            let summary = session
                .prepare_ranking_native(&RankingPreparationRequest {
                    owner_session: descriptor.owner_session,
                    descriptor_binding: descriptor.binding,
                    word: alias_word.clone(),
                    groups: vec![group],
                })
                .unwrap();
            let canon_ctx = summary
                .contexts
                .iter()
                .find(|c| c.context.word == canonical_word)
                .unwrap();
            // Root 1 + canonical stored judge 2 + virtual judges 3 and 4 = 4 actors,
            // proving stored definitions of `context_word` enter the context on the alias page!
            assert_eq!(canon_ctx.actors, 4, "{profile}");
        } else {
            let ev = evaluate(&f.evaluation_input());
            let extra = std::collections::BTreeSet::from([v1, v2]);
            let ctx = jvc_state::evaluate_context_with_all_word_publications(
                &ev,
                &jvc_state::Context {
                    kind: "definition".into(),
                    word: canonical_word.clone(),
                    language: Some("en".into()),
                },
                ev.publications.values(),
                &extra,
            );
            assert!(ctx.actors.contains(&key(2)), "{profile}");
            assert_eq!(ctx.actors.len(), 4, "{profile}");
        }
    }
}

#[test]
fn r3_two_contexts_isolate_alias_and_context_word_rules_in_both_paths() {
    for profile in PROFILES {
        let base_word = jbo_word("vecnu");
        let canonical_word = jbo_word("te vecnu");
        let alias_word = jbo_word("tervecnu");
        let group = ConversionGroup {
            base_word: base_word.clone(),
            conversion: "te".into(),
            context_word: canonical_word.clone(),
        };

        let build = |rule_word: Option<&str>| {
            let mut f = Fixture::new();
            let d_alias = f.add(
                10,
                vec![],
                json!({"kind": "definition.publish", "word": alias_word, "language": "en", "parents": [], "origin": "native"}),
                Some(native_body("tervecnu", 3)),
            );
            let b_base = f.add(
                11,
                vec![],
                json!({"kind": "definition.publish", "word": base_word, "language": "en", "parents": [], "origin": "native"}),
                Some(native_body("vecnu", 4)),
            );
            f.judge_stored(2, vec![], &d_alias, "bless");
            f.judge_virtual(3, vec![], &b_base, "te", "bless");
            if let Some(w) = rule_word {
                let scope = json!({"kind": "definition", "word": w, "language": "en"});
                f.trust(1, 2, scope.clone(), "heed");
                f.trust(1, 3, scope, "heed");
            }
            f.set_view(profile, &[(1, 1, 1)], json!([]));
            let res = rank_in_profile(&f, profile, &alias_word, std::slice::from_ref(&group), None)
                .unwrap();
            (res, d_alias, vid(&b_base, "te"))
        };

        let (baseline, d_alias, v_te) = build(None);
        assert!(baseline.is_zero_score(&d_alias, profile), "{profile}");
        assert!(baseline.is_zero_score(&v_te, profile), "{profile}");

        // Rule scoped to alias word changes stored score and NOT virtual score.
        let (alias_scoped, _, _) = build(Some(&alias_word));
        assert!(alias_scoped.net_positive(&d_alias, profile), "{profile}");
        assert_eq!(
            alias_scoped.score(&v_te).unwrap(),
            baseline.score(&v_te).unwrap(),
            "{profile}"
        );
        assert_eq!(
            alias_scoped.layers,
            vec![vec![d_alias.clone()], vec![v_te.clone()]]
        );

        // Rule scoped to context_word changes virtual score and NOT stored score.
        let (context_scoped, _, _) = build(Some(&canonical_word));
        assert!(context_scoped.net_positive(&v_te, profile), "{profile}");
        assert_eq!(
            context_scoped.score(&d_alias).unwrap(),
            baseline.score(&d_alias).unwrap(),
            "{profile}"
        );
        assert_eq!(context_scoped.layers, vec![vec![v_te], vec![d_alias]]);
    }
}

#[test]
fn r4_deprecated_base_zeros_virtual_and_restores_three_judgments_in_both_paths() {
    for profile in PROFILES {
        let mut f = Fixture::new();
        let base_word = jbo_word("vecnu");
        let canonical_word = jbo_word("te vecnu");

        // Active unjudged competitor on canonical_word (score [0, 0]).
        let d_active = f.add(
            10,
            vec![],
            json!({"kind": "definition.publish", "word": canonical_word, "language": "en", "parents": [], "origin": "native"}),
            Some(native_body("te vecnu", 3)),
        );
        // Deprecated stored definition on canonical_word with 2 judgments (must keep direct_reviewers == 2).
        let d_stored_dep = f.add(
            11,
            vec![],
            json!({"kind": "definition.publish", "word": canonical_word, "language": "en", "parents": [], "origin": "native"}),
            Some(native_body("te vecnu", 3)),
        );
        f.add(
            11,
            vec![d_stored_dep.clone()],
            json!({"kind": "status.set", "target": d_stored_dep, "value": "deprecated"}),
            None,
        );
        f.judge_stored(1, vec![], &d_stored_dep, "bless");
        f.judge_stored(2, vec![], &d_stored_dep, "curse");

        // Base definition with 3 judgments on its virtual.
        let b_dep = f.add(
            12,
            vec![],
            json!({"kind": "definition.publish", "word": base_word, "language": "en", "parents": [], "origin": "native"}),
            Some(native_body("vecnu", 4)),
        );
        let v_te = vid(&b_dep, "te");
        f.judge_virtual(1, vec![], &b_dep, "te", "bless");
        f.judge_virtual(2, vec![], &b_dep, "te", "bless");
        f.judge_virtual(3, vec![], &b_dep, "te", "curse");

        let dep_ev = f.add(
            12,
            vec![b_dep.clone()],
            json!({"kind": "status.set", "target": b_dep, "value": "deprecated"}),
            None,
        );
        f.set_view(profile, &[(1, 2, 1), (2, 2, 1), (3, 1, 1)], json!([]));

        let group = ConversionGroup {
            base_word,
            conversion: "te".into(),
            context_word: canonical_word.clone(),
        };
        let while_dep = rank_in_profile(
            &f,
            profile,
            &canonical_word,
            std::slice::from_ref(&group),
            Some(16),
        )
        .unwrap();
        assert!(while_dep.is_zero_score(&v_te, profile), "{profile}");
        let v_score = while_dep.score(&v_te).unwrap();
        assert_eq!(v_score["direct_reviewers"], 0, "{profile}");
        assert_eq!(v_score["status"], "deprecated", "{profile}");
        assert_eq!(v_score["reviewers"], json!([]), "{profile}");
        assert_eq!(v_score["reviewers_complete"], true, "{profile}");
        assert_eq!(
            while_dep.score(&d_stored_dep).unwrap()["direct_reviewers"],
            2,
            "{profile}: deprecated stored definition keeps retained reviewer count"
        );
        assert_eq!(while_dep.layers[0], vec![d_active.clone()], "{profile}");
        let mut retired = vec![d_stored_dep.clone(), v_te.clone()];
        retired.sort();
        assert_eq!(while_dep.layers[1], retired, "{profile}");

        // Reactivate base with status.set active -> all 3 judgments count again!
        f.add(
            12,
            vec![dep_ev],
            json!({"kind": "status.set", "target": b_dep, "value": "active"}),
            None,
        );
        let reactivated = rank_in_profile(
            &f,
            profile,
            &canonical_word,
            std::slice::from_ref(&group),
            Some(16),
        )
        .unwrap();
        let v_after = reactivated.score(&v_te).unwrap();
        assert_eq!(v_after["direct_reviewers"], 3, "{profile}");
        assert_eq!(v_after["status"], "active", "{profile}");
        assert_eq!(
            v_after["reviewers"].as_array().unwrap().len(),
            3,
            "{profile}"
        );
        assert!(reactivated.net_positive(&v_te, profile), "{profile}");
        assert_eq!(
            reactivated.layers,
            vec![vec![v_te], vec![d_active], vec![d_stored_dep]],
            "{profile}"
        );
    }
}

fn export_starting_order(
    fixture: &Fixture,
    word: &str,
    group: &ConversionGroup,
    result: &UnifiedRankResult,
) {
    let Ok(directory) = std::env::var("JVC_WORD_RESULT_PARITY_DIR") else {
        return;
    };
    let view = if fixture.overlay.is_some() {
        "personal"
    } else {
        "site"
    };
    std::fs::create_dir_all(&directory).unwrap();
    let path = std::path::Path::new(&directory).join(format!("starting-order-{view}.json"));
    let row = json!({
        "input": String::from_utf8(fixture.wire_bytes()).unwrap(),
        "word": word,
        "groups": [group],
        "policy": WordResultPolicy::default(),
        "expected": result.raw,
    });
    std::fs::write(path, serde_json::to_vec(&row).unwrap()).unwrap();
}

#[test]
fn r5_zero_order_categories_and_zero_weight_judge_in_both_paths() {
    let base_word = jbo_word("vecnu");
    let canonical_word = jbo_word("te vecnu");

    // Choose IDs that put the native definition before the import and the
    // unreviewed virtual before the reviewed virtuals.
    let find_target_with_prefix =
        |seed: u8, action_fn: &dyn Fn() -> (Value, Value), is_virtual: bool, prefix: &str| {
            for n in 1..10_000usize {
                let mut probe = Fixture::new();
                let nonce = format!("{n:032x}");
                let (action, body) = action_fn();
                let ev_id = probe.add_with_nonce(seed, &nonce, vec![], action, Some(body), true);
                let target_id = if is_virtual { vid(&ev_id, "te") } else { ev_id };
                if target_id.starts_with(prefix) {
                    return nonce;
                }
            }
            panic!("could not find nonce for prefix {prefix}");
        };

    let nonce_v_unrev = find_target_with_prefix(
        31,
        &|| {
            (
                json!({"kind": "definition.publish", "word": base_word, "language": "en", "parents": [], "origin": "import"}),
                imported_body("vecnu", 4, "unreviewed", 10),
            )
        },
        true,
        "jvv1:1",
    );
    let nonce_d_imp = find_target_with_prefix(
        32,
        &|| {
            (
                json!({"kind": "definition.publish", "word": canonical_word, "language": "en", "parents": [], "origin": "import"}),
                imported_body("te vecnu", 3, "unreviewed", 11),
            )
        },
        false,
        "jve1:9",
    );
    let nonce_v_rev = find_target_with_prefix(
        33,
        &|| {
            (
                json!({"kind": "definition.publish", "word": base_word, "language": "en", "parents": [], "origin": "import"}),
                imported_body("vecnu", 4, "reviewed", 12),
            )
        },
        true,
        "jvv1:5",
    );
    let nonce_d_nat = find_target_with_prefix(
        34,
        &|| {
            (
                json!({"kind": "definition.publish", "word": canonical_word, "language": "en", "parents": [], "origin": "native"}),
                native_body("te vecnu", 3),
            )
        },
        false,
        "jve1:2",
    );
    let nonce_v_nat = find_target_with_prefix(
        35,
        &|| {
            (
                json!({"kind": "definition.publish", "word": base_word, "language": "en", "parents": [], "origin": "native"}),
                native_body("vecnu", 4),
            )
        },
        true,
        "jvv1:c",
    );
    let nonce_v_zero_judge = find_target_with_prefix(
        36,
        &|| {
            (
                json!({"kind": "definition.publish", "word": base_word, "language": "en", "parents": [], "origin": "import"}),
                imported_body("vecnu", 4, "unreviewed", 13),
            )
        },
        true,
        "jvv1:3",
    );

    for profile in ["simple-routes-bounds-v1", EXACT_PROFILE, FLOAT_PROFILE] {
        let mut f = Fixture::new();
        let b_unrev = f.add_with_nonce(
            31,
            &nonce_v_unrev,
            vec![],
            json!({"kind": "definition.publish", "word": base_word, "language": "en", "parents": [], "origin": "import"}),
            Some(imported_body("vecnu", 4, "unreviewed", 10)),
            true,
        );
        let d_import = f.add_with_nonce(
            32,
            &nonce_d_imp,
            vec![],
            json!({"kind": "definition.publish", "word": canonical_word, "language": "en", "parents": [], "origin": "import"}),
            Some(imported_body("te vecnu", 3, "unreviewed", 11)),
            true,
        );
        let b_rev = f.add_with_nonce(
            33,
            &nonce_v_rev,
            vec![],
            json!({"kind": "definition.publish", "word": base_word, "language": "en", "parents": [], "origin": "import"}),
            Some(imported_body("vecnu", 4, "reviewed", 12)),
            true,
        );
        let d_native = f.add_with_nonce(
            34,
            &nonce_d_nat,
            vec![],
            json!({"kind": "definition.publish", "word": canonical_word, "language": "en", "parents": [], "origin": "native"}),
            Some(native_body("te vecnu", 3)),
            true,
        );
        let b_nat = f.add_with_nonce(
            35,
            &nonce_v_nat,
            vec![],
            json!({"kind": "definition.publish", "word": base_word, "language": "en", "parents": [], "origin": "native"}),
            Some(native_body("vecnu", 4)),
            true,
        );

        let v_unreviewed = vid(&b_unrev, "te");
        let v_reviewed = vid(&b_rev, "te");
        let v_native = vid(&b_nat, "te");

        assert!(d_native < d_import);
        assert!(d_import < v_unreviewed);
        assert!(v_unreviewed < v_reviewed);
        assert!(v_reviewed < v_native);
        f.judge_stored(34, vec![d_native.clone()], &d_native, "bless");

        let sel31 = f.selection(vec![b_unrev.clone()]);
        let sel32 = f.selection(vec![d_import.clone()]);
        let sel33 = f.selection(vec![b_rev.clone()]);
        f.set_view(
            profile,
            &[(1, 1, 1)],
            json!([
                {"source": "fixture", "importer": key(31), "selection": sel31},
                {"source": "fixture", "importer": key(32), "selection": sel32},
                {"source": "fixture", "importer": key(33), "selection": sel33},
            ]),
        );

        let group = ConversionGroup {
            base_word: base_word.clone(),
            conversion: "te".into(),
            context_word: canonical_word.clone(),
        };
        let clean_view = f.selected_view.clone();
        let scope = json!({"kind": "definition", "word": canonical_word, "language": "en"});
        f.trust(5, 34, scope.clone(), "heed");
        f.trust(5, 78, scope, "heed");
        f.set_view_with_work(
            profile,
            &[(5, 1, 1)],
            json!([{"source": "fixture", "importer": key(32), "selection": sel32}]),
            1,
            (1, 2),
        );
        let unresolved = rank_in_profile(&f, profile, &canonical_word, &[], None).unwrap();
        assert!(!unresolved.net_positive(&d_native, profile), "{profile}");
        assert!(!unresolved.is_zero_score(&d_native, profile), "{profile}");
        assert!(unresolved.is_zero_score(&d_import, profile), "{profile}");
        assert_eq!(
            unresolved.layers,
            vec![vec![d_native.clone(), d_import.clone()]],
            "{profile}"
        );
        f.selected_view = clean_view;

        let five = rank_in_profile(
            &f,
            profile,
            &canonical_word,
            std::slice::from_ref(&group),
            None,
        )
        .unwrap();
        let expected_five = vec![vec![
            d_import.clone(),
            d_native.clone(),
            v_reviewed.clone(),
            v_native.clone(),
            v_unreviewed.clone(),
        ]];
        assert!(five.is_zero_score(&d_native, profile), "{profile}");
        assert_eq!(five.score(&d_native).unwrap()["direct_reviewers"], 1);
        assert_eq!(five.layers, expected_five, "{profile}");

        f.judge_stored(78, vec![], &d_import, "curse");
        let opposed = rank_in_profile(
            &f,
            profile,
            &canonical_word,
            std::slice::from_ref(&group),
            None,
        )
        .unwrap();
        assert!(opposed.is_zero_score(&d_import, profile), "{profile}");
        assert_eq!(opposed.score(&d_import).unwrap()["direct_reviewers"], 1);
        assert_eq!(opposed.layers, expected_five, "{profile}");

        // Now add a 6th candidate with one judge of zero weight (seed 77 has no root and no incoming trust).
        let b_zero_judge = f.add_with_nonce(
            36,
            &nonce_v_zero_judge,
            vec![],
            json!({"kind": "definition.publish", "word": base_word, "language": "en", "parents": [], "origin": "import"}),
            Some(imported_body("vecnu", 4, "unreviewed", 13)),
            true,
        );
        let v_zero_judge = vid(&b_zero_judge, "te");
        assert!(v_unreviewed < v_zero_judge && v_zero_judge < v_reviewed);

        f.judge_virtual(77, vec![], &b_zero_judge, "te", "bless");
        let sel36 = f.selection(vec![b_zero_judge]);
        let selections = json!([
            {"source": "fixture", "importer": key(31), "selection": sel31},
            {"source": "fixture", "importer": key(32), "selection": sel32},
            {"source": "fixture", "importer": key(33), "selection": sel33},
            {"source": "fixture", "importer": key(36), "selection": sel36},
        ]);
        f.set_view(profile, &[(1, 1, 1)], selections.clone());

        let six = rank_in_profile(
            &f,
            profile,
            &canonical_word,
            std::slice::from_ref(&group),
            None,
        )
        .unwrap();
        assert!(six.is_zero_score(&v_zero_judge, profile), "{profile}");
        assert_eq!(
            six.score(&v_zero_judge).unwrap()["direct_reviewers"],
            1,
            "{profile}"
        );
        let tail = [v_reviewed, v_native, v_unreviewed, v_zero_judge];
        let mut tied = vec![d_import.clone(), d_native.clone()];
        tied.extend(tail.clone());
        assert_eq!(six.layers, vec![tied.clone()], "{profile}");

        if profile == FLOAT_PROFILE {
            export_starting_order(&f, &canonical_word, &group, &six);
        }
        f.overlay = Some(json!({
            "version": 2, "base_view": f.selected_view, "root_changes": [],
            "trust": [], "blocked": [], "work": null, "public_shun_issuer": null,
        }));
        let personal = rank_in_profile(
            &f,
            profile,
            &canonical_word,
            std::slice::from_ref(&group),
            None,
        )
        .unwrap();
        assert_eq!(personal.layers, six.layers, "{profile}");
        assert_eq!(personal.raw["scores"], six.raw["scores"], "{profile}");
        if profile == FLOAT_PROFILE {
            export_starting_order(&f, &canonical_word, &group, &personal);
        }
        f.overlay = None;

        f.judge_stored(1, vec![], &d_native, "bless");
        let ranked = rank_in_profile(
            &f,
            profile,
            &canonical_word,
            std::slice::from_ref(&group),
            None,
        )
        .unwrap();
        assert!(ranked.net_positive(&d_native, profile), "{profile}");
        let mut others = vec![d_import.clone()];
        others.extend(tail);
        assert_eq!(
            ranked.layers,
            vec![vec![d_native.clone()], others],
            "{profile}"
        );

        f.judge_stored(2, vec![], &d_native, "curse");
        f.set_view(profile, &[(1, 1, 1), (2, 1, 1)], selections);
        let ranked = rank_in_profile(
            &f,
            profile,
            &canonical_word,
            std::slice::from_ref(&group),
            None,
        )
        .unwrap();
        let score = ranked.score(&d_native).unwrap();
        assert_eq!(score["support"], score["opposition"], "{profile}");
        assert!(!ranked.is_zero_score(&d_native, profile), "{profile}");
        assert_eq!(score["direct_reviewers"], 3);
        tied.swap(0, 1);
        assert_eq!(ranked.layers, vec![tied], "{profile}");
    }
}

fn starting_pair() -> (Fixture, String, String, String, Value) {
    let word = jbo_word("te vecnu");
    let mut f = Fixture::new();
    let imported = f.add_with_nonce(
        32,
        "0000000000000000000000000000000d",
        vec![],
        json!({"kind": "definition.publish", "word": word, "language": "en", "parents": [], "origin": "import"}),
        Some(imported_body("te vecnu", 3, "unreviewed", 11)),
        true,
    );
    let native = f.add_with_nonce(
        34,
        "0000000000000000000000000000000b",
        vec![],
        json!({"kind": "definition.publish", "word": word, "language": "en", "parents": [], "origin": "native"}),
        Some(native_body("te vecnu", 3)),
        true,
    );
    assert!(native < imported);
    let selection = f.selection(vec![imported.clone()]);
    let selections = json!([{"source": "fixture", "importer": key(32), "selection": selection}]);
    (f, word, imported, native, selections)
}

#[test]
fn strangers_do_not_change_starting_order_with_a_relaxed_tail() {
    for profile in ["simple-routes-bounds-v1", EXACT_PROFILE, FLOAT_PROFILE] {
        let (mut f, word, imported, native, selections) = starting_pair();
        let circle: Vec<_> = std::iter::once(1).chain(101..140).collect();
        let scope = json!({"kind": "*", "word": "*", "language": "*"});
        for (i, &actor) in circle.iter().enumerate() {
            for step in 1..=8 {
                f.trust(
                    actor,
                    circle[(i + step) % circle.len()],
                    scope.clone(),
                    "heed",
                );
            }
        }
        f.trust(34, 1, scope.clone(), "heed");
        f.set_view_with_work(profile, &[(1, 1, 1)], selections, 200_000, (1, 2));
        for (actor, target, sign) in [(34, &native, "bless"), (78, &imported, "curse")] {
            let before = f.events.len();
            let previous = if actor == 34 {
                vec![native.clone()]
            } else {
                vec![]
            };
            f.judge_stored(actor, previous, target, sign);
            for personal in [false, true] {
                f.overlay = personal.then(|| {
                    json!({
                        "version": 2, "base_view": f.selected_view, "root_changes": [],
                        "trust": [], "blocked": [], "work": null, "public_shun_issuer": null,
                    })
                });
                let ranked = rank_in_profile(&f, profile, &word, &[], None).unwrap();
                assert_eq!(ranked.score(target).unwrap()["direct_reviewers"], 1);
                assert!(!ranked.is_zero_score(target, profile));
                assert_eq!(
                    ranked.layers,
                    vec![vec![imported.clone(), native.clone()]],
                    "{profile}, {sign}, personal={personal}"
                );
            }
            f.events.truncate(before);
        }

        f.trust(101, 34, scope.clone(), "heed");
        f.trust(1, 34, scope, "shun");
        f.judge_stored(34, vec![native.clone()], &native, "bless");
        for overlay in [None, f.overlay.clone()] {
            f.overlay = overlay;
            let ranked = rank_in_profile(&f, profile, &word, &[], None).unwrap();
            let expected = if profile == "simple-routes-bounds-v1" {
                assert!(ranked.net_positive(&native, profile));
                vec![vec![native.clone()], vec![imported.clone()]]
            } else {
                assert!(!ranked.net_positive(&native, profile));
                vec![vec![imported.clone(), native.clone()]]
            };
            assert_eq!(ranked.layers, expected, "{profile}, root shuns the author");
        }
    }
}

#[test]
fn starting_order_uses_refusals_and_ignores_flushed_tails() {
    for profile in ["simple-routes-bounds-v1", EXACT_PROFILE, FLOAT_PROFILE] {
        for scenario in ["permitted", "refused", "flush"] {
            let (mut f, word, imported, native, selections) = starting_pair();
            let scope = json!({"kind": "*", "word": "*", "language": "*"});
            f.trust(1, 101, scope.clone(), "heed");
            f.trust(1, 102, scope.clone(), "heed");
            if scenario != "flush" {
                f.trust(101, 34, scope.clone(), "heed");
            }
            if scenario == "refused" {
                f.trust(1, 34, scope, "shun");
            }
            f.judge_stored(34, vec![native.clone()], &native, "bless");
            let denominator = if scenario == "flush" { 100_000 } else { 2 };
            f.set_view_with_work(profile, &[(1, 1, 1)], selections, 1, (1, denominator));
            let ranked = rank_in_profile(&f, profile, &word, &[], None).unwrap();
            assert_eq!(ranked.score(&native).unwrap()["direct_reviewers"], 1);
            let moves = match scenario {
                "flush" => {
                    assert_eq!(
                        ranked.is_zero_score(&native, profile),
                        profile == FLOAT_PROFILE
                    );
                    true
                }
                "refused" => profile != "simple-routes-bounds-v1",
                _ => false,
            };
            let expected = if moves {
                vec![imported, native]
            } else {
                vec![native, imported]
            };
            assert_eq!(ranked.layers, vec![expected], "{profile}, {scenario}");
        }
    }
}

#[test]
fn a_shun_between_intermediate_actors_keeps_the_slot() {
    for profile in ["simple-routes-bounds-v1", EXACT_PROFILE, FLOAT_PROFILE] {
        let (mut f, word, imported, native, selections) = starting_pair();
        let scope = json!({"kind": "*", "word": "*", "language": "*"});
        for (from, to) in [(1, 101), (101, 102), (102, 103), (103, 34), (104, 105)] {
            f.trust(from, to, scope.clone(), "heed");
        }
        f.trust(101, 103, scope, "shun");
        f.judge_stored(34, vec![native.clone()], &native, "bless");
        f.set_view(profile, &[(1, 1, 1)], selections);
        let ranked = rank_in_profile(&f, profile, &word, &[], None).unwrap();
        let expected = if profile == "simple-routes-bounds-v1" {
            assert!(ranked.net_positive(&native, profile));
            vec![vec![native], vec![imported]]
        } else {
            assert!(ranked.is_zero_score(&native, profile));
            vec![vec![native, imported]]
        };
        assert_eq!(ranked.layers, expected, "{profile}");
    }
}

#[test]
fn r6_shun_of_base_author_in_context_word_removes_author_weight_only_in_both_paths() {
    for profile in PROFILES {
        let base_word = jbo_word("vecnu");
        let canonical_word = jbo_word("te vecnu");
        let group = ConversionGroup {
            base_word: base_word.clone(),
            conversion: "te".into(),
            context_word: canonical_word.clone(),
        };

        let run = |with_shun: bool| {
            let mut f = Fixture::new();
            let base = f.add(
                10,
                vec![],
                json!({"kind": "definition.publish", "word": base_word, "language": "en", "parents": [], "origin": "native"}),
                Some(native_body("vecnu", 4)),
            );
            // Both base author (10) and independent reviewer (11) bless the virtual and the base.
            f.judge_virtual(10, vec![], &base, "te", "bless");
            f.judge_virtual(11, vec![], &base, "te", "bless");
            f.judge_stored(10, vec![], &base, "bless");
            f.judge_stored(11, vec![], &base, "bless");

            // Root 1 (q = 2) heeds base author 10; Root 2 (q = 1) heeds reviewer 11 (H = 3).
            // Without shun: weight(10) = 6, weight(11) = 3 => total support = 9.
            // With shun of 10 in context_word: weight(10) = 0, weight(11) = 3 => total support = 3.
            let global = json!({"kind": "*", "word": "*", "language": "*"});
            f.trust(1, 10, global.clone(), "heed");
            f.trust(2, 11, global, "heed");
            if with_shun {
                let context_scope =
                    json!({"kind": "definition", "word": canonical_word, "language": "en"});
                f.trust(1, 10, context_scope, "shun");
            }
            f.set_view(profile, &[(1, 2, 1), (2, 1, 1)], json!([]));
            let virtual_res = rank_in_profile(
                &f,
                profile,
                &canonical_word,
                std::slice::from_ref(&group),
                None,
            )
            .unwrap();
            let base_res = rank_in_profile(&f, profile, &base_word, &[], None).unwrap();
            let v_id = vid(&base, "te");
            (virtual_res, base_res, base, v_id)
        };

        let (without_shun, base_without_shun, base_id, v_id) = run(false);
        let (with_shun, base_with_shun, _, _) = run(true);

        // The virtual stays an active candidate with positive support from reviewer 11,
        // and loses base author 10's weight.
        assert_eq!(with_shun.layers, vec![vec![v_id.clone()]], "{profile}");
        assert!(with_shun.net_positive(&v_id, profile), "{profile}");
        if profile == FLOAT_PROFILE {
            let before = without_shun.score(&v_id).unwrap()["net"][0]
                .as_f64()
                .unwrap();
            let after = with_shun.score(&v_id).unwrap()["net"][0].as_f64().unwrap();
            assert!((before - 9.0).abs() < 1e-12, "{profile}: {before}");
            assert!((after - 3.0).abs() < 1e-12, "{profile}: {after}");
            assert_eq!(
                base_without_shun.score(&base_id).unwrap()["net"],
                base_with_shun.score(&base_id).unwrap()["net"],
                "{profile}: base word context is untouched by context_word shun"
            );
        } else {
            assert_eq!(
                without_shun.score(&v_id).unwrap()["net"],
                json!([
                    {"numerator": "9", "denominator": "1"},
                    {"numerator": "9", "denominator": "1"}
                ])
            );
            assert_eq!(
                with_shun.score(&v_id).unwrap()["net"],
                json!([
                    {"numerator": "3", "denominator": "1"},
                    {"numerator": "3", "denominator": "1"}
                ])
            );
            assert_eq!(
                base_without_shun.score(&base_id).unwrap()["net"],
                base_with_shun.score(&base_id).unwrap()["net"]
            );
        }
    }
}

#[test]
fn e7_missing_body_snapshot_makes_virtual_unavailable_not_blessed_in_both_paths() {
    for profile in PROFILES {
        let mut f = Fixture::new();
        let base_word = jbo_word("banli");
        let canonical_word = jbo_word("te banli");
        let base = f.add(
            8,
            vec![],
            json!({"kind": "definition.publish", "word": base_word, "language": "en", "parents": [], "origin": "native"}),
            Some(native_body("banli", 3)),
        );
        let v_te = vid(&base, "te");
        f.judge_virtual(1, vec![], &base, "te", "bless");
        f.set_view(profile, &[(1, 1, 1)], json!([]));

        let group = ConversionGroup {
            base_word,
            conversion: "te".into(),
            context_word: canonical_word.clone(),
        };

        // Snapshot 1: body present -> virtual is active and blessed.
        let snap1 = rank_in_profile(
            &f,
            profile,
            &canonical_word,
            std::slice::from_ref(&group),
            None,
        )
        .unwrap();
        assert!(snap1.net_positive(&v_te, profile), "{profile}");
        assert_eq!(snap1.layers, vec![vec![v_te.clone()]], "{profile}");
        assert!(snap1.unavailable_ids.is_empty(), "{profile}");

        // Snapshot 2: identical events without the base body -> virtual is unavailable, not blessed.
        f.bodies.remove(&base);
        let snap2 = rank_in_profile(
            &f,
            profile,
            &canonical_word,
            std::slice::from_ref(&group),
            None,
        )
        .unwrap();
        assert!(snap2.score(&v_te).is_none(), "{profile}");
        assert!(snap2.layers.is_empty(), "{profile}");
        assert_eq!(snap2.unavailable_ids, vec![v_te], "{profile}");
    }
}
