#[test]
fn malformed_overlay_is_unavailable_without_a_panic() {
    let result = jvc_runtime::evaluate_bytes(include_bytes!("invalid-overlay.json")).unwrap();
    assert_eq!(result["available"], false);
    assert!(
        result["reasons"]
            .as_array()
            .unwrap()
            .iter()
            .any(|reason| reason == "invalid_overlay")
    );
}

use jvc_core::{
    Header, body_descriptor, canonical_value, identity_from_seed, sign_header, validate_body,
    word_id,
};
use serde_json::{Value, json};
use std::collections::BTreeMap;

#[test]
fn signed_float_profile_is_valid_but_exact_ranking_stays_unsupported() {
    let mut fixture = Fixture::new();
    fixture.definition("en");
    fixture.view(jvc_rank::approximate::ALGORITHM, &[1], 1000);
    let evaluation = jvc_runtime::evaluate_bytes(&fixture.bytes()).unwrap();
    assert_eq!(evaluation["available"], true);
    assert_eq!(
        evaluation["policy"]["calculation"],
        jvc_rank::approximate::ALGORITHM
    );
    let error = jvc_runtime::rank_word_bytes(&fixture.bytes(), &fixture.word).unwrap_err();
    assert_eq!(error.code, "unsupported_calculation");
    assert!(jvc_rank::Profile::from_name(jvc_rank::approximate::ALGORITHM).is_none());
}

fn key(seed: u8) -> String {
    identity_from_seed(&[seed; 32])
}
struct Fixture {
    events: Vec<String>,
    bodies: BTreeMap<String, String>,
    word: String,
    nonce: u64,
    selected_view: String,
    overlay: Option<Value>,
    limits: jvc_state::Limits,
}

#[test]
fn site_overlay_digest_identifies_null_instead_of_an_empty_overlay() {
    let mut fixture = Fixture::new();
    let definition = fixture.definition("en");
    fixture.bless(1, &definition);
    fixture.view("simple-routes-bounds-v1", &[1], 1000);
    let site = fixture.rank("null-overlay");
    assert_eq!(
        site["calculation"]["overlay"],
        jvc_core::hash_id("sha256:", b"", b"null")
    );
    let overlay = json!({"version":1,"base_view":fixture.selected_view,"root_changes":[],"trust":[],"blocked":[],"work":null});
    fixture.overlay = Some(overlay.clone());
    let personal = fixture.rank("explicit-empty-overlay");
    assert_eq!(personal["scores"], site["scores"]);
    assert_eq!(
        personal["calculation"]["overlay"],
        jvc_core::hash_id("sha256:", b"", &canonical_value(&overlay).unwrap())
    );
    assert_ne!(
        personal["calculation"]["overlay"],
        site["calculation"]["overlay"]
    );
}
impl Fixture {
    fn new() -> Self {
        Self {
            events: Vec::new(),
            bodies: BTreeMap::new(),
            word: word_id(&json!({"language":"jbo","spelling":"banli"})).unwrap(),
            nonce: 0,
            selected_view: String::new(),
            overlay: None,
            limits: jvc_state::Limits::default(),
        }
    }
    fn event(&mut self, seed: u8, action: Value, body: Option<Value>) -> String {
        self.event_after(seed, Vec::new(), action, body)
    }
    fn event_after(
        &mut self,
        seed: u8,
        mut previous: Vec<String>,
        action: Value,
        body: Option<Value>,
    ) -> String {
        self.nonce += 1;
        let bytes = body.as_ref().map(|body| canonical_value(body).unwrap());
        previous.sort();
        previous.dedup();
        let header = Header {
            version: 1,
            issuer: key(seed),
            previous,
            nonce: format!("{:032x}", self.nonce),
            action,
            content: bytes.as_ref().map(|bytes| body_descriptor(bytes).unwrap()),
        };
        if let Some(body) = &body {
            validate_body(&header, body).unwrap();
        }
        let event = sign_header(&[seed; 32], header).unwrap();
        let id = event.id().to_owned();
        self.events
            .push(String::from_utf8(event.canonical_envelope().unwrap()).unwrap());
        if let Some(bytes) = bytes {
            self.bodies
                .insert(id.clone(), String::from_utf8(bytes).unwrap());
        }
        id
    }
    fn definition(&mut self, language: &str) -> String {
        self.definition_after(9, Vec::new(), language)
    }
    fn definition_after(&mut self, seed: u8, previous: Vec<String>, language: &str) -> String {
        let mut body: Value = serde_json::from_str(include_str!(
            "../../jvc-core/tests/fixtures/definition.json"
        ))
        .unwrap();
        body["language"] = json!(language);
        self.event_after(seed, previous, json!({"kind":"definition.publish","word":self.word,"language":language,"parents":[],"origin":"native"}), Some(body))
    }
    fn trust(&mut self, from: u8, to: u8, value: &str, language: &str) {
        self.event(from, json!({"kind":"trust.set","subject":key(to),"scope":{"kind":"definition","word":"*","language":language},"value":value}), None);
    }
    fn bless(&mut self, seed: u8, target: &str) {
        self.event(
            seed,
            json!({"kind":"judgment.set","target":target,"value":"bless"}),
            None,
        );
    }
    fn view(&mut self, profile: &str, roots: &[u8], work: u64) -> String {
        self.view_with_exclusions(profile, roots, &[], work)
    }
    fn view_with_exclusions(
        &mut self,
        profile: &str,
        roots: &[u8],
        excluded: &[u8],
        work: u64,
    ) -> String {
        let mut roots: Vec<_> = roots
            .iter()
            .map(|seed| json!({"identity":key(*seed),"q":{"numerator":1,"denominator":1}}))
            .collect();
        roots.sort_by_key(|root| root["identity"].as_str().unwrap().to_owned());
        let parent = self.selected_view.clone();
        let parents: Vec<_> = if parent.is_empty() {
            Vec::new()
        } else {
            vec![parent]
        };
        let mut excluded: Vec<_> = excluded
            .iter()
            .map(|seed| json!({"identity":key(*seed),"evidence":[]}))
            .collect();
        excluded.sort_by_key(|item| item["identity"].as_str().unwrap().to_owned());
        let id = self.event(20, json!({"kind":"view.publish","parents":parents}), Some(json!({"name":"fixture","description":[],"roots":roots,"rafsi_threshold":{"numerator":1,"denominator":1},"H":{"numerator":3,"denominator":1},"alpha":{"numerator":1,"denominator":2},"excluded":excluded,"calculation":profile,"work":work,"import_sets":[],"account_witnesses":[],"account_authority":false,"notes":[]})));
        self.selected_view = id.clone();
        id
    }
    fn bytes(&self) -> Vec<u8> {
        canonical_value(&json!({"events":self.events,"bodies":self.bodies,"selected_view":self.selected_view,"import_selections":{},"overlay":self.overlay,"limits":self.limits})).unwrap()
    }
    fn expected_state_output(&self) -> Value {
        let state = jvc_state::EvaluatedState::from_input(&jvc_state::EvaluationInput {
            events: self
                .events
                .iter()
                .map(|e| jvc_core::verify_envelope(e.as_bytes()).unwrap())
                .collect(),
            bodies: self
                .bodies
                .iter()
                .map(|(k, v)| (k.clone(), v.as_bytes().to_vec()))
                .collect(),
            selected_view: self.selected_view.clone(),
            overlay: self.overlay.clone(),
            import_selections: BTreeMap::new(),
            limits: self.limits.clone(),
        });
        let evaluation = state.evaluation();
        let mut saved: Value =
            serde_json::from_slice(&state.checkpoint("oracle").unwrap()).unwrap();
        let mut value = saved["evaluation"].take();
        value["state_export_version"] = json!(jvc_state::STATE_EXPORT_VERSION);
        for publication in value["publications"].as_object_mut().unwrap().values_mut() {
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
        value["publication_statuses"] = json!(
            evaluation
                .publications
                .keys()
                .filter_map(
                    |id| jvc_state::publication_status(evaluation, id).map(|status| (id, status))
                )
                .collect::<BTreeMap<_, _>>()
        );
        value["account_controls"] = json!(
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
        value
    }
    fn rank(&self, name: &str) -> Value {
        let bytes = self.bytes();
        let result = jvc_runtime::rank_word_bytes(&bytes, &self.word).unwrap();
        let session = jvc_runtime::EvaluationSession::new(&bytes).unwrap();
        let streamed = self.streamed_session();
        assert_eq!(
            serde_json::from_str::<Value>(&session.state().unwrap()).unwrap(),
            self.expected_state_output()
        );
        assert_eq!(streamed.state().unwrap(), session.state().unwrap());
        assert_eq!(
            streamed.rank(&self.word).unwrap(),
            session.rank(&self.word).unwrap()
        );
        assert_eq!(
            streamed.rank_with_reviewers(&self.word, 16).unwrap(),
            session.rank_with_reviewers(&self.word, 16).unwrap()
        );
        let details: Value =
            serde_json::from_str(&session.rank_with_reviewers(&self.word, 16).unwrap()).unwrap();
        if let Ok(directory) = std::env::var("JVC_SHUN_PARITY_DIR") {
            std::fs::create_dir_all(&directory).unwrap();
            let path = std::path::Path::new(&directory).join(format!("{name}.json"));
            let expected_state: Value = serde_json::from_str(&session.state().unwrap()).unwrap();
            std::fs::write(path, serde_json::to_vec(&json!({"input":String::from_utf8(bytes).unwrap(),"word":self.word,"expected":result,"reviewers":details,"expected_state":expected_state})).unwrap()).unwrap();
        }
        result
    }
    fn reviewers(&self) -> Value {
        let session = jvc_runtime::EvaluationSession::new(&self.bytes()).unwrap();
        serde_json::from_str(&session.rank_with_reviewers(&self.word, 16).unwrap()).unwrap()
    }
    fn streamed_session(&self) -> jvc_runtime::EvaluationSession {
        let options = canonical_value(&json!({"selected_view":self.selected_view,"import_selections":{},"overlay":self.overlay,"limits":self.limits})).unwrap();
        let mut builder = jvc_runtime::EvaluationSessionBuilder::new(&options).unwrap();
        let mut trusted = jvc_runtime::EvaluationSessionBuilder::new(&options).unwrap();
        let mut records = Vec::new();
        for envelope in &self.events {
            let event = jvc_core::verify_envelope(envelope.as_bytes()).unwrap();
            let body = self
                .bodies
                .get(event.id())
                .map(|body| body.as_bytes().to_vec());
            builder
                .add_record(envelope.as_bytes(), body.clone())
                .unwrap();
            let compact =
                jvc_runtime::extract_host_record_bytes(envelope.as_bytes(), body.as_deref())
                    .unwrap();
            trusted.add_host_verified_record(&compact).unwrap();
            records.push(serde_json::from_slice::<Value>(&compact).unwrap());
        }
        let expected = builder.finish();
        let session = trusted.finish();
        assert_eq!(session.state().unwrap(), expected.state().unwrap());
        assert_eq!(
            session.rank(&self.word).unwrap(),
            expected.rank(&self.word).unwrap()
        );
        let checkpoint = session.result_checkpoint("private-results").unwrap();
        let value: Value = serde_json::from_slice(&checkpoint).unwrap();
        assert!(value.get("nodes").is_none());
        let restored = jvc_runtime::EvaluationSession::restore_host_result_checkpoint(
            &checkpoint,
            "private-results",
            &serde_json::to_vec(&records).unwrap(),
        )
        .unwrap();
        assert_eq!(restored.state().unwrap(), expected.state().unwrap());
        session
    }
}
fn score<'a>(result: &'a Value, target: &str) -> &'a Value {
    result["scores"]
        .as_array()
        .unwrap()
        .iter()
        .find(|score| score["target"] == target)
        .unwrap()
}
fn exact_net(result: &Value, target: &str, n: &str, d: &str) {
    let score = score(result, target);
    assert_eq!(score["net"][0], json!({"numerator":n,"denominator":d}));
    assert_eq!(score["net"][1], score["net"][0]);
}

