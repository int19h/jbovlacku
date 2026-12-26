use jvc_core::{
    BodyAvailability, Header, PLACE_CONVERSION_RULE, VerifiedEnvelope, body_descriptor,
    canonical_value, identity_from_seed, inspect_host_stored_body, sign_header, validate_action,
    virtual_definition_id, word_id,
};
use jvc_state::{
    Eligibility, EvaluatedState, EvaluationInput, EvaluationOptions, HostVerifiedRecord,
    Interpretation, Judgment, Limits, PreparedEvaluationInput, Status, evaluate,
};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

fn key(seed: u8) -> String {
    identity_from_seed(&[seed; 32])
}

fn descriptor(base: &str, conversion: &str) -> Value {
    json!({
        "base": base,
        "conversion": conversion,
        "rule": PLACE_CONVERSION_RULE,
    })
}

fn banli_body() -> Value {
    serde_json::from_str(include_str!(
        "../../jvc-core/tests/fixtures/definition.json"
    ))
    .unwrap()
}

fn view_body(root_seed: u8) -> Value {
    json!({
        "name": "virtual-judgment-fixture",
        "description": [],
        "roots": [{"identity": key(root_seed), "q": {"numerator": 1, "denominator": 1}}],
        "rafsi_threshold": {"numerator": 1, "denominator": 1},
        "H": {"numerator": 3, "denominator": 1},
        "alpha": {"numerator": 1, "denominator": 2},
        "excluded": [],
        "calculation": "simple-routes-bounds-v1",
        "work": 1000,
        "import_sets": [],
        "account_witnesses": [],
        "account_authority": false,
        "notes": [],
    })
}

struct Builder {
    nonce: u64,
    events: Vec<VerifiedEnvelope>,
    bodies: BTreeMap<String, Vec<u8>>,
    raw_bodies: BTreeMap<String, Vec<u8>>,
}

impl Builder {
    fn new() -> Self {
        Self {
            nonce: 0,
            events: Vec::new(),
            bodies: BTreeMap::new(),
            raw_bodies: BTreeMap::new(),
        }
    }

    fn sign_raw(
        &mut self,
        seed: u8,
        mut previous: Vec<String>,
        action: Value,
        body_bytes: Option<Vec<u8>>,
        retain_body: bool,
    ) -> VerifiedEnvelope {
        self.nonce += 1;
        previous.sort();
        previous.dedup();
        let header = Header {
            version: 1,
            issuer: key(seed),
            previous,
            nonce: format!("{:032x}", self.nonce),
            action,
            content: body_bytes
                .as_ref()
                .map(|bytes| body_descriptor(bytes).unwrap()),
        };
        let event = sign_header(&[seed; 32], header).unwrap();
        let id = event.id().to_owned();
        if let Some(bytes) = body_bytes {
            self.raw_bodies.insert(id.clone(), bytes.clone());
            if retain_body {
                self.bodies.insert(id, bytes);
            }
        }
        self.events.push(event.clone());
        event
    }

    fn add(
        &mut self,
        seed: u8,
        previous: Vec<String>,
        action: Value,
        body: Option<Value>,
    ) -> String {
        let bytes = body.as_ref().map(|b| canonical_value(b).unwrap());
        self.sign_raw(seed, previous, action, bytes, true)
            .id()
            .to_owned()
    }

    fn add_missing_body(
        &mut self,
        seed: u8,
        previous: Vec<String>,
        action: Value,
        body: Value,
    ) -> String {
        let bytes = canonical_value(&body).unwrap();
        self.sign_raw(seed, previous, action, Some(bytes), false)
            .id()
            .to_owned()
    }

    fn input(&self, selected_view: &str) -> EvaluationInput {
        EvaluationInput {
            events: self.events.clone(),
            bodies: self.bodies.clone(),
            selected_view: selected_view.to_owned(),
            overlay: None,
            import_selections: BTreeMap::new(),
            limits: Limits::default(),
        }
    }

    fn host_records(&self) -> Vec<HostVerifiedRecord> {
        self.events
            .iter()
            .map(|event| {
                let bytes = self.bodies.get(event.id()).map(Vec::as_slice);
                let availability: BodyAvailability =
                    inspect_host_stored_body(event.header(), bytes);
                HostVerifiedRecord::extract_with(event.id(), event.header(), availability, |_| ()).0
            })
            .collect()
    }
}

