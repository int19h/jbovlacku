//! Compares ranking from the full evaluation with ranking from the ranking
//! inputs. `scripts/personal-view-parity.ts` starts it.
//!
//! Arguments: an evaluation file, a file with `[{"label", "overlay"}]`, a file
//! with word IDs, and the number and the count of the shards.
use jvc_runtime::rank_word_state;
use jvc_state::{Evaluation, RankingBase, WordInputs};
use serde::{Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::{collections::BTreeMap, fs::File, io::BufReader, rc::Rc};

fn read<T: DeserializeOwned>(path: &str) -> T {
    serde_json::from_reader(BufReader::new(File::open(path).unwrap())).unwrap()
}
/// The value after the wire, and its encoded size.
fn over_the_wire<T: Serialize + DeserializeOwned>(value: &T) -> (T, usize) {
    let bytes = serde_json::to_vec(value).unwrap();
    (serde_json::from_slice(&bytes).unwrap(), bytes.len())
}
fn has_weight(ranking: &Value) -> bool {
    ranking["scores"].as_array().unwrap().iter().any(|score| {
        ["support", "opposition"]
            .iter()
            .any(|side| score[side][1]["numerator"] != "0")
    })
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [evaluation, overlays, words, shard, shards] = args.as_slice() else {
        panic!("Pass EVALUATION OVERLAYS WORDS SHARD SHARDS.");
    };
    let full: Evaluation = read(evaluation);
    let overlays: Vec<Value> = read(overlays);
    let words: Vec<String> = read(words);
    let (shard, shards): (usize, usize) = (shard.parse().unwrap(), shards.parse().unwrap());

    let (base, base_bytes) = over_the_wire::<RankingBase>(&full.ranking_base());
    let mut largest = 0;
    let mut different = Vec::new();
    let mut counts: BTreeMap<&str, BTreeMap<&str, usize>> = BTreeMap::new();
    for word in words.iter().skip(shard).step_by(shards) {
        let (inputs, bytes) = over_the_wire::<WordInputs>(&full.word_inputs(word));
        largest = largest.max(bytes);
        let small = Evaluation::from_ranking_inputs(&base, word, &inputs).unwrap();
        let mut site = None;
        for entry in &overlays {
            let label = entry["label"].as_str().unwrap();
            let rank = |evaluation: &Evaluation| {
                let overlay = Some(entry["overlay"].clone()).filter(|value| !value.is_null());
                let scoped = evaluation.with_overlay(overlay.map(Rc::new), |issuer| {
                    evaluation.lifecycle.is_suspended(issuer)
                });
                rank_word_state(&scoped, word, Some(64))
            };
            let (expected, actual) = (rank(&full), rank(&small));
            let row = counts.entry(label).or_default();
            *row.entry("compared").or_default() += 1;
            if expected != actual {
                *row.entry("different").or_default() += 1;
                different.push(json!({"overlay": label, "word": word}));
            }
            // The first overlay is the site view.
            let scores = expected
                .as_ref()
                .ok()
                .map(|ranking| ranking["scores"].clone());
            if *site.get_or_insert_with(|| scores.clone()) != scores {
                *row.entry("unlike_site").or_default() += 1;
            }
            let kind = match &expected {
                Err(_) => "failed",
                Ok(ranking) if has_weight(ranking) => "with_weight",
                Ok(ranking) if ranking["scores"] == json!([]) => "without_scores",
                Ok(_) => "without_weight",
            };
            *row.entry(kind).or_default() += 1;
        }
    }
    println!(
        "{}",
        json!({"base_bytes": base_bytes, "largest_word_input_bytes": largest,
            "overlays": counts, "different": different})
    );
}