#[test]
fn ranking_uses_effective_definition_targets_in_server_and_personal_modes() {
    let mut f = Fixture::new();
    let visible = f.definition("en");
    f.bless(1, &visible);
    f.view("simple-routes-bounds-v1", &[1], 1000);
    let hidden = f.definition_after(6, Vec::new(), "fr");
    let transfer = f.event(
        6,
        json!({"kind":"identity.transfer","successor":key(10)}),
        None,
    );
    let after = f.definition_after(6, vec![transfer], "fr");
    let pending = f.definition_after(7, vec![format!("jve1:{}", "f".repeat(64))], "fr");
    let unavailable = f.definition_after(8, Vec::new(), "fr");
    f.bodies.remove(&unavailable);
    for id in [&hidden, &after, &pending, &unavailable] {
        f.bless(1, id);
    }
    for personal in [false, true] {
        f.overlay = personal.then(|| json!({"version":1,"base_view":f.selected_view,"root_changes":[],"trust":[],"blocked":[],"work":null}));
        let result = f.rank(if personal {
            "effective-targets-personal"
        } else {
            "effective-targets-server"
        });
        assert_eq!(result["layers"], json!([[visible]]));
        assert_eq!(result["scores"].as_array().unwrap().len(), 1);
        assert_eq!(result["scores"][0]["target"], visible);
        assert_eq!(result["unavailable_scores"], json!([]));
        exact_net(&result, &visible, "1", "1");
    }
}

#[test]
fn inert_definition_targets_do_not_consume_comparison_limits_or_context_work() {
    let mut f = Fixture::new();
    let visible = f.definition("en");
    f.trust(1, 2, "heed", "en");
    f.trust(1, 3, "heed", "fr");
    f.bless(2, &visible);
    f.view("simple-routes-bounds-v1", &[1], 1000);
    let baseline = f.rank("effective-target-budget-baseline");
    // These signed targets exceed one million candidate pairs if the rank includes them.
    for _ in 0..1415 {
        f.definition("fr");
    }
    f.event_after(
        9,
        vec![visible.clone()],
        json!({"kind":"identity.transfer","successor":key(10)}),
        None,
    );
    for personal in [false, true] {
        f.overlay = personal.then(|| json!({"version":1,"base_view":f.selected_view,"root_changes":[],"trust":[],"blocked":[],"work":null}));
        let result = f.rank(if personal {
            "effective-target-budget-personal"
        } else {
            "effective-target-budget-server"
        });
        assert_eq!(result["layers"], json!([[visible]]));
        assert_eq!(result["scores"], baseline["scores"]);
        assert_eq!(
            result["calculation"]["completed"],
            baseline["calculation"]["completed"]
        );
        assert_eq!(result["unavailable_scores"], json!([]));
    }
}

#[test]
fn signed_views_select_old_and_new_routing_without_reinterpretation() {
    let mut f = Fixture::new();
    let target = f.definition("en");
    for (from, to) in [(1, 2), (2, 3), (3, 4)] {
        f.trust(from, to, "heed", "*");
    }
    f.trust(2, 4, "shun", "*");
    f.bless(4, &target);
    let old = f.view("simple-routes-bounds-v1", &[1], 1000);
    exact_net(&f.rank("chain-old"), &target, "3", "4");
    let new = f.view("simple-routes-shun-v1", &[1], 1000);
    let result = f.rank("chain-new");
    exact_net(&result, &target, "0", "1");
    assert_eq!(result["calculation"]["algorithm"], "simple-routes-shun-v1");
    assert_eq!(result["calculation"]["exact"], true);
    let details = f.reviewers();
    let target_details = score(&details, &target);
    assert_eq!(target_details["direct_reviewers"], 1);
    assert_eq!(target_details["reviewers"][0]["identity"], key(4));
    assert_eq!(target_details["reviewers"][0]["blocked"], false);
    assert_eq!(target_details["reviewers"][0]["incoming_count"], 1);
    assert_eq!(
        target_details["reviewers"][0]["weight"][0]["numerator"],
        "0"
    );
    f.selected_view = old;
    let result = f.rank("old-view-after-new-publication");
    exact_net(&result, &target, "3", "4");
    assert_eq!(
        result["calculation"]["algorithm"],
        "simple-routes-bounds-v1"
    );
    f.selected_view = new;
    f.view("simple-routes-shun-v1", &[1], 2);
    let partial = f.rank("chain-new-partial");
    assert_eq!(partial["calculation"]["exact"], false);
    assert_eq!(score(&partial, &target)["net"][0]["numerator"], "0");
    assert_ne!(score(&partial, &target)["net"][1]["numerator"], "0");
}

#[test]
fn equal_positive_graphs_different_language_refusals_do_not_reuse_weights() {
    let mut f = Fixture::new();
    let en = f.definition("en");
    let fr = f.definition("fr");
    for (from, to) in [(1, 2), (2, 3), (3, 4)] {
        f.trust(from, to, "heed", "*");
    }
    f.trust(2, 4, "shun", "en");
    f.bless(4, &en);
    f.bless(4, &fr);
    f.view("simple-routes-shun-v1", &[1], 1000);
    let result = f.rank("scoped-refusals");
    exact_net(&result, &en, "0", "1");
    exact_net(&result, &fr, "3", "4");
    assert_eq!(result["calculation"]["completed"], 6);
    f.view("simple-routes-bounds-v1", &[1], 1000);
    let result = f.rank("scoped-refusals-old");
    exact_net(&result, &en, "3", "4");
    exact_net(&result, &fr, "3", "4");
    assert_eq!(result["calculation"]["completed"], 3);
}

#[test]
fn diamond_continuation_and_independent_root_have_nonzero_scores() {
    let mut f = Fixture::new();
    let target = f.definition("en");
    for (from, to) in [(1, 2), (1, 6), (2, 3), (3, 4), (6, 4), (4, 5)] {
        f.trust(from, to, "heed", "*");
    }
    f.trust(2, 4, "shun", "*");
    f.bless(5, &target);
    for (profile, n, d) in [
        ("simple-routes-bounds-v1", "9", "16"),
        ("simple-routes-shun-v1", "3", "8"),
    ] {
        f.view(profile, &[1], 1000);
        exact_net(&f.rank(&format!("diamond-{profile}")), &target, n, d);
    }
    // X's own starting route supplies C independently of A's refused route.
    f.view("simple-routes-shun-v1", &[1, 6], 1000);
    exact_net(&f.rank("independent-root"), &target, "15", "8");
}