#[test]
fn e1_schema_accepts_virtual_judgments_and_rejects_malformed_variants() {
    let base_a = format!("jve1:{:064x}", 1);
    let base_b = format!("jve1:{:064x}", 2);
    let rafsi_target = format!("jvr1:{:064x}", 3);
    let desc = descriptor(&base_a, "te");
    let v_target = virtual_definition_id(&desc).unwrap();

    let header = |action: Value| Header {
        version: 1,
        issuer: key(1),
        previous: vec![],
        nonce: "00".repeat(16),
        action,
        content: None,
    };

    // Valid: bless, curse, and clear with a matching virtual descriptor.
    for value in ["bless", "curse", "clear"] {
        let h = header(json!({
            "kind": "judgment.set",
            "target": v_target,
            "value": value,
            "virtual": desc,
        }));
        assert!(validate_action(&h).is_ok(), "expected valid for {value}");
    }

    // Invalid virtual judgment variants.
    let invalid_actions = [
        // Missing virtual field on a jvv1 target.
        json!({
            "kind": "judgment.set",
            "target": v_target,
            "value": "bless",
        }),
        // virtual for another base.
        json!({
            "kind": "judgment.set",
            "target": v_target,
            "value": "bless",
            "virtual": descriptor(&base_b, "te"),
        }),
        // virtual for another conversion.
        json!({
            "kind": "judgment.set",
            "target": v_target,
            "value": "bless",
            "virtual": descriptor(&base_a, "se"),
        }),
        // virtual with an extra key.
        json!({
            "kind": "judgment.set",
            "target": v_target,
            "value": "bless",
            "virtual": {
                "base": base_a,
                "conversion": "te",
                "rule": "place-conversion-v1",
                "extra": true,
            },
        }),
        // virtual with unsupported rule place-conversion-v2.
        json!({
            "kind": "judgment.set",
            "target": v_target,
            "value": "bless",
            "virtual": {
                "base": base_a,
                "conversion": "te",
                "rule": "place-conversion-v2",
            },
        }),
        // jve1 target with virtual descriptor.
        json!({
            "kind": "judgment.set",
            "target": base_a,
            "value": "bless",
            "virtual": desc,
        }),
        // jve1 target with virtual: null.
        json!({
            "kind": "judgment.set",
            "target": base_a,
            "value": "bless",
            "virtual": null,
        }),
        // jvr1 target with virtual: null.
        json!({
            "kind": "judgment.set",
            "target": rafsi_target,
            "value": "bless",
            "virtual": null,
        }),
        // status.set with a jvv1 target.
        json!({
            "kind": "status.set",
            "target": v_target,
            "value": "deprecated",
        }),
        // import.status with a jvv1 target.
        json!({
            "kind": "import.status",
            "target": v_target,
            "claim": base_a,
            "value": "deprecated",
        }),
        // bridge.set with a jvv1 target.
        json!({
            "kind": "bridge.set",
            "origin": "https://lensisku.invalid",
            "source_definition": 1,
            "target": v_target,
            "value": "managed",
        }),
    ];
    for (index, action) in invalid_actions.into_iter().enumerate() {
        assert!(
            validate_action(&header(action)).is_err(),
            "case {index} unexpectedly passed validate_action"
        );
    }
}

