//! One word calculates each different graph once, also a graph that fails.
use super::*;
use jvc_rank::Limits;
use jvc_state::Evaluation;
use std::cell::Cell;

thread_local! {
    pub static GRAPH_ATTEMPTS: Cell<usize> = const { Cell::new(0) };
}
const PROFILES: [&str; 2] = ["simple-routes-shun-v1", "simple-routes-bounds-v1"];
const FAILING: [&str; 4] = ["en", "fr", "de", "nl"];

fn word() -> String {
    format!("jvw1:{:064x}", 1)
}
fn definition(n: usize) -> String {
    format!("jve1:{n:064x}")
}
fn rafsi() -> String {
    format!("jvr1:{:064x}", 1)
}

/// The root heeds three people in four languages and for rafsi. "de" and "nl"
/// have the same heeds, and one different shun each. In "eo" the root heeds one
/// person, and nobody judges the two definitions.
fn evaluation(calculation: &str, languages: &[&str]) -> Evaluation {
    let ratio = |numerator: i64| json!({"numerator": numerator, "denominator": 1});
    let rule = |actor: &str, subject: &str, kind: &str, language: &str, value: &str| json!({"actor": actor, "subject": subject, "scope": {"kind": kind, "word": "*", "language": language}, "values": [value]});
    let mut trust = vec![
        rule("root", "ann", "*", "eo", "heed"),
        rule("ann", "cid", "*", "de", "shun"),
        rule("bob", "cid", "*", "nl", "shun"),
    ];
    for subject in ["ann", "bob", "cid"] {
        trust.push(rule("root", subject, "rafsi", "*", "heed"));
        for language in FAILING {
            trust.push(rule("root", subject, "*", language, "heed"));
        }
    }
    let mut publications = vec![json!({
        "id": definition(99), "kind": "rafsi.publish", "language": null, "assignment": rafsi(),
        "eligible": "eligible", "content_available": true, "status": "active", "effective": true,
    })];
    let mut judgments = json!({ rafsi(): {"ann": "bless"} });
    for (position, language) in languages.iter().enumerate() {
        for n in [2 * position + 1, 2 * position + 2] {
            publications.push(json!({
                "id": definition(n), "kind": "definition.publish", "language": language,
                "assignment": null, "eligible": "eligible", "content_available": true,
                "status": "active", "effective": true, "imported": n % 2 == 0,
            }));
            if *language != "eo" {
                judgments[definition(n)] = json!({"ann": "bless"});
            }
        }
    }
    let base = json!({
        "version": 2, "view": "view", "available": true, "reasons": [],
        "policy": {
            "calculation": calculation, "H": ratio(3), "alpha": {"numerator": 1, "denominator": 2},
            "work": 1000, "roots": [{"identity": "root", "q": ratio(1)}], "excluded": [],
        },
        "key_actor": {}, "suspended": {}, "trust": trust,
    });
    let inputs = json!({
        "version": 2, "publications": publications, "judgments": judgments, "trust": [],
    });
    Evaluation::from_ranking_inputs(
        &serde_json::from_value(base).unwrap(),
        &word(),
        &serde_json::from_value(inputs).unwrap(),
    )
    .unwrap()
}
fn rank(evaluation: &Evaluation, limits: &Limits, failed_bytes: usize) -> (String, usize) {
    GRAPH_ATTEMPTS.set(0);
    let result =
        rank_word_with_limits(evaluation, &word(), Some(64), &[], limits, failed_bytes).unwrap();
    (result.to_string(), GRAPH_ATTEMPTS.get())
}
fn all_languages() -> Vec<&'static str> {
    FAILING.into_iter().chain(["eo"]).collect()
}

#[test]
fn a_failed_graph_is_calculated_once_and_leaves_the_other_scores() {
    let limits = Limits {
        max_edges: 2,
        ..Limits::default()
    };
    // Shuns are a part of the graph in one profile only.
    for (calculation, different_graphs) in PROFILES.into_iter().zip([4, 2]) {
        let evaluation = evaluation(calculation, &all_languages());
        let (bytes, attempts) = rank(&evaluation, &limits, usize::MAX);
        assert_eq!(attempts, different_graphs, "{calculation}");

        let result: Value = serde_json::from_str(&bytes).unwrap();
        let unavailable: Vec<_> = (1..=8).map(definition).chain([rafsi()]).collect();
        assert_eq!(result["unavailable_scores"], json!(unavailable));
        assert_eq!(result["layers"], json!([[definition(9), definition(10)]]));
        assert_eq!(result["calculation"]["exact"], false);
        // Only the successful graph counts as work.
        let (alone, _) = rank(&self::evaluation(calculation, &["eo"]), &limits, usize::MAX);
        let alone: Value = serde_json::from_str(&alone).unwrap();
        assert!(alone["calculation"]["completed"].as_u64().unwrap() > 0);
        assert_eq!(
            result["calculation"]["completed"],
            alone["calculation"]["completed"]
        );

        // Without space for a failed graph, each context calculates it again.
        assert_eq!(rank(&evaluation, &limits, 0), (bytes, 6), "{calculation}");
    }
}