#[test]
fn shared_weights_keep_each_contexts_own_judgments() {
    let mut f = Fixture::new();
    let en = f.definition("en");
    let fr = f.definition("fr");
    f.trust(1, 2, "heed", "*");
    f.bless(2, &en);
    f.bless(2, &fr);
    for profile in ["simple-routes-bounds-v1", "simple-routes-shun-v1"] {
        f.view(profile, &[1], 1000);
        let result = f.rank(&format!("shared-weights-{profile}"));
        exact_net(&result, &en, "3", "1");
        exact_net(&result, &fr, "3", "1");
        assert_eq!(result["calculation"]["completed"], 1);
    }
}

#[test]
fn unknown_view_profile_never_falls_back_to_invented_scores() {
    let mut f = Fixture::new();
    let target = f.definition("en");
    f.bless(1, &target);
    f.view("simple-routes-bounds-v1", &[1], 1000);
    let mut body: Value = serde_json::from_str(&f.bodies[&f.selected_view]).unwrap();
    body["calculation"] = json!("unsupported-profile");
    let bytes = canonical_value(&body).unwrap();
    let header = Header {
        version: 1,
        issuer: key(20),
        previous: vec![],
        nonce: "ff".repeat(16),
        action: json!({"kind":"view.publish","parents":[]}),
        content: Some(body_descriptor(&bytes).unwrap()),
    };
    assert!(validate_body(&header, &body).is_err());
    let event = sign_header(&[20; 32], header).unwrap();
    f.selected_view = event.id().to_owned();
    f.events
        .push(String::from_utf8(event.canonical_envelope().unwrap()).unwrap());
    f.bodies
        .insert(f.selected_view.clone(), String::from_utf8(bytes).unwrap());
    let result = f.rank("unsupported-profile");
    assert!(result["calculation"].is_null());
    assert!(result["scores"].as_array().unwrap().is_empty());
    assert_eq!(result["unavailable_scores"], json!([target]));
}

#[test]
fn old_profile_keeps_shared_weight_grouping_work_and_correlated_comparisons() {
    let mut f = Fixture::new();
    let en = f.definition("en");
    let fr = f.definition("fr");
    for (from, to) in [(1, 2), (1, 4), (2, 3), (3, 4)] {
        f.trust(from, to, "heed", "*");
    }
    f.bless(1, &en);
    f.bless(4, &en);
    f.bless(4, &fr);
    f.view("simple-routes-bounds-v1", &[1], 1);
    let baseline = f.rank("legacy-partial-before-refusal");
    assert_eq!(baseline["calculation"]["completed"], 0);
    assert_eq!(baseline["calculation"]["exact"], false);
    assert_eq!(baseline["layers"], json!([[en], [fr]]));
    let a = score(&baseline, &en);
    let b = score(&baseline, &fr);
    // Separate score intervals overlap. Shared actor uncertainty must cancel.
    assert_eq!(a["net"][0]["numerator"], "1");
    assert!(
        b["net"][1]["numerator"]
            .as_str()
            .unwrap()
            .parse::<u128>()
            .unwrap()
            > b["net"][1]["denominator"]
                .as_str()
                .unwrap()
                .parse::<u128>()
                .unwrap()
    );
    f.trust(2, 4, "shun", "en");
    let old = f.rank("legacy-partial-with-refusal");
    assert_eq!(old, baseline);
    let details = f.reviewers();
    assert_eq!(score(&details, &en)["direct_reviewers"], 2);
    assert_eq!(score(&details, &fr)["direct_reviewers"], 1);
    f.view("simple-routes-shun-v1", &[1], 1);
    let new = f.rank("new-partial-distinct-refusals");
    let mut unresolved = vec![en, fr];
    unresolved.sort();
    assert_eq!(new["layers"], json!([unresolved]));
}

fn local_overlay(f: &Fixture, issuer: Option<u8>, trust: Value, mut blocked: Value) -> Value {
    blocked
        .as_array_mut()
        .unwrap()
        .sort_by_key(|entry| canonical_value(entry).unwrap());
    json!({"version":2,"base_view":f.selected_view,"root_changes":[],"trust":trust,"blocked":blocked,"work":null,"public_shun_issuer":issuer.map(key)})
}
fn reviewer<'a>(result: &'a Value, target: &str, identity: &str) -> &'a Value {
    score(result, target)["reviewers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|reviewer| reviewer["identity"] == identity)
        .unwrap()
}
fn reasons(result: &Value, target: &str, identity: &str, public: bool, private: bool) {
    let reviewer = reviewer(result, target, identity);
    for (field, expected) in [("public_shun_block", public), ("private_block", private)] {
        if expected {
            assert_eq!(reviewer[field], true);
        } else {
            assert!(!reviewer.as_object().unwrap().contains_key(field));
        }
    }
}

#[test]
fn personal_shun_blocks_follow_public_scopes_for_languages_and_rafsi_in_both_profiles() {
    for profile in ["simple-routes-bounds-v1", "simple-routes-shun-v1"] {
        let mut f = Fixture::new();
        let en = f.definition("en");
        let fr = f.definition("fr");
        let pair = jvc_core::rafsi_pair_id(&f.word, "ban").unwrap();
        f.event(9,json!({"kind":"rafsi.publish","word":f.word,"assignment":pair,"origin":"native"}),Some(json!({"word":{"language":"jbo","spelling":"banli"},"rafsi":"ban","rationale":[],"sources":[],"legacy":null})));
        for target in [&en, &fr, &pair] {
            f.bless(4, target);
        }
        let broad = f.event(1,json!({"kind":"trust.set","subject":key(4),"scope":{"kind":"*","word":"*","language":"*"},"value":"shun"}),None);
        f.event_after(1,vec![broad],json!({"kind":"trust.set","subject":key(4),"scope":{"kind":"definition","word":"*","language":"en"},"value":"heed"}),None);
        f.event(6,json!({"kind":"trust.set","subject":key(4),"scope":{"kind":"*","word":"*","language":"*"},"value":"heed"}),None);
        f.view(profile, &[1, 6], 1000);
        f.overlay = Some(local_overlay(&f, Some(1), json!([]), json!([])));
        let result = f.rank(&format!("personal-scope-{profile}"));
        exact_net(&result, &en, "6", "1");
        exact_net(&result, &fr, "0", "1");
        exact_net(&result, &pair, "0", "1");
        let details = f.reviewers();
        reasons(&details, &en, &key(4), false, false);
        reasons(&details, &fr, &key(4), true, false);
        reasons(&details, &pair, &key(4), true, false);
        assert_eq!(reviewer(&details, &fr, &key(4))["blocked"], true);
        assert_eq!(result["calculation"]["algorithm"], profile);
        f.overlay = Some(local_overlay(
            &f,
            None,
            json!([]),
            json!([{"identity":key(4),"scope":{"kind":"rafsi","word":f.word,"language":"*"}}]),
        ));
        let result = f.rank(&format!("personal-private-rafsi-{profile}"));
        exact_net(&result, &en, "6", "1");
        exact_net(&result, &fr, "3", "1");
        exact_net(&result, &pair, "0", "1");
        let details = f.reviewers();
        reasons(&details, &en, &key(4), false, false);
        reasons(&details, &fr, &key(4), false, false);
        reasons(&details, &pair, &key(4), false, true);
    }
}

#[test]
fn personal_shun_conflicts_private_replacement_and_explicit_blocks_remain_distinct() {
    for (index, values) in [vec!["heed", "shun"], vec!["heed", "clear"]]
        .iter()
        .enumerate()
    {
        let mut f = Fixture::new();
        let target = f.definition("en");
        f.bless(4, &target);
        for value in values {
            f.trust(1, 4, value, "*");
        }
        f.trust(6, 4, "heed", "*");
        f.view("simple-routes-bounds-v1", &[1, 6], 1000);
        f.overlay = Some(local_overlay(&f, Some(1), json!([]), json!([])));
        let result = f.rank(&format!("personal-conflict-{index}"));
        exact_net(
            &result,
            &target,
            if values.contains(&"shun") { "0" } else { "3" },
            "1",
        );
        reasons(
            &f.reviewers(),
            &target,
            &key(4),
            values.contains(&"shun"),
            false,
        );
    }
    let mut f = Fixture::new();
    let target = f.definition("en");
    f.bless(4, &target);
    f.trust(1, 4, "shun", "*");
    f.trust(6, 4, "heed", "*");
    f.view("simple-routes-shun-v1", &[1, 6], 1000);
    let scope = json!({"kind":"definition","word":"*","language":"*"});
    for value in ["heed", "clear", "shun"] {
        f.overlay = Some(local_overlay(
            &f,
            Some(1),
            json!([{"issuer":key(1),"subject":key(4),"scope":scope,"value":value,"weight":null}]),
            json!([]),
        ));
        let result = f.rank(&format!("personal-private-{value}"));
        exact_net(&result, &target, "0", "1");
        reasons(&f.reviewers(), &target, &key(4), true, false);
    }
    f.overlay = Some(local_overlay(
        &f,
        Some(1),
        json!([]),
        json!([{"identity":key(4),"scope":scope}]),
    ));
    exact_net(&f.rank("personal-both-reasons"), &target, "0", "1");
    reasons(&f.reviewers(), &target, &key(4), true, true);
}