#[test]
fn e2_every_part_c_target_state_row_and_unresolved_base_walk() {
    let mut b = Builder::new();
    let word = word_id(&json!({"language": "jbo", "spelling": "banli"})).unwrap();
    let view = b.add(
        20,
        vec![],
        json!({"kind": "view.publish", "parents": []}),
        Some(view_body(1)),
    );

    // Row 1: base not in the graph -> pending, target_pending.
    let absent_base = format!("jve1:{:064x}", 0xdead_beefu64);
    let d_absent = descriptor(&absent_base, "te");
    let t_absent = virtual_definition_id(&d_absent).unwrap();
    let j_absent = b.add(
        1,
        vec![],
        json!({"kind": "judgment.set", "target": t_absent, "value": "bless", "virtual": d_absent}),
        None,
    );

    // Row 2a: base is not semantic (invalid origin).
    let non_semantic_base = b.add(
        2,
        vec![],
        json!({"kind": "definition.publish", "word": word, "language": "en", "parents": [], "origin": "invalid"}),
        Some(banli_body()),
    );
    let d_non_sem = descriptor(&non_semantic_base, "te");
    let t_non_sem = virtual_definition_id(&d_non_sem).unwrap();
    let j_non_sem = b.add(
        3,
        vec![],
        json!({"kind": "judgment.set", "target": t_non_sem, "value": "bless", "virtual": d_non_sem}),
        None,
    );

    // Row 2b: base is semantic, not a definition.publish (rafsi.publish).
    let assignment = jvc_core::rafsi_pair_id(&word, "bal").unwrap();
    let rafsi_base = b.add(
        4,
        vec![],
        json!({"kind": "rafsi.publish", "word": word, "assignment": assignment, "origin": "native"}),
        Some(json!({
            "word": {"language": "jbo", "spelling": "banli"},
            "rafsi": "bal",
            "priority": 1,
            "notes": [],
            "license": {"expression": "CC0-1.0"},
        })),
    );
    let d_rafsi = descriptor(&rafsi_base, "se");
    let t_rafsi = virtual_definition_id(&d_rafsi).unwrap();
    let j_rafsi = b.add(
        5,
        vec![],
        json!({"kind": "judgment.set", "target": t_rafsi, "value": "bless", "virtual": d_rafsi}),
        None,
    );

    // Row 3: base body is invalid.
    let mut bad_body = banli_body();
    bad_body["notes"] = Value::Null;
    let invalid_body_base = b.add(
        6,
        vec![],
        json!({"kind": "definition.publish", "word": word, "language": "en", "parents": [], "origin": "native"}),
        Some(bad_body),
    );
    let d_bad_body = descriptor(&invalid_body_base, "te");
    let t_bad_body = virtual_definition_id(&d_bad_body).unwrap();
    let j_bad_body = b.add(
        7,
        vec![],
        json!({"kind": "judgment.set", "target": t_bad_body, "value": "bless", "virtual": d_bad_body}),
        None,
    );

    // Row 4 & Row 5: valid body (3 places: permits se, te; lacks ve, xe).
    let valid_base = b.add(
        8,
        vec![],
        json!({"kind": "definition.publish", "word": word, "language": "en", "parents": [], "origin": "native"}),
        Some(banli_body()),
    );
    let d_lacks = descriptor(&valid_base, "ve");
    let t_lacks = virtual_definition_id(&d_lacks).unwrap();
    let j_lacks = b.add(
        9,
        vec![],
        json!({"kind": "judgment.set", "target": t_lacks, "value": "bless", "virtual": d_lacks}),
        None,
    );

    let d_has = descriptor(&valid_base, "te");
    let t_has = virtual_definition_id(&d_has).unwrap();
    let j_has = b.add(
        10,
        vec![],
        json!({"kind": "judgment.set", "target": t_has, "value": "bless", "virtual": d_has}),
        None,
    );

    // Row 6: base body is missing.
    let missing_base = b.add_missing_body(
        11,
        vec![],
        json!({"kind": "definition.publish", "word": word, "language": "en", "parents": [], "origin": "native"}),
        banli_body(),
    );
    let d_missing = descriptor(&missing_base, "te");
    let t_missing = virtual_definition_id(&d_missing).unwrap();
    let j_missing = b.add(
        12,
        vec![],
        json!({"kind": "judgment.set", "target": t_missing, "value": "curse", "virtual": d_missing}),
        None,
    );

    let result = evaluate(&b.input(&view));

    assert_eq!(
        result.receipts[&j_absent].interpretation,
        Interpretation::Pending
    );
    assert_eq!(
        result.receipts[&j_absent].reasons,
        BTreeSet::from(["target_pending".into()])
    );
    assert!(!result.judgments.contains_key(&t_absent));

    for j in [&j_non_sem, &j_rafsi, &j_bad_body, &j_lacks] {
        assert_eq!(
            result.receipts[j].interpretation,
            Interpretation::Inert,
            "{j}"
        );
        assert_eq!(
            result.receipts[j].reasons,
            BTreeSet::from(["invalid_target".into()]),
            "{j}"
        );
    }
    assert!(!result.judgments.contains_key(&t_lacks));

    assert_eq!(
        result.receipts[&j_has].interpretation,
        Interpretation::Effective
    );
    assert!(result.receipts[&j_has].reasons.is_empty());
    assert_eq!(result.judgments[&t_has][&key(10)], Judgment::Bless);

    assert_eq!(
        result.receipts[&j_missing].interpretation,
        Interpretation::Effective
    );
    assert!(result.receipts[&j_missing].reasons.is_empty());
    assert_eq!(result.judgments[&t_missing][&key(12)], Judgment::Curse);

    // Test that unresolved_references recorded virtual.base: when a new definition with that exact ID
    // arrives via advance, fast_work sees self.unresolved.contains(&node.id) and rebuilds with reason
    // "reference_completed".
    let mut b2 = Builder::new();
    let view2 = b2.add(
        20,
        vec![],
        json!({"kind": "view.publish", "parents": []}),
        Some(view_body(1)),
    );
    let base_event = b2.sign_raw(
        30,
        vec![],
        json!({"kind": "definition.publish", "word": word, "language": "en", "parents": [], "origin": "native"}),
        Some(canonical_value(&banli_body()).unwrap()),
        true,
    );
    let base_body_bytes = b2.bodies.remove(base_event.id()).unwrap();
    b2.events.pop();

    let d_late = descriptor(base_event.id(), "te");
    let t_late = virtual_definition_id(&d_late).unwrap();
    let j_late = b2.add(
        1,
        vec![],
        json!({"kind": "judgment.set", "target": t_late, "value": "bless", "virtual": d_late}),
        None,
    );

    let state = EvaluatedState::from_input(&b2.input(&view2));
    assert_eq!(
        state.evaluation().receipts[&j_late].reasons,
        BTreeSet::from(["target_pending".into()])
    );
    let mut delta = PreparedEvaluationInput::new(EvaluationOptions {
        selected_view: view2,
        import_selections: BTreeMap::new(),
        overlay: None,
        limits: Limits::default(),
    });
    delta.add_record(&base_event, Some(&base_body_bytes));
    let advanced = state.advance(delta, &[]);
    assert!(advanced.statistics().rebuilt);
    assert_eq!(
        advanced.statistics().reason.as_deref(),
        Some("reference_completed")
    );
    assert_eq!(
        advanced.evaluation().receipts[&j_late].interpretation,
        Interpretation::Effective
    );
}