#[test]
fn a_failed_search_is_not_repeated_and_gives_no_calculation() {
    let limits = Limits {
        max_prefixes: 1,
        ..Limits::default()
    };
    for (calculation, different_graphs) in PROFILES.into_iter().zip([4, 2]) {
        let evaluation = evaluation(calculation, &all_languages());
        let (bytes, attempts) = rank(&evaluation, &limits, usize::MAX);
        assert_eq!(attempts, different_graphs, "{calculation}");
        let result: Value = serde_json::from_str(&bytes).unwrap();
        assert_eq!(result["calculation"], Value::Null);
        assert_eq!(result["unavailable_scores"].as_array().unwrap().len(), 11);
    }
}

#[test]
fn a_failed_rafsi_graph_keeps_the_starting_order_of_definitions() {
    let limits = Limits {
        max_edges: 2,
        ..Limits::default()
    };
    for calculation in PROFILES {
        let (bytes, attempts) = rank(&evaluation(calculation, &["eo"]), &limits, usize::MAX);
        assert_eq!(attempts, 2);
        let result: Value = serde_json::from_str(&bytes).unwrap();
        assert_eq!(result["unavailable_scores"], json!([rafsi()]));
        // The import has the later ID but comes first.
        assert_eq!(result["layers"], json!([[definition(2), definition(1)]]));
    }
}

#[test]
fn two_words_share_credit_but_keep_their_own_verdicts() {
    for profile in PROFILES {
        let source = evaluation(profile, &["en"]);
        let base = source.ranking_base();
        let ranker = PersonalRanker::new(&serde_json::to_vec(&base).unwrap()).unwrap();
        let mut inputs = source.word_inputs(&word());
        let mut results = Vec::new();
        GRAPH_ATTEMPTS.set(0);
        for n in 1..=2 {
            let id = format!("jvw1:{n:064x}");
            let bytes = serde_json::to_vec(&inputs).unwrap();
            results.push(ranker.rank(&id, &bytes, None, Some(64)).unwrap());
            inputs
                .judgments
                .get_mut(&definition(1))
                .unwrap()
                .insert("ann".into(), jvc_state::Judgment::Curse);
        }
        assert_ne!(results[0], results[1]);
        assert_eq!(GRAPH_ATTEMPTS.get(), 1);
    }
}

#[test]
#[should_panic(expected = "incomplete context targets")]
fn the_caller_must_supply_every_publication_of_the_word() {
    let source = evaluation(PROFILES[0], &["en"]);
    let context = jvc_state::Context {
        kind: "definition".into(),
        word: word(),
        language: Some("en".into()),
    };
    jvc_state::evaluate_context_with_targets(&source, &context, [], &BTreeSet::new());
}

#[test]
fn random_small_graphs_match_independent_word_calculations() {
    let mut seed = 241u32;
    let mut coin = || {
        seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
        seed >> 31 == 1
    };
    for profile in PROFILES {
        let source = evaluation(profile, &["en", "fr"]);
        for _ in 0..24 {
            let mut base = source.ranking_base();
            base.trust.retain(|_| coin());
            let ranker = PersonalRanker::new(&serde_json::to_vec(&base).unwrap()).unwrap();
            for n in 1..=4 {
                let id = format!("jvw1:{n:064x}");
                let mut inputs = source.word_inputs(&word());
                for judgments in inputs.judgments.values_mut() {
                    if coin() {
                        judgments.insert("ann".into(), jvc_state::Judgment::Curse);
                    }
                    if coin() {
                        judgments.insert("visitor".into(), jvc_state::Judgment::Bless);
                    }
                }
                let evaluation = Evaluation::from_ranking_inputs(&base, &id, &inputs).unwrap();
                let limit = Some(n % 3);
                let expected = rank_word_state(&evaluation, &id, limit).unwrap();
                let bytes = serde_json::to_vec(&inputs).unwrap();
                let actual = ranker.rank(&id, &bytes, None, limit).unwrap();
                assert_eq!(actual, expected.to_string());
            }
        }
    }
}

#[test]
fn a_failed_search_is_shared_across_words() {
    let limits = Limits {
        max_prefixes: 1,
        ..Limits::default()
    };
    for profile in PROFILES {
        let source = evaluation(profile, &["en"]);
        let base = source.ranking_base();
        let inputs = source.word_inputs(&word());
        GRAPH_ATTEMPTS.set(0);
        for n in 1..=2 {
            let id = format!("jvw1:{n:064x}");
            let evaluation = Evaluation::from_ranking_inputs(&base, &id, &inputs).unwrap();
            let result =
                rank_word_with_limits(&evaluation, &id, None, &[], &limits, usize::MAX).unwrap();
            assert_eq!(result["calculation"], Value::Null);
        }
        assert_eq!(GRAPH_ATTEMPTS.get(), 1);
    }
}