#[test]
fn personal_shun_reason_metadata_stays_fresh_when_old_profile_weights_are_reused() {
    let mut f = Fixture::new();
    let en = f.definition("en");
    let fr = f.definition("fr");
    let de = f.definition("de");
    for target in [&en, &fr, &de] {
        f.bless(4, target);
    }
    f.trust(1, 4, "shun", "en");
    f.trust(6, 4, "heed", "*");
    f.trust(6, 8, "heed", "*");
    f.view_with_exclusions("simple-routes-bounds-v1", &[1, 6], &[4], 1000);
    f.overlay = Some(local_overlay(
        &f,
        Some(1),
        json!([]),
        json!([{"identity":key(4),"scope":{"kind":"definition","word":"*","language":"fr"}}]),
    ));
    let result = f.rank("personal-reason-cache");
    assert_eq!(result["calculation"]["completed"], 1);
    let details = f.reviewers();
    reasons(&details, &en, &key(4), true, false);
    reasons(&details, &fr, &key(4), false, true);
    reasons(&details, &de, &key(4), false, false);
    for target in [&en, &fr, &de] {
        assert_eq!(reviewer(&details, target, &key(4))["blocked"], true);
    }
}

#[test]
fn personal_shun_versions_null_issuer_and_identity_digests_keep_response_contracts() {
    let mut f = Fixture::new();
    let target = f.definition("en");
    f.bless(4, &target);
    f.trust(1, 4, "shun", "*");
    f.trust(6, 4, "heed", "*");
    f.view("simple-routes-shun-v1", &[1, 6], 1000);
    let site = f.rank("personal-null-site");
    exact_net(&site, &target, "3", "1");
    let site_details = f.reviewers();
    reasons(&site_details, &target, &key(4), false, false);
    let version2 = local_overlay(&f, None, json!([]), json!([]));
    let mut version1 = version2.clone();
    version1["version"] = json!(1);
    version1
        .as_object_mut()
        .unwrap()
        .remove("public_shun_issuer");
    f.overlay = Some(version1.clone());
    let old = f.rank("personal-overlay-v1");
    exact_net(&old, &target, "3", "1");
    assert_eq!(f.reviewers()["scores"], site_details["scores"]);
    f.overlay = Some(version2);
    let anonymous = f.rank("personal-overlay-v2-null");
    exact_net(&anonymous, &target, "3", "1");
    reasons(&f.reviewers(), &target, &key(4), false, false);
    assert_ne!(
        anonymous["calculation"]["overlay"],
        old["calculation"]["overlay"]
    );
    f.overlay = Some(local_overlay(&f, Some(1), json!([]), json!([])));
    let first = f.rank("personal-issuer-one");
    exact_net(&first, &target, "0", "1");
    assert_eq!(
        first["calculation"]["overlay"],
        jvc_core::hash_id(
            "sha256:",
            b"",
            &canonical_value(f.overlay.as_ref().unwrap()).unwrap()
        )
    );
    f.overlay = Some(local_overlay(&f, Some(6), json!([]), json!([])));
    let second = f.rank("personal-issuer-six");
    exact_net(&second, &target, "3", "1");
    assert_ne!(
        first["calculation"]["overlay"],
        second["calculation"]["overlay"]
    );
    let mut private = local_overlay(
        &f,
        None,
        json!([]),
        json!([{"identity":key(4),"scope":{"kind":"*","word":"*","language":"*"}}]),
    );
    f.overlay = Some(private.clone());
    f.rank("personal-null-private-block");
    reasons(&f.reviewers(), &target, &key(4), false, true);
    private["version"] = json!(1);
    private
        .as_object_mut()
        .unwrap()
        .remove("public_shun_issuer");
    f.overlay = Some(private);
    f.rank("personal-v1-private-block");
    reasons(&f.reviewers(), &target, &key(4), false, false);
}

#[test]
fn personal_shun_handovers_resolve_both_ends_without_self_blocks() {
    let mut f = Fixture::new();
    let target = f.definition("en");
    let shun=f.event(1,json!({"kind":"trust.set","subject":key(5),"scope":{"kind":"*","word":"*","language":"*"},"value":"shun"}),None);
    let transfer = f.event_after(
        1,
        vec![shun],
        json!({"kind":"identity.transfer","successor":key(2)}),
        None,
    );
    let accept = f.event(
        2,
        json!({"kind":"identity.accept","transfer":transfer}),
        None,
    );
    f.event_after(2,vec![accept],json!({"kind":"trust.set","subject":key(1),"scope":{"kind":"*","word":"*","language":"*"},"value":"shun"}),None);
    let transfer = f.event(
        4,
        json!({"kind":"identity.transfer","successor":key(5)}),
        None,
    );
    let accept = f.event(
        5,
        json!({"kind":"identity.accept","transfer":transfer}),
        None,
    );
    f.event_after(
        5,
        vec![accept],
        json!({"kind":"judgment.set","target":target,"value":"bless"}),
        None,
    );
    f.trust(6, 5, "heed", "*");
    f.view("simple-routes-bounds-v1", &[2, 6], 1000);
    f.overlay = Some(local_overlay(
        &f,
        Some(2),
        json!([]),
        json!([{"identity":key(5),"scope":{"kind":"*","word":"*","language":"*"}}]),
    ));
    exact_net(&f.rank("personal-handovers"), &target, "0", "1");
    let details = f.reviewers();
    reasons(&details, &target, &key(4), true, true);
    assert_eq!(details["calculation"]["incomplete_identities"], json!([]));
}

#[test]
fn personal_shun_unavailable_or_invalid_input_never_produces_fallback_scores() {
    let mut f = Fixture::new();
    let target = f.definition("en");
    f.bless(4, &target);
    f.trust(6, 4, "heed", "*");
    f.view("simple-routes-bounds-v1", &[1, 6], 1000);
    let mut invalid = local_overlay(&f, Some(1), json!([]), json!([]));
    invalid
        .as_object_mut()
        .unwrap()
        .remove("public_shun_issuer");
    f.overlay = Some(invalid);
    let result = f.rank("personal-invalid-v2");
    assert!(result["scores"].as_array().unwrap().is_empty());
    assert_eq!(result["unavailable_scores"], json!([target]));
    f.event_after(1,vec![format!("jve1:{}","f".repeat(64))],json!({"kind":"trust.set","subject":key(4),"scope":{"kind":"*","word":"*","language":"*"},"value":"shun"}),None);
    f.overlay = Some(local_overlay(&f, Some(1), json!([]), json!([])));
    let result = f.rank("personal-unavailable-issuer");
    assert!(result["scores"].as_array().unwrap().is_empty());
    assert_eq!(result["unavailable_scores"], json!([target]));
    let state = jvc_runtime::evaluate_bytes(&f.bytes()).unwrap();
    assert_eq!(state["available"], false);
    assert!(
        state["reasons"]
            .as_array()
            .unwrap()
            .iter()
            .any(|reason| reason == "public_shun_issuer_unavailable")
    );
}

fn assert_overlay_transition_parity(
    f: &mut Fixture,
    base_overlay: Option<Value>,
    overlay: Option<Value>,
) {
    f.overlay = base_overlay;
    let base = f.streamed_session();
    let actual = base
        .with_overlay(
            overlay
                .as_ref()
                .map(|overlay| canonical_value(overlay).unwrap()),
        )
        .unwrap();
    f.overlay = overlay;
    let expected = jvc_runtime::EvaluationSession::new(&f.bytes()).unwrap();
    assert_eq!(actual.state().unwrap(), expected.state().unwrap());
    assert_eq!(
        actual.rank(&f.word).unwrap(),
        expected.rank(&f.word).unwrap()
    );
    assert_eq!(
        actual.rank_with_reviewers(&f.word, 16).unwrap(),
        expected.rank_with_reviewers(&f.word, 16).unwrap()
    );
    assert_eq!(actual.actors().unwrap(), expected.actors().unwrap());
    let summary: Value = serde_json::from_str(&actual.summary().unwrap()).unwrap();
    let state: Value = serde_json::from_str(&expected.state().unwrap()).unwrap();
    assert_eq!(summary["available"], state["available"]);
    assert_eq!(summary["reasons"], state["reasons"]);
    assert_eq!(summary["selected_view"], state["selected_view"]);
    assert_eq!(summary["events"], json!(f.events.len()));
}

fn assert_overlay_only_parity(f: &mut Fixture, overlay: Option<Value>) {
    assert_overlay_transition_parity(f, None, overlay);
}