#[test]
fn e3_arrival_order_and_batch_match_full_evaluation() {
    let word = word_id(&json!({"language": "jbo", "spelling": "banli"})).unwrap();

    for (conversion, expected_final, expected_reasons) in [
        ("te", Interpretation::Effective, BTreeSet::new()),
        (
            "ve",
            Interpretation::Inert,
            BTreeSet::from(["invalid_target".to_owned()]),
        ),
    ] {
        let mut b = Builder::new();
        let view = b.add(
            20,
            vec![],
            json!({"kind": "view.publish", "parents": []}),
            Some(view_body(1)),
        );
        let base_bytes = canonical_value(&banli_body()).unwrap();
        let base_ev = b.sign_raw(
            8,
            vec![],
            json!({"kind": "definition.publish", "word": word, "language": "en", "parents": [], "origin": "native"}),
            Some(base_bytes.clone()),
            true,
        );
        let desc = descriptor(base_ev.id(), conversion);
        let target = virtual_definition_id(&desc).unwrap();
        let j_ev = b.sign_raw(
            1,
            vec![],
            json!({"kind": "judgment.set", "target": target, "value": "bless", "virtual": desc}),
            None,
            false,
        );
        let full_expected = evaluate(&b.input(&view));

        let opts = EvaluationOptions {
            selected_view: view.clone(),
            import_selections: BTreeMap::new(),
            overlay: None,
            limits: Limits::default(),
        };

        // Step 0: view only.
        let mut init = PreparedEvaluationInput::new(opts.clone());
        init.add_record(&b.events[0], Some(&b.bodies[&view]));
        let state0 = init.into_state();

        // Step 1: judgment arrives first.
        let mut d1 = PreparedEvaluationInput::new(opts.clone());
        d1.add_record(&j_ev, None);
        let state1 = state0.clone().advance(d1, &[]);
        assert_eq!(
            state1.evaluation().receipts[j_ev.id()].interpretation,
            Interpretation::Pending
        );
        assert_eq!(
            state1.evaluation().receipts[j_ev.id()].reasons,
            BTreeSet::from(["target_pending".into()])
        );

        // Step 2: base envelope arrives without its body.
        let mut d2 = PreparedEvaluationInput::new(opts.clone());
        d2.add_record(&base_ev, None);
        let state2 = state1.advance(d2, &[]);
        assert_eq!(
            state2.evaluation().receipts[j_ev.id()].interpretation,
            Interpretation::Effective
        );
        assert!(state2.evaluation().receipts[j_ev.id()].reasons.is_empty());

        // Step 3: base body arrives.
        let mut d3 = PreparedEvaluationInput::new(opts.clone());
        d3.add_record(&base_ev, Some(&base_bytes));
        let state3 = state2.advance(d3, &[]);
        assert_eq!(
            state3.evaluation().receipts[j_ev.id()].interpretation,
            expected_final
        );
        assert_eq!(
            state3.evaluation().receipts[j_ev.id()].reasons,
            expected_reasons
        );
        assert_eq!(state3.evaluation(), &full_expected);

        // One-batch advance from state0: choose a judgment ID that sorts before base_ev.id()
        // so next_ready_id must order base_ev before the judgment via virtual.base.
        let mut ordered_j = j_ev.clone();
        for n in 100..500u64 {
            let candidate = sign_header(
                &[1; 32],
                Header {
                    version: 1,
                    issuer: key(1),
                    previous: vec![],
                    nonce: format!("{n:032x}"),
                    action: json!({"kind": "judgment.set", "target": target, "value": "bless", "virtual": desc}),
                    content: None,
                },
            )
            .unwrap();
            if candidate.id() < base_ev.id() {
                ordered_j = candidate;
                break;
            }
        }
        assert!(ordered_j.id() < base_ev.id());
        let mut batch = PreparedEvaluationInput::new(opts.clone());
        batch.add_record(&ordered_j, None);
        batch.add_record(&base_ev, Some(&base_bytes));
        let batch_state = state0.advance(batch, &[]);

        let full_batch_input = EvaluationInput {
            events: vec![b.events[0].clone(), ordered_j.clone(), base_ev.clone()],
            bodies: BTreeMap::from([
                (view.clone(), b.bodies[&view].clone()),
                (base_ev.id().to_owned(), base_bytes.clone()),
            ]),
            selected_view: view.clone(),
            overlay: None,
            import_selections: BTreeMap::new(),
            limits: Limits::default(),
        };
        assert_eq!(batch_state.evaluation(), &evaluate(&full_batch_input));
        if conversion == "te" {
            assert!(!batch_state.statistics().rebuilt);
            assert_eq!(batch_state.statistics().incremental_records, 2);
        }
    }
}

