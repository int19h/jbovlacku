//! A rafsi pair keeps its score when a claim of another word names the same
//! assignment, and an import the view does not select changes no score.
use jvc_core::{
    Header, body_descriptor, canonical_value, identity_from_seed, sign_header, verify_envelope,
};
use serde_json::{Value, json};

fn event(seed: u8, nonce: u64, action: Value, body: Option<Value>) -> (String, Option<String>) {
    let body = body.map(|v| canonical_value(&v).unwrap());
    let signed = sign_header(
        &[seed; 32],
        Header {
            version: 1,
            issuer: identity_from_seed(&[seed; 32]),
            previous: Vec::new(),
            nonce: format!("{nonce:032x}"),
            action,
            content: body.as_deref().map(|b| body_descriptor(b).unwrap()),
        },
    )
    .unwrap();
    let envelope = verify_envelope(&signed.canonical_envelope().unwrap()).unwrap();
    (
        String::from_utf8(envelope.canonical_envelope().unwrap()).unwrap(),
        body.map(|b| String::from_utf8(b).unwrap()),
    )
}

fn input(rows: &[(String, Option<String>)], view: &str) -> Vec<u8> {
    let mut events = Vec::new();
    let mut bodies = serde_json::Map::new();
    for (envelope, body) in rows {
        let id = serde_json::from_str::<Value>(envelope).unwrap()["id"]
            .as_str()
            .unwrap()
            .to_owned();
        events.push(envelope.clone());
        if let Some(body) = body {
            bodies.insert(id, Value::String(body.clone()));
        }
    }
    serde_json::to_vec(&json!({
        "events": events,
        "bodies": bodies,
        "selected_view": view,
        "import_selections": {},
    }))
    .unwrap()
}

fn fixture() -> (Value, Value, Value, String, String, String, String) {
    let def_template: Value = serde_json::from_str(include_str!(
        "../../jvc-core/tests/fixtures/definition.json"
    ))
    .unwrap();
    let wa = json!({"language":"jbo","spelling":"bababa"});
    let wb = json!({"language":"jbo","spelling":"babada"});
    let aid = jvc_core::word_id(&wa).unwrap();
    let bid = jvc_core::word_id(&wb).unwrap();
    let pair_a = jvc_core::rafsi_pair_id(&aid, "bab").unwrap();
    let body_a = json!({"word":wa.clone(),"rafsi":"bab","rationale":[["fixture"]],"sources":[],"legacy":null});
    let mut d_body = def_template;
    d_body["word"] = wa.clone();
    (wa, wb, body_a, aid, bid, pair_a, d_body.to_string())
}

#[test]
fn cross_word_claim_does_not_remove_a_pair_score_in_either_id_order() {
    let (_wa, wb, body_a, aid, bid, pair_a, d_body) = fixture();
    let d_body: Value = serde_json::from_str(&d_body).unwrap();
    let body_b =
        json!({"word":wb,"rafsi":"bab","rationale":[["fixture"]],"sources":[],"legacy":null});
    let (view, view_body) = event(
        3,
        1,
        json!({"kind":"view.publish","parents":[]}),
        Some(json!({
            "name":"no imports","description":[],"roots":[],
            "rafsi_threshold":{"numerator":1,"denominator":1},
            "H":{"numerator":3,"denominator":1},"alpha":{"numerator":1,"denominator":2},
            "excluded":[],"calculation":"simple-routes-bounds-v1","work":10000,
            "import_sets":[],"account_witnesses":[],"account_authority":false,"notes":[]
        })),
    );
    let view_id = serde_json::from_str::<Value>(&view).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let (a_def, a_def_b) = event(
        15,
        100,
        json!({"kind":"definition.publish","word":aid,"language":"en","parents":[],"origin":"native"}),
        Some(d_body),
    );
    let (a_claim, a_claim_b) = event(
        13,
        10,
        json!({"kind":"rafsi.publish","word":aid,"assignment":pair_a,"origin":"native"}),
        Some(body_a),
    );
    let a_id = serde_json::from_str::<Value>(&a_claim).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    for a_before_b in [true, false] {
        // Find a cross-word claim whose ID sorts on the requested side of A's.
        let (b_claim, b_claim_b) = (1u64..=400)
            .map(|n| {
                event(
                    14,
                    n,
                    json!({"kind":"rafsi.publish","word":bid,"assignment":pair_a,"origin":"native"}),
                    Some(body_b.clone()),
                )
            })
            .find(|(envelope, _)| {
                let id = serde_json::from_str::<Value>(envelope).unwrap()["id"]
                    .as_str()
                    .unwrap()
                    .to_owned();
                if a_before_b { a_id < id } else { a_id > id }
            })
            .unwrap();
        let bytes = input(
            &[
                (view.clone(), view_body.clone()),
                (a_def.clone(), a_def_b.clone()),
                (a_claim.clone(), a_claim_b.clone()),
                (b_claim, b_claim_b),
            ],
            &view_id,
        );
        let ranking = jvc_runtime::rank_word_bytes(&bytes, &aid).unwrap();
        let scores = ranking["scores"].as_array().unwrap();
        assert!(
            scores.iter().any(|s| s["target"] == pair_a),
            "a_before_b={a_before_b}: pair lost its score: {ranking}"
        );
        let unavailable = ranking["unavailable_scores"].as_array().unwrap();
        assert!(
            !unavailable.iter().any(|t| t == &pair_a),
            "a_before_b={a_before_b}: pair became unavailable: {ranking}"
        );
    }
}