#[test]
fn overlay_only_matches_full_build_for_valid_invalid_and_suspended_issuers() {
    let mut f = Fixture::new();
    let target = f.definition("en");
    f.bless(4, &target);
    f.trust(6, 4, "heed", "*");
    f.view("simple-routes-bounds-v1", &[1, 6], 1000);
    assert_overlay_only_parity(&mut f, None);
    let valid = local_overlay(
        &f,
        Some(6),
        json!([{"issuer":key(6),"subject":key(4),"scope":{"kind":"definition","word":"*","language":"*"},"value":"heed","weight":null}]),
        json!([{"identity":key(4),"scope":{"kind":"*","word":"*","language":"*"}}]),
    );
    assert_overlay_only_parity(&mut f, Some(valid));
    let mut invalid = local_overlay(&f, Some(1), json!([]), json!([]));
    invalid
        .as_object_mut()
        .unwrap()
        .remove("public_shun_issuer");
    assert_overlay_only_parity(&mut f, Some(invalid));
    f.event_after(1,vec![format!("jve1:{}","f".repeat(64))],json!({"kind":"trust.set","subject":key(4),"scope":{"kind":"*","word":"*","language":"*"},"value":"shun"}),None);
    let suspended = local_overlay(&f, Some(1), json!([]), json!([]));
    assert_overlay_only_parity(&mut f, Some(suspended));
}

#[test]
fn overlay_only_chains_from_none_valid_and_invalid_bases_match_full_build() {
    let mut f = Fixture::new();
    let target = f.definition("en");
    f.bless(4, &target);
    f.trust(6, 4, "heed", "*");
    f.view("simple-routes-bounds-v1", &[1, 6], 1000);
    let valid = local_overlay(
        &f,
        Some(6),
        json!([{"issuer":key(6),"subject":key(4),"scope":{"kind":"definition","word":"*","language":"*"},"value":"heed","weight":null}]),
        json!([{"identity":key(4),"scope":{"kind":"*","word":"*","language":"*"}}]),
    );
    let mut invalid = local_overlay(&f, Some(1), json!([]), json!([]));
    invalid
        .as_object_mut()
        .unwrap()
        .remove("public_shun_issuer");
    let overlays = [None, Some(valid), Some(invalid)];
    for base in &overlays {
        for next in &overlays {
            assert_overlay_transition_parity(&mut f, base.clone(), next.clone());
        }
    }
}

fn suspended_fixture() -> Fixture {
    let mut f = Fixture::new();
    let target = f.definition("en");
    f.bless(4, &target);
    f.trust(6, 4, "heed", "*");
    f.view("simple-routes-bounds-v1", &[1, 6], 1000);
    f.event_after(1,vec![format!("jve1:{}","f".repeat(64))],json!({"kind":"trust.set","subject":key(4),"scope":{"kind":"*","word":"*","language":"*"},"value":"shun"}),None);
    f
}

fn assert_resource_overlays(f: &mut Fixture) {
    assert_overlay_only_parity(f, Some(json!({"invalid":true})));
    let suspended = local_overlay(f, Some(1), json!([]), json!([]));
    assert_overlay_only_parity(f, Some(suspended));
}

#[test]
fn overlay_only_rebuilds_event_limit_results_before_applying_an_overlay() {
    let mut f = suspended_fixture();
    f.limits.events = Some(0);
    assert_resource_overlays(&mut f);
}

#[test]
fn overlay_only_rebuilds_layout_resource_results_before_applying_an_overlay() {
    let mut f = suspended_fixture();
    f.limits.traversal = Some(0);
    assert_resource_overlays(&mut f);
}

#[test]
fn overlay_only_rebuilds_policy_resource_results_before_applying_an_overlay() {
    let mut f = Fixture::new();
    f.selected_view = format!("jve1:{}", "0".repeat(64));
    f.limits.traversal = Some(0);
    assert_resource_overlays(&mut f);
}

#[test]
fn overlay_only_rebuilds_late_resource_results_and_keeps_full_overlay_reasons() {
    // The latest refusal: the largest limit below the work that the
    // fixture needs. A refused result carries only the refusal reason,
    // however late the budget ran out.
    let mut f = suspended_fixture();
    f.overlay = None;
    let late = (0..1000)
        .rev()
        .find(|&traversal| {
            f.limits.traversal = Some(traversal);
            let state = jvc_runtime::evaluate_bytes(&f.bytes()).unwrap();
            let refused = state["reasons"]
                .as_array()
                .unwrap()
                .contains(&json!("resource_unavailable"));
            if refused {
                assert_eq!(state["reasons"], json!(["resource_unavailable"]));
                assert!(state["publications"].as_object().unwrap().is_empty());
                assert!(state["receipts"].as_object().unwrap().is_empty());
            }
            refused
        })
        .expect("a refusing limit below 1000");
    f.limits.traversal = Some(late);
    assert_resource_overlays(&mut f);
}

#[test]
fn overlay_only_keeps_update_statistics_from_the_advanced_session() {
    let mut f = Fixture::new();
    let target = f.definition("en");
    f.bless(4, &target);
    f.trust(6, 4, "heed", "*");
    f.view("simple-routes-bounds-v1", &[1, 6], 1000);
    let base = f.streamed_session();
    f.event(
        2,
        json!({"kind":"judgment.set","target":target,"value":"curse"}),
        None,
    );
    let options = canonical_value(
        &json!({"selected_view":f.selected_view,"import_selections":{},"limits":f.limits}),
    )
    .unwrap();
    let mut builder = base.fork(&options).unwrap();
    let envelope = f.events.last().unwrap();
    builder.add_record(envelope.as_bytes(), None).unwrap();
    let advanced = builder.finish();
    let expected: Value = serde_json::from_str(&advanced.update_statistics().unwrap()).unwrap();
    assert_eq!(expected["incremental_records"], json!(1));
    let overlay = local_overlay(&f, Some(6), json!([]), json!([]));
    let actual = advanced
        .with_overlay(Some(canonical_value(&overlay).unwrap()))
        .unwrap();
    let statistics: Value = serde_json::from_str(&actual.update_statistics().unwrap()).unwrap();
    assert_eq!(statistics, expected);
}

#[test]
fn personal_shun_reviewer_reasons_keep_existing_response_bounds() {
    let mut f = Fixture::new();
    let target = f.definition("en");
    for seed in 30..48 {
        f.bless(seed, &target);
    }
    f.trust(1, 30, "shun", "*");
    f.trust(1, 49, "shun", "*");
    f.view("simple-routes-bounds-v1", &[1], 1000);
    f.overlay = Some(local_overlay(&f, Some(1), json!([]), json!([])));
    f.rank("personal-reviewer-bound");
    let details = f.reviewers();
    assert_eq!(score(&details, &target)["direct_reviewers"], 18);
    assert_eq!(
        score(&details, &target)["reviewers"]
            .as_array()
            .unwrap()
            .len(),
        16
    );
    assert_eq!(score(&details, &target)["reviewers_complete"], false);
    assert!(
        !score(&details, &target)["reviewers"]
            .as_array()
            .unwrap()
            .iter()
            .any(|reviewer| reviewer["identity"] == key(49))
    );
}

#[test]
fn personal_shun_public_clears_and_incomparable_scopes_keep_their_context_rules() {
    for profile in ["simple-routes-bounds-v1", "simple-routes-shun-v1"] {
        let mut f = Fixture::new();
        let target = f.definition("en");
        f.bless(4, &target);
        f.trust(6, 4, "heed", "*");
        let broad=f.event(1,json!({"kind":"trust.set","subject":key(4),"scope":{"kind":"*","word":"*","language":"*"},"value":"shun"}),None);
        let narrow=f.event_after(1,vec![broad],json!({"kind":"trust.set","subject":key(4),"scope":{"kind":"definition","word":"*","language":"en"},"value":"clear"}),None);
        f.view(profile, &[1, 6], 1000);
        f.overlay = Some(local_overlay(&f, Some(1), json!([]), json!([])));
        exact_net(
            &f.rank(&format!("personal-clear-fallback-{profile}")),
            &target,
            "0",
            "1",
        );
        reasons(&f.reviewers(), &target, &key(4), true, false);
        let cleared=f.event_after(1,vec![narrow],json!({"kind":"trust.set","subject":key(4),"scope":{"kind":"*","word":"*","language":"*"},"value":"clear"}),None);
        f.overlay = Some(local_overlay(
            &f,
            Some(1),
            json!([]),
            json!([{"identity":key(4),"scope":{"kind":"*","word":"*","language":"*"}}]),
        ));
        exact_net(
            &f.rank(&format!("personal-clear-private-survives-{profile}")),
            &target,
            "0",
            "1",
        );
        reasons(&f.reviewers(), &target, &key(4), false, true);
        let heed=f.event_after(1,vec![cleared],json!({"kind":"trust.set","subject":key(4),"scope":{"kind":"definition","word":f.word,"language":"*"},"value":"heed"}),None);
        f.event_after(1,vec![heed],json!({"kind":"trust.set","subject":key(4),"scope":{"kind":"definition","word":"*","language":"en"},"value":"shun"}),None);
        f.overlay = Some(local_overlay(&f, Some(1), json!([]), json!([])));
        exact_net(
            &f.rank(&format!("personal-incomparable-{profile}")),
            &target,
            "0",
            "1",
        );
        reasons(&f.reviewers(), &target, &key(4), true, false);
    }
}