#[test]
fn e4_fast_path_requires_valid_base_body_with_conversion() {
    let word = word_id(&json!({"language": "jbo", "spelling": "banli"})).unwrap();
    let mut b = Builder::new();
    let view = b.add(
        20,
        vec![],
        json!({"kind": "view.publish", "parents": []}),
        Some(view_body(1)),
    );
    let valid_base = b.add(
        8,
        vec![],
        json!({"kind": "definition.publish", "word": word, "language": "en", "parents": [], "origin": "native"}),
        Some(banli_body()),
    );
    let missing_base = b.add_missing_body(
        9,
        vec![],
        json!({"kind": "definition.publish", "word": word, "language": "en", "parents": [], "origin": "native"}),
        banli_body(),
    );

    let base_state = EvaluatedState::from_input(&b.input(&view));
    let opts = EvaluationOptions {
        selected_view: view.clone(),
        import_selections: BTreeMap::new(),
        overlay: None,
        limits: Limits::default(),
    };

    // Case 1: valid base with conversion -> fast path (rebuilt == false, incremental_records == 1).
    let d_valid = descriptor(&valid_base, "te");
    let t_valid = virtual_definition_id(&d_valid).unwrap();
    let j_valid_ev = sign_header(
        &[1; 32],
        Header {
            version: 1,
            issuer: key(1),
            previous: vec![],
            nonce: format!("{:032x}", 901u64),
            action: json!({"kind": "judgment.set", "target": t_valid, "value": "bless", "virtual": d_valid}),
            content: None,
        },
    )
    .unwrap();
    let mut delta_valid = PreparedEvaluationInput::new(opts.clone());
    delta_valid.add_record(&j_valid_ev, None);
    let after_valid = base_state.clone().advance(delta_valid, &[]);
    assert!(!after_valid.statistics().rebuilt);
    assert_eq!(after_valid.statistics().incremental_records, 1);
    assert_eq!(after_valid.statistics().reason, None);
    let mut full_valid = b.input(&view);
    full_valid.events.push(j_valid_ev);
    assert_eq!(after_valid.evaluation(), &evaluate(&full_valid));

    // Case 2: base with missing body -> declines fast path, matches full evaluation.
    let d_missing = descriptor(&missing_base, "te");
    let t_missing = virtual_definition_id(&d_missing).unwrap();
    let j_missing_ev = sign_header(
        &[2; 32],
        Header {
            version: 1,
            issuer: key(2),
            previous: vec![],
            nonce: format!("{:032x}", 902u64),
            action: json!({"kind": "judgment.set", "target": t_missing, "value": "bless", "virtual": d_missing}),
            content: None,
        },
    )
    .unwrap();
    let mut delta_missing = PreparedEvaluationInput::new(opts);
    delta_missing.add_record(&j_missing_ev, None);
    let after_missing = base_state.advance(delta_missing, &[]);
    assert!(after_missing.statistics().rebuilt);
    assert_eq!(
        after_missing.statistics().reason.as_deref(),
        Some("target_unresolved")
    );
    let mut full_missing = b.input(&view);
    full_missing.events.push(j_missing_ev);
    assert_eq!(after_missing.evaluation(), &evaluate(&full_missing));
}