#[test]
fn cross_word_claim_does_not_remove_a_pair_float_score() {
    use jvc_runtime::{
        EvaluationSession, RankingPreparationLimits, RankingPreparationPolicy, WordResultPolicy,
        WordResultRequest,
    };
    let (_wa, wb, body_a, aid, bid, pair_a, d_body) = fixture();
    let d_body: Value = serde_json::from_str(&d_body).unwrap();
    let body_b =
        json!({"word":wb,"rafsi":"bab","rationale":[["fixture"]],"sources":[],"legacy":null});
    let (view, view_body) = event(
        3,
        1,
        json!({"kind":"view.publish","parents":[]}),
        Some(json!({
            "name":"float","description":[],
            "roots":[{"identity":identity_from_seed(&[13;32]),"q":{"numerator":1,"denominator":1}}],
            "rafsi_threshold":{"numerator":1,"denominator":1},
            "H":{"numerator":3,"denominator":1},"alpha":{"numerator":1,"denominator":2},
            "excluded":[],"calculation":"simple-routes-shun-f64-v1","work":100000,
            "import_sets":[],"account_witnesses":[],"account_authority":false,"notes":[]
        })),
    );
    let view_id = serde_json::from_str::<Value>(&view).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let (a_def, a_def_b) = event(
        15,
        100,
        json!({"kind":"definition.publish","word":aid,"language":"en","parents":[],"origin":"native"}),
        Some(d_body),
    );
    let (a_claim, a_claim_b) = event(
        13,
        10,
        json!({"kind":"rafsi.publish","word":aid,"assignment":pair_a,"origin":"native"}),
        Some(body_a),
    );
    // A cross-word claim whose ID sorts before A's claim.
    let (b_claim, b_claim_b) = event(
        14,
        1,
        json!({"kind":"rafsi.publish","word":bid,"assignment":pair_a,"origin":"native"}),
        Some(body_b),
    );
    let bytes = input(
        &[
            (view, view_body),
            (a_def, a_def_b),
            (a_claim, a_claim_b),
            (b_claim, b_claim_b),
        ],
        &view_id,
    );
    let session = EvaluationSession::new(&bytes).unwrap();
    let descriptor = session
        .ranking_descriptor_native(&RankingPreparationPolicy {
            core_binding: format!("sha256:{}", "a".repeat(64)),
            limits: RankingPreparationLimits::default(),
        })
        .unwrap();
    let summary = session
        .prepare_ranking_native(&jvc_runtime::RankingPreparationRequest {
            owner_session: descriptor.owner_session.clone(),
            descriptor_binding: descriptor.binding.clone(),
            word: aid.clone(),
            groups: Vec::new(),
        })
        .unwrap();
    let request = WordResultRequest {
        owner_session: descriptor.owner_session,
        descriptor_binding: descriptor.binding,
        preparation_id: summary.preparation_id,
        policy: WordResultPolicy::default(),
    };
    let start = session.start_word_results_native(&request).unwrap();
    let token = start["token"].as_str().unwrap();
    let result = loop {
        let p = session.step_word_results_native(token, 10000).unwrap();
        if p["phase"] != "running" {
            let bytes = session.take_word_result_native(token).unwrap();
            break serde_json::from_slice::<Value>(&bytes).unwrap();
        }
    };
    let scores = result["scores"].as_array().unwrap();
    assert!(
        scores.iter().any(|s| s["target"] == pair_a),
        "float: pair lost its score: {result}"
    );
    let unavailable = result["unavailable_scores"].as_array().unwrap();
    assert!(
        !unavailable.iter().any(|t| t == &pair_a),
        "float: pair became unavailable: {result}"
    );
}