#[test]
fn personal_shun_unaccepted_handover_does_not_borrow_the_old_keys_shuns() {
    let mut f = Fixture::new();
    let target = f.definition("en");
    f.bless(4, &target);
    f.trust(6, 4, "heed", "*");
    let shun=f.event(1,json!({"kind":"trust.set","subject":key(4),"scope":{"kind":"*","word":"*","language":"*"},"value":"shun"}),None);
    f.event_after(
        1,
        vec![shun],
        json!({"kind":"identity.transfer","successor":key(2)}),
        None,
    );
    f.view("simple-routes-bounds-v1", &[2, 6], 1000);
    f.overlay = Some(local_overlay(&f, Some(2), json!([]), json!([])));
    exact_net(&f.rank("personal-unaccepted-handover"), &target, "3", "1");
    reasons(&f.reviewers(), &target, &key(4), false, false);
}

#[test]
fn personal_shun_blocks_remove_own_and_onward_credit_without_redistribution() {
    let mut f = Fixture::new();
    let target = f.definition("en");
    for seed in [4, 7, 8] {
        f.bless(seed, &target);
    }
    f.trust(1, 4, "shun", "*");
    f.trust(6, 4, "heed", "*");
    f.trust(6, 8, "heed", "*");
    f.trust(4, 7, "heed", "*");
    f.view("simple-routes-bounds-v1", &[1, 4, 6], 1000);
    exact_net(
        &f.rank("personal-block-site-normalization"),
        &target,
        "31",
        "4",
    );
    f.overlay = Some(local_overlay(&f, Some(1), json!([]), json!([])));
    exact_net(&f.rank("personal-block-normalization"), &target, "3", "2");
    let details = f.reviewers();
    for seed in [4, 7] {
        assert_eq!(
            reviewer(&details, &target, &key(seed))["weight"][0]["numerator"],
            "0"
        );
    }
    assert_eq!(
        reviewer(&details, &target, &key(8))["weight"][0],
        json!({"numerator":"3","denominator":"2"})
    );
    reasons(&details, &target, &key(4), true, false);
    reasons(&details, &target, &key(7), false, false);
}

#[test]
fn streamed_search_projection_uses_original_body_authentication() {
    let mut fixture = Fixture::new();
    let id = fixture.definition("en");
    fixture.view("simple-routes-bounds-v1", &[1], 1000);
    let body = fixture.bodies[&id].as_bytes();
    let envelope = fixture
        .events
        .iter()
        .find(|envelope| jvc_core::verify_envelope(envelope.as_bytes()).unwrap().id() == id)
        .unwrap();
    let options =
        canonical_value(&json!({"selected_view":fixture.selected_view,"import_selections":{}}))
            .unwrap();
    let mut builder = jvc_runtime::EvaluationSessionBuilder::new(&options).unwrap();
    let projection: Value = serde_json::from_str(
        &builder
            .add_record(envelope.as_bytes(), Some(body.to_vec()))
            .unwrap(),
    )
    .unwrap();
    assert_eq!(projection["id"], id);
    let source: Value = serde_json::from_slice(body).unwrap();
    for field in [
        "word",
        "language",
        "text",
        "glosses",
        "classification",
        "notes",
        "legacy",
    ] {
        assert_eq!(projection["body"][field], source[field]);
    }
    assert!(projection["body"].get("frame").is_none());
    let limited_options = canonical_value(&json!({"selected_view":fixture.selected_view,"import_selections":{},"limits":{"events":0,"traversal":1000,"claim_depth":10}})).unwrap();
    let mut limited = jvc_runtime::EvaluationSessionBuilder::new(&limited_options).unwrap();
    let limited_projection: Value = serde_json::from_str(
        &limited
            .add_record(envelope.as_bytes(), Some(body.to_vec()))
            .unwrap(),
    )
    .unwrap();
    assert_eq!(limited_projection, projection);
    let limited_state: Value = serde_json::from_str(&limited.finish().state().unwrap()).unwrap();
    assert_eq!(limited_state["available"], false);
    assert_eq!(limited_state["reasons"], json!(["resource_unavailable"]));
    let compact = canonical_value(&projection["body"]).unwrap();
    let malformed = b"{broken".to_vec();
    let mut changed = body.to_vec();
    let at = changed.iter().position(|b| *b == b'b').unwrap();
    changed[at] = b'c';
    for bytes in [None, Some(compact), Some(malformed), Some(changed)] {
        let mut builder = jvc_runtime::EvaluationSessionBuilder::new(&options).unwrap();
        let projection: Value =
            serde_json::from_str(&builder.add_record(envelope.as_bytes(), bytes).unwrap()).unwrap();
        assert!(projection["body"].is_null());
        let state: Value = serde_json::from_str(&builder.finish().state().unwrap()).unwrap();
        assert_eq!(state["publications"][&id]["content_available"], false);
        assert_ne!(state["receipts"][&id]["body"], "valid");
    }
}

#[test]
fn forked_sessions_and_host_checkpoints_keep_rank_and_parent_isolation() {
    let mut f = Fixture::new();
    let target = f.definition("en");
    f.view("simple-routes-bounds-v1", &[1], 1000);
    let parent = f.streamed_session();
    let parent_state = parent.state().unwrap();
    let options = canonical_value(
        &json!({"selected_view":f.selected_view,"import_selections":{},"overlay":f.overlay}),
    )
    .unwrap();
    f.bless(1, &target);
    let mut builder = parent.fork(&options).unwrap();
    builder
        .add_record(f.events.last().unwrap().as_bytes(), None)
        .unwrap();
    let child = builder.finish();
    let statistics: Value = serde_json::from_str(&child.update_statistics().unwrap()).unwrap();
    assert_eq!(statistics["incremental_records"], 1);
    assert_eq!(parent.state().unwrap(), parent_state);
    assert_eq!(
        serde_json::from_str::<Value>(&child.state().unwrap()).unwrap(),
        jvc_runtime::evaluate_bytes(&f.bytes()).unwrap()
    );
    let expected = f.rank("incremental-session");
    assert_eq!(
        serde_json::from_str::<Value>(&child.rank(&f.word).unwrap()).unwrap(),
        expected
    );
    let checkpoint = child
        .checkpoint("host-pinned-inventory-core-view-limits")
        .unwrap();
    let restored = jvc_runtime::EvaluationSession::restore_host_checkpoint(
        &checkpoint,
        "host-pinned-inventory-core-view-limits",
    )
    .unwrap();
    assert_eq!(restored.state().unwrap(), child.state().unwrap());
    assert_eq!(
        restored.rank_with_reviewers(&f.word, 16).unwrap(),
        child.rank_with_reviewers(&f.word, 16).unwrap()
    );
}

fn patched_state(
    mut parent: Value,
    session: &jvc_runtime::EvaluationSession,
    identity: &str,
) -> Value {
    let patch: Value = serde_json::from_str(&session.state_delta()).unwrap();
    assert_eq!(patch["version"], parent["state_export_version"]);
    assert_eq!(patch["version"], jvc_state::STATE_EXPORT_VERSION);
    assert_eq!(patch["base_session"], identity);
    for map in ["receipts", "registers"] {
        parent[map]
            .as_object_mut()
            .unwrap()
            .extend(patch[map].as_object().unwrap().clone());
    }
    for (target, actors) in patch["judgments"].as_object().unwrap() {
        let target = parent["judgments"]
            .as_object_mut()
            .unwrap()
            .entry(target.clone())
            .or_insert_with(|| json!({}));
        target
            .as_object_mut()
            .unwrap()
            .extend(actors.as_object().unwrap().clone());
    }
    for map in ["key_actor", "groups"] {
        parent["lifecycle"][map]
            .as_object_mut()
            .unwrap()
            .extend(patch["lifecycle"][map].as_object().unwrap().clone());
    }
    parent
}