#[test]
fn e5_checkpoints_round_trip_every_part_c_row_and_refuse_forged_effective_receipt() {
    let word = word_id(&json!({"language": "jbo", "spelling": "banli"})).unwrap();
    let mut b = Builder::new();
    let view = b.add(
        20,
        vec![],
        json!({"kind": "view.publish", "parents": []}),
        Some(view_body(1)),
    );

    // 1. Absent base.
    let d_absent = descriptor(&format!("jve1:{:064x}", 777u64), "te");
    let t_absent = virtual_definition_id(&d_absent).unwrap();
    b.add(
        1,
        vec![],
        json!({"kind": "judgment.set", "target": t_absent, "value": "bless", "virtual": d_absent}),
        None,
    );

    // 2. Non-definition base (identity.merge).
    let merge_base = b.add(2, vec![], json!({"kind": "identity.merge"}), None);
    let d_merge = descriptor(&merge_base, "se");
    let t_merge = virtual_definition_id(&d_merge).unwrap();
    b.add(
        3,
        vec![],
        json!({"kind": "judgment.set", "target": t_merge, "value": "bless", "virtual": d_merge}),
        None,
    );

    // 3. Invalid body base.
    let mut bad_body = banli_body();
    bad_body["notes"] = Value::Null;
    let bad_base = b.add(
        4,
        vec![],
        json!({"kind": "definition.publish", "word": word, "language": "en", "parents": [], "origin": "native"}),
        Some(bad_body),
    );
    let d_bad = descriptor(&bad_base, "se");
    let t_bad = virtual_definition_id(&d_bad).unwrap();
    b.add(
        5,
        vec![],
        json!({"kind": "judgment.set", "target": t_bad, "value": "bless", "virtual": d_bad}),
        None,
    );

    // 4 & 5. Valid body base: lacks ve, has te.
    let valid_base = b.add(
        6,
        vec![],
        json!({"kind": "definition.publish", "word": word, "language": "en", "parents": [], "origin": "native"}),
        Some(banli_body()),
    );
    let d_lacks = descriptor(&valid_base, "ve");
    let t_lacks = virtual_definition_id(&d_lacks).unwrap();
    let j_lacks = b.add(
        7,
        vec![],
        json!({"kind": "judgment.set", "target": t_lacks, "value": "bless", "virtual": d_lacks}),
        None,
    );

    let d_has = descriptor(&valid_base, "te");
    let t_has = virtual_definition_id(&d_has).unwrap();
    let j_has = b.add(
        8,
        vec![],
        json!({"kind": "judgment.set", "target": t_has, "value": "bless", "virtual": d_has}),
        None,
    );

    // 6. Missing body base.
    let missing_base = b.add_missing_body(
        9,
        vec![],
        json!({"kind": "definition.publish", "word": word, "language": "en", "parents": [], "origin": "native"}),
        banli_body(),
    );
    let d_missing = descriptor(&missing_base, "se");
    let t_missing = virtual_definition_id(&d_missing).unwrap();
    b.add(
        10,
        vec![],
        json!({"kind": "judgment.set", "target": t_missing, "value": "curse", "virtual": d_missing}),
        None,
    );

    let state = EvaluatedState::from_input(&b.input(&view));
    assert_eq!(
        state.evaluation().receipts[&j_has].interpretation,
        Interpretation::Effective
    );
    assert_eq!(
        state.evaluation().receipts[&j_lacks].interpretation,
        Interpretation::Inert
    );

    let cp_bytes = state.checkpoint("virtual-cp").unwrap();
    let restored = EvaluatedState::restore_host_checkpoint(&cp_bytes, "virtual-cp").unwrap();
    assert_eq!(restored.evaluation(), state.evaluation());

    let rcp_bytes = state.result_checkpoint("virtual-rcp").unwrap();
    let restored_results =
        EvaluatedState::restore_host_result_checkpoint(&rcp_bytes, "virtual-rcp", b.host_records())
            .unwrap();
    assert_eq!(restored_results.evaluation(), state.evaluation());

    // Tamper saved receipt for j_lacks (base without the conversion) to say effective: must be refused.
    let mut forged: Value = serde_json::from_slice(&cp_bytes).unwrap();
    forged["evaluation"]["receipts"][&j_lacks]["interpretation"] = json!("effective");
    forged["evaluation"]["receipts"][&j_lacks]["reasons"] = json!([]);
    assert!(
        EvaluatedState::restore_host_checkpoint(
            &serde_json::to_vec(&forged).unwrap(),
            "virtual-cp"
        )
        .is_err()
    );

    let mut forged_rcp: Value = serde_json::from_slice(&rcp_bytes).unwrap();
    forged_rcp["evaluation"]["receipts"][&j_lacks]["interpretation"] = json!("effective");
    forged_rcp["evaluation"]["receipts"][&j_lacks]["reasons"] = json!([]);
    assert!(
        EvaluatedState::restore_host_result_checkpoint(
            &serde_json::to_vec(&forged_rcp).unwrap(),
            "virtual-rcp",
            b.host_records(),
        )
        .is_err()
    );
}