#[test]
fn judgment_state_patches_reconstruct_full_results_and_exact_parent_tokens() {
    let mut f = Fixture::new();
    let target = f.definition("en");
    let pair = jvc_core::rafsi_pair_id(&f.word, "ban").unwrap();
    f.event(9,json!({"kind":"rafsi.publish","word":f.word,"assignment":pair,"origin":"native"}),Some(json!({"word":{"language":"jbo","spelling":"banli"},"rafsi":"ban","rationale":[],"sources":[],"legacy":null})));
    f.view("simple-routes-bounds-v1", &[1], 1000);
    let mut parent = f.streamed_session();
    assert_eq!(parent.state_delta(), "null");
    let options = canonical_value(
        &json!({"selected_view":f.selected_view,"import_selections":{},"overlay":f.overlay}),
    )
    .unwrap();
    let mut previous = None;
    for (seed, value, use_previous, target) in [
        (1, "bless", false, &target),
        (1, "curse", false, &target),
        (1, "clear", true, &target),
        (2, "bless", false, &target),
        (3, "bless", false, &pair),
    ] {
        let before: Value = serde_json::from_str(&parent.state().unwrap()).unwrap();
        let identity = parent.state_identity();
        let id = f.event_after(
            seed,
            if use_previous {
                previous.clone().into_iter().collect()
            } else {
                Vec::new()
            },
            json!({"kind":"judgment.set","target":target,"value":value}),
            None,
        );
        let mut builder = parent.fork(&options).unwrap();
        builder
            .add_record(f.events.last().unwrap().as_bytes(), None)
            .unwrap();
        let child = builder.finish();
        let expected = jvc_runtime::evaluate_bytes(&f.bytes()).unwrap();
        assert_eq!(patched_state(before.clone(), &child, &identity), expected);
        assert_eq!(
            serde_json::from_str::<Value>(&child.state().unwrap()).unwrap(),
            expected
        );
        assert_eq!(
            serde_json::from_str::<Value>(&parent.state().unwrap()).unwrap(),
            before
        );
        assert_ne!(child.state_identity(), identity);
        previous = Some(id);
        parent = child;
    }
    // An unchanged record creates an empty patch for that exact parent.
    let mut builder = parent.fork(&options).unwrap();
    builder
        .add_record(f.events.last().unwrap().as_bytes(), None)
        .unwrap();
    let duplicate = builder.finish();
    let before: Value = serde_json::from_str(&parent.state().unwrap()).unwrap();
    assert_eq!(
        patched_state(before.clone(), &duplicate, &parent.state_identity()),
        before
    );
    let checkpoint = parent.checkpoint("pinned-host-binding").unwrap();
    let restored =
        jvc_runtime::EvaluationSession::restore_host_checkpoint(&checkpoint, "pinned-host-binding")
            .unwrap();
    assert_eq!(restored.state_delta(), "null");
    assert_ne!(restored.state_identity(), parent.state_identity());
    f.bless(4, &target);
    let mut builder = restored.fork(&options).unwrap();
    builder
        .add_record(f.events.last().unwrap().as_bytes(), None)
        .unwrap();
    let child = builder.finish();
    assert_eq!(
        patched_state(before, &child, &restored.state_identity()),
        jvc_runtime::evaluate_bytes(&f.bytes()).unwrap()
    );
}

#[test]
fn publication_global_and_reconfigured_updates_use_full_state_export() {
    let mut f = Fixture::new();
    let target = f.definition("en");
    f.view("simple-routes-bounds-v1", &[1], 1000);
    let options = canonical_value(
        &json!({"selected_view":f.selected_view,"import_selections":{},"overlay":f.overlay}),
    )
    .unwrap();
    let mut parent = f.streamed_session();
    for native in [true, false] {
        let mut builder = parent.fork(&options).unwrap();
        let start = f.events.len();
        if native {
            f.definition("de");
        } else {
            f.trust(1, 2, "heed", "en");
        }
        for envelope in &f.events[start..] {
            let event = jvc_core::verify_envelope(envelope.as_bytes()).unwrap();
            builder
                .add_record(
                    envelope.as_bytes(),
                    f.bodies.get(event.id()).map(|b| b.as_bytes().to_vec()),
                )
                .unwrap();
        }
        let child = builder.finish();
        assert_eq!(child.state_delta(), "null");
        assert_eq!(
            serde_json::from_str::<Value>(&child.state().unwrap()).unwrap(),
            jvc_runtime::evaluate_bytes(&f.bytes()).unwrap()
        );
        parent = child;
    }
    let changed = canonical_value(
        &json!({"selected_view":f.selected_view,"import_selections":{},"overlay":{"invalid":true}}),
    )
    .unwrap();
    assert_eq!(
        parent.fork(&changed).unwrap().finish().state_delta(),
        "null"
    );
    let mut removed = parent.fork(&options).unwrap();
    removed.remove_record(&target);
    assert_eq!(removed.finish().state_delta(), "null");
    let mut replaced = parent.fork(&options).unwrap();
    replaced.add_record(f.events[0].as_bytes(), None).unwrap();
    assert_eq!(replaced.finish().state_delta(), "null");
}

#[test]
fn retained_projection_accepts_schema_invalid_bodies() {
    let mut fixture = Fixture::new();
    let id = fixture.definition("en");
    let event = jvc_core::verify_envelope(fixture.events[0].as_bytes()).unwrap();
    assert_eq!(event.id(), id);
    let missing = jvc_state::ProjectionRow::extract(&event, None);
    let invalid = jvc_state::ProjectionRow::extract(&event, Some(b"not json"));
    let options = canonical_value(
        &json!({"selected_view":"jve1:".to_owned()+&"0".repeat(64),"import_selections":{}}),
    )
    .unwrap();
    let mut builder = jvc_runtime::EvaluationSessionBuilder::new(&options).unwrap();
    let hash = missing.body_hash().unwrap();
    let packed = hex::decode(&hash["sha256:".len()..]).unwrap();
    builder.set_retained_bodies(&packed).unwrap();
    builder
        .add_projection_row(&invalid.encode().unwrap(), None, None)
        .unwrap();
}

#[test]
fn host_record_projection_matches_its_versioned_golden_digest() {
    #[derive(serde::Deserialize)]
    struct Input {
        name: String,
        envelope: String,
        body: Option<String>,
    }
    let input_path = format!(
        "{}/tests/fixtures/host-record-inputs-v{}.json",
        env!("CARGO_MANIFEST_DIR"),
        jvc_runtime::HOST_RECORD_VERSION
    );
    let inputs: Vec<Input> = serde_json::from_slice(&std::fs::read(input_path).unwrap()).unwrap();
    let mut bytes = Vec::new();
    let mut statuses = std::collections::BTreeSet::new();
    let mut publications = std::collections::BTreeSet::new();
    let mut actions = std::collections::BTreeSet::new();
    let mut legacy_state = false;
    let mut legacy_package = false;
    for input in inputs {
        let compact = jvc_runtime::extract_host_record_bytes(
            input.envelope.as_bytes(),
            input.body.as_deref().map(str::as_bytes),
        )
        .unwrap();
        let value: Value = serde_json::from_slice(&compact).unwrap();
        let options = canonical_value(
            &json!({"selected_view":"jve1:".to_owned()+&"0".repeat(64),"import_selections":{}}),
        )
        .unwrap();
        let mut builder = jvc_runtime::EvaluationSessionBuilder::new(&options).unwrap();
        builder.add_host_verified_record(&compact).unwrap();
        let event = jvc_core::verify_envelope(input.envelope.as_bytes()).unwrap();
        let row =
            jvc_state::ProjectionRow::extract(&event, input.body.as_deref().map(str::as_bytes));
        let encoded = row.encode().unwrap();
        assert_eq!(jvc_state::ProjectionRow::decode(&encoded).unwrap(), row);
        let mut original = jvc_runtime::EvaluationSessionBuilder::new(&options).unwrap();
        original
            .add_record(
                input.envelope.as_bytes(),
                input.body.as_deref().map(str::as_bytes).map(Vec::from),
            )
            .unwrap();
        let mut projected = jvc_runtime::EvaluationSessionBuilder::new(&options).unwrap();
        projected.add_projection_row(&encoded, None, None).unwrap();
        assert_eq!(
            original.finish().state().unwrap(),
            projected.finish().state().unwrap()
        );
        let semantic_bytes = jvc_runtime::extract_host_semantic_record_bytes(
            input.envelope.as_bytes(),
            input.body.as_deref().map(str::as_bytes),
        )
        .unwrap();
        let semantic: Value = serde_json::from_slice(&semantic_bytes).unwrap();
        assert!(value.get("semantic").is_none());
        if value["package"]["kind"] == "definition.publish" && value["body_status"] == "present" {
            let original: Value = serde_json::from_str(input.body.as_ref().unwrap()).unwrap();
            assert_eq!(
                semantic["semantic"]["body"],
                jvc_core::interpret_definition(&original)
            );
            assert_eq!(semantic["semantic"]["body"]["legacy"], original["legacy"]);
            assert_eq!(
                semantic["semantic"]["body_hash"],
                value["package"]["body_hash"]
            );
            assert_eq!(semantic["semantic"]["id"], value["id"]);
        } else {
            assert!(semantic["semantic"].is_null());
        }
        statuses.insert(value["body_status"].as_str().unwrap().to_owned());
        actions.insert(value["state"]["node"]["kind"].as_str().unwrap().to_owned());
        if !value["package"].is_null() {
            publications.insert(value["package"]["kind"].as_str().unwrap().to_owned());
        }
        legacy_state |= value["state"]["node"]["body"]["legacy"]["attribution"]["author_account"]["evidence"]
            ["kind"]
            == "source-id";
        legacy_package |= value["package"]["body"]["legacy"]["attribution"]["dates"].is_object();
        bytes.extend_from_slice(input.name.as_bytes());
        bytes.push(b'\n');
        bytes.extend_from_slice(&compact);
        bytes.push(b'\n');
    }
    assert_eq!(
        statuses,
        ["none", "missing", "present", "invalid"]
            .map(String::from)
            .into()
    );
    assert_eq!(
        publications,
        ["definition.publish", "rafsi.publish"]
            .map(String::from)
            .into()
    );
    assert_eq!(
        actions.len(),
        17,
        "Cover every action and one unknown action."
    );
    assert!(
        legacy_state && legacy_package,
        "Cover both legacy projection filters."
    );
    let digest = jvc_core::hash_id("sha256:", b"", &bytes);
    // Existing version files are immutable. A changed projection needs a new version and golden file.
    let expected_path = format!(
        "{}/tests/fixtures/host-record-v{}.sha256",
        env!("CARGO_MANIFEST_DIR"),
        jvc_runtime::HOST_RECORD_VERSION
    );
    let expected = std::fs::read_to_string(expected_path)
        .expect("Add a golden file for the new extraction version.");
    assert_eq!(
        digest,
        expected.trim(),
        "A projection change requires HOST_RECORD_VERSION to change."
    );
}

#[test]
fn sparse_definition_projection_applies_defaults_after_original_validation() {
    let mut fixture = Fixture::new();
    let raw = json!({"word":{"language":"jbo","spelling":"banli"},"language":"en","text":[["Sparse projection"]],"classification":{"kind":"gismu"},"license":{"expression":"CC0-1.0"}});
    let id = fixture.event(9, json!({"kind":"definition.publish","word":fixture.word,"language":"en","parents":[],"origin":"native"}), Some(raw.clone()));
    let body = fixture.bodies[&id].as_bytes();
    let envelope = fixture.events[0].as_bytes();
    let options = canonical_value(
        &json!({"selected_view":"jve1:".to_owned()+&"0".repeat(64),"import_selections":{}}),
    )
    .unwrap();
    let mut builder = jvc_runtime::EvaluationSessionBuilder::new(&options).unwrap();
    let verified: Value =
        serde_json::from_str(&builder.add_record(envelope, Some(body.to_vec())).unwrap()).unwrap();
    let host: Value = serde_json::from_slice(
        &jvc_runtime::extract_host_record_bytes(envelope, Some(body)).unwrap(),
    )
    .unwrap();
    assert_eq!(host["version"], jvc_runtime::HOST_RECORD_VERSION);
    assert_eq!(host["package"], verified);
    let semantic: Value = serde_json::from_slice(
        &jvc_runtime::extract_host_semantic_record_bytes(envelope, Some(body)).unwrap(),
    )
    .unwrap();
    assert!(host.get("semantic").is_none());
    assert_eq!(
        semantic["semantic"]["body"],
        jvc_core::interpret_definition(&raw)
    );
    assert_eq!(semantic["semantic"]["body_hash"], verified["body_hash"]);
    assert_eq!(verified["body"]["glosses"], json!([]));
    assert_eq!(verified["body"]["notes"], json!([]));
    assert_eq!(verified["body"]["classification"]["selmaho"], json!([]));
    assert_eq!(
        verified["body_hash"],
        jvc_core::hash_id("sha256:", b"", body)
    );
    assert_eq!(serde_json::from_slice::<Value>(body).unwrap(), raw);
    let invalid = canonical_value(&json!({"word":raw["word"],"language":"en","text":raw["text"],"classification":raw["classification"],"license":raw["license"],"notes":null})).unwrap();
    let bad: Value = serde_json::from_slice(
        &jvc_runtime::extract_host_record_bytes(envelope, Some(&invalid)).unwrap(),
    )
    .unwrap();
    assert_eq!(bad["body_status"], "invalid");
    assert!(bad["package"]["body"].is_null());
    assert!(bad.get("semantic").is_none());
    let explicit = fixture.event(9, json!({"kind":"definition.publish","word":fixture.word,"language":"en","parents":[],"origin":"native"}), Some(jvc_core::interpret_definition(&raw)));
    assert_ne!(id, explicit);
    fixture.view("simple-routes-bounds-v1", &[9], 1000);
    fixture.bless(9, &id);
    fixture.rank("definition-defaults-sparse");
}

#[test]
fn evaluation_record_payload_keeps_the_original_version_two_fields() {
    let inputs: Vec<Value> =
        serde_json::from_str(include_str!("fixtures/host-record-inputs-v2.json")).unwrap();
    let mut bytes = Vec::new();
    for input in inputs {
        let compact = jvc_runtime::extract_host_record_bytes(
            input["envelope"].as_str().unwrap().as_bytes(),
            input["body"].as_str().map(str::as_bytes),
        )
        .unwrap();
        let mut payload = String::from_utf8(compact).unwrap().replacen(
            &format!("\"version\":{}", jvc_runtime::HOST_RECORD_VERSION),
            "\"version\":2",
            1,
        );
        if let Some(start) = payload.find(",\"conversions\":") {
            let tail = &payload[start..];
            let end_offset = tail.find('}').unwrap();
            payload.replace_range(start..start + end_offset, "");
        }
        bytes.extend_from_slice(input["name"].as_str().unwrap().as_bytes());
        bytes.push(b'\n');
        bytes.extend_from_slice(payload.as_bytes());
        bytes.push(b'\n');
    }
    assert_eq!(
        jvc_core::hash_id("sha256:", b"", &bytes),
        include_str!("fixtures/host-record-v2.sha256").trim()
    );
}

#[test]
fn semantic_projection_matches_its_independent_versioned_golden_digest() {
    let input_path = format!(
        "{}/tests/fixtures/semantic-record-inputs-v{}.json",
        env!("CARGO_MANIFEST_DIR"),
        jvc_runtime::SEMANTIC_PROJECTION_VERSION
    );
    let inputs: Vec<Value> = serde_json::from_slice(&std::fs::read(input_path).unwrap()).unwrap();
    let mut bytes = Vec::new();
    for input in inputs {
        let projection = jvc_runtime::extract_host_semantic_record_bytes(
            input["envelope"].as_str().unwrap().as_bytes(),
            input["body"].as_str().map(str::as_bytes),
        )
        .unwrap();
        assert_eq!(
            jvc_runtime::check_host_semantic_record(&projection).unwrap(),
            input["envelope"]
                .as_str()
                .and_then(|e| serde_json::from_str::<Value>(e).ok())
                .unwrap()["id"]
                .as_str()
                .unwrap()
        );
        bytes.extend_from_slice(input["name"].as_str().unwrap().as_bytes());
        bytes.push(b'\n');
        bytes.extend_from_slice(&projection);
        bytes.push(b'\n');
    }
    let expected_path = format!(
        "{}/tests/fixtures/semantic-record-v{}.sha256",
        env!("CARGO_MANIFEST_DIR"),
        jvc_runtime::SEMANTIC_PROJECTION_VERSION
    );
    assert_eq!(
        jvc_core::hash_id("sha256:", b"", &bytes),
        std::fs::read_to_string(expected_path).unwrap().trim()
    );
}

#[test]
fn signed_invalid_definition_action_keeps_an_inert_decodable_record() {
    let mut fixture = Fixture::new();
    let id = fixture.definition("en");
    let event = jvc_core::verify_envelope(fixture.events[0].as_bytes()).unwrap();
    let mut header = event.header().clone();
    header.action["unexpected"] = json!(true);
    let signed = sign_header(&[9; 32], header).unwrap();
    let compact = jvc_runtime::extract_host_record_bytes(
        &signed.canonical_envelope().unwrap(),
        Some(fixture.bodies[&id].as_bytes()),
    )
    .unwrap();
    let value: Value = serde_json::from_slice(&compact).unwrap();
    assert_eq!(value["version"], jvc_runtime::HOST_RECORD_VERSION);
    assert_eq!(value["action_valid"], false);
    assert_eq!(value["body_status"], "invalid");
    assert!(value["package"]["body"].is_null());
    let options = canonical_value(
        &json!({"selected_view":"jve1:".to_owned()+&"0".repeat(64),"import_selections":{}}),
    )
    .unwrap();
    let mut builder = jvc_runtime::EvaluationSessionBuilder::new(&options).unwrap();
    builder.add_host_verified_record(&compact).unwrap();
}

#[test]
fn runtime_accepts_selection_above_200000_ids_and_multiple_selections() {
    let mut large_ids: Vec<String> = (0..200_005usize)
        .map(|i| format!("jve1:{i:064x}"))
        .collect();
    large_ids.sort();
    let selection_a =
        jvc_core::hash_id("sha256:", b"", &canonical_value(&json!(large_ids)).unwrap());
    let small_ids = vec![format!("jve1:{:064x}", 999_999usize)];
    let selection_b =
        jvc_core::hash_id("sha256:", b"", &canonical_value(&json!(small_ids)).unwrap());
    let options = canonical_value(&json!({
        "selected_view": format!("jve1:{}", "0".repeat(64)),
        "import_selections": {
            selection_a: large_ids,
            selection_b: small_ids,
        }
    }))
    .unwrap();
    let builder = jvc_runtime::EvaluationSessionBuilder::new(&options).unwrap();
    let session = builder.finish();
    assert!(session.state().is_ok());
}

#[path = "support/resolver_cases.rs"]
mod resolver_cases;

#[path = "support/session_preparation.rs"]
mod session_preparation;

#[path = "support/word_results.rs"]
mod word_results;

#[path = "support/account_export.rs"]
mod account_export;