#[test]
fn e6_register_continuity_clear_conflict_and_base_isolation() {
    let word = word_id(&json!({"language": "jbo", "spelling": "banli"})).unwrap();
    let mut b = Builder::new();
    let view = b.add(
        20,
        vec![],
        json!({"kind": "view.publish", "parents": []}),
        Some(view_body(1)),
    );
    let base = b.add(
        8,
        vec![],
        json!({"kind": "definition.publish", "word": word, "language": "en", "parents": [], "origin": "native"}),
        Some(banli_body()),
    );
    let base_bless = b.add(
        9,
        vec![],
        json!({"kind": "judgment.set", "target": base, "value": "bless"}),
        None,
    );
    let d_te = descriptor(&base, "te");
    let t_te = virtual_definition_id(&d_te).unwrap();
    let j_bless = b.add(
        1,
        vec![],
        json!({"kind": "judgment.set", "target": t_te, "value": "bless", "virtual": d_te}),
        None,
    );
    let transfer = b.add(
        1,
        vec![j_bless.clone()],
        json!({"kind": "identity.transfer", "successor": key(2)}),
        None,
    );
    let accept = b.add(
        2,
        vec![],
        json!({"kind": "identity.accept", "transfer": transfer}),
        None,
    );
    let j_clear = b.add(
        2,
        vec![accept],
        json!({"kind": "judgment.set", "target": t_te, "value": "clear", "virtual": d_te}),
        None,
    );

    // Concurrent bless and curse on (base, "se") by actor seed 3.
    let d_se = descriptor(&base, "se");
    let t_se = virtual_definition_id(&d_se).unwrap();
    let c_bless = b.add(
        3,
        vec![],
        json!({"kind": "judgment.set", "target": t_se, "value": "bless", "virtual": d_se}),
        None,
    );
    let c_curse = b.add(
        3,
        vec![],
        json!({"kind": "judgment.set", "target": t_se, "value": "curse", "virtual": d_se}),
        None,
    );

    let _ = (accept_unused(&j_bless), &base_bless);
    let result = evaluate(&b.input(&view));

    let actor_1 = &result.lifecycle.key_actor[&key(2)];
    assert_eq!(actor_1, &key(1));
    let reg_key = format!("{}|judgment|{}", key(1), t_te);
    let te_registers: Vec<_> = result
        .registers
        .keys()
        .filter(|k| k.contains(&t_te))
        .collect();
    assert_eq!(te_registers, vec![&reg_key]);
    assert_eq!(result.registers[&reg_key].heads, BTreeSet::from([j_clear]));
    assert!(!result.registers[&reg_key].conflicted);
    assert_eq!(result.judgments[&t_te][&key(1)], Judgment::Clear);

    let se_reg_key = format!("{}|judgment|{}", key(3), t_se);
    assert!(result.registers[&se_reg_key].conflicted);
    assert_eq!(
        result.registers[&se_reg_key].heads,
        BTreeSet::from([c_bless, c_curse])
    );
    assert_eq!(result.judgments[&t_se][&key(3)], Judgment::Conflicted);

    // Base definition's own register is unchanged.
    let base_reg_key = format!("{}|judgment|{}", key(9), base);
    assert_eq!(
        result.registers[&base_reg_key].heads,
        BTreeSet::from([base_bless])
    );
    assert_eq!(
        result.judgments[&base],
        BTreeMap::from([(key(9), Judgment::Bless)])
    );
}

fn accept_unused<T>(x: &T) -> &T {
    x
}

#[test]
fn e7_missing_body_snapshot_and_projection_retention_leave_base_unavailable() {
    let word = word_id(&json!({"language": "jbo", "spelling": "banli"})).unwrap();
    let mut b = Builder::new();
    let view = b.add(
        20,
        vec![],
        json!({"kind": "view.publish", "parents": []}),
        Some(view_body(1)),
    );
    let base_bytes = canonical_value(&banli_body()).unwrap();
    let base_ev = b.sign_raw(
        8,
        vec![],
        json!({"kind": "definition.publish", "word": word, "language": "en", "parents": [], "origin": "native"}),
        Some(base_bytes),
        true,
    );
    let d_te = descriptor(base_ev.id(), "te");
    let t_te = virtual_definition_id(&d_te).unwrap();
    let j_ev = b.sign_raw(
        1,
        vec![],
        json!({"kind": "judgment.set", "target": t_te, "value": "bless", "virtual": d_te}),
        None,
        false,
    );

    // Snapshot 1: body present -> base eligible/active, virtual judgment effective/blessed.
    let snap1 = evaluate(&b.input(&view));
    assert_eq!(
        snap1.publications[base_ev.id()].eligible,
        Eligibility::Eligible
    );
    assert_eq!(snap1.publications[base_ev.id()].status, Status::Active);
    assert!(snap1.publications[base_ev.id()].content_available);
    assert_eq!(snap1.judgments[&t_te][&key(1)], Judgment::Bless);

    // Snapshot 2: body missing in stored host records -> matches missing body evaluation.
    let host_record = |event: &VerifiedEnvelope, bytes: Option<&[u8]>| {
        let availability: BodyAvailability = inspect_host_stored_body(event.header(), bytes);
        HostVerifiedRecord::extract_with(event.id(), event.header(), availability, |_| ()).0
    };
    let row_view = host_record(&b.events[0], Some(b.bodies[&view].as_slice()));
    let row_base = host_record(&base_ev, None);
    let row_j = host_record(&j_ev, None);

    let opts = EvaluationOptions {
        selected_view: view.clone(),
        import_selections: BTreeMap::new(),
        overlay: None,
        limits: Limits::default(),
    };
    let mut prepared_rows = PreparedEvaluationInput::new(opts);
    prepared_rows.add_host_verified_record(row_view);
    prepared_rows.add_host_verified_record(row_base);
    prepared_rows.add_host_verified_record(row_j);
    let snap2_rows = prepared_rows.evaluate();

    let mut missing_input = b.input(&view);
    missing_input.bodies.remove(base_ev.id());
    let snap2_direct = evaluate(&missing_input);

    assert_eq!(snap2_rows, snap2_direct);
    assert!(!snap2_rows.publications[base_ev.id()].content_available);
    assert_eq!(
        snap2_rows.publications[base_ev.id()].eligible,
        Eligibility::Unknown
    );
    assert!(
        snap2_rows.publications[base_ev.id()]
            .reasons
            .contains("body_unavailable")
    );
}
