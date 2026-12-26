use jvc_core::*;
use serde_json::{Value, json};
use std::collections::BTreeMap;

fn fixture() -> Value {
    parse_json(include_bytes!("fixtures/place-conversion-v1.json")).unwrap()
}

fn find_vector<'a>(vectors: &'a [Value], id: &str) -> &'a Value {
    vectors
        .iter()
        .find(|row| row["id"].as_str() == Some(id))
        .unwrap_or_else(|| panic!("missing vector {id}"))
}

fn definition_header(body: &Value) -> Header {
    let bytes = canonical_value(body).unwrap();
    Header {
        version: 1,
        issuer: identity_from_seed(&[41; 32]),
        previous: vec![],
        nonce: "00".repeat(16),
        action: json!({
            "kind": "definition.publish",
            "word": word_id(&body["word"]).unwrap(),
            "language": body["language"],
            "parents": [],
            "origin": "native",
        }),
        content: Some(ContentDescriptor {
            hash: hash_id("sha256:", b"", &bytes),
            bytes: bytes.len() as u64,
        }),
    }
}

#[test]
fn shared_vectors_match_hand_written_expectations() {
    assert_eq!(PLACE_CONVERSION_RULE, "place-conversion-v1");
    assert_eq!(conversion_place("se"), Some(2));
    assert_eq!(conversion_place("te"), Some(3));
    assert_eq!(conversion_place("ve"), Some(4));
    assert_eq!(conversion_place("xe"), Some(5));
    assert_eq!(conversion_place("SE"), None);
    assert_eq!(conversion_place("zu'e"), None);
    assert_eq!(conversion_place(""), None);

    let data = fixture();
    let vectors = data["vectors"].as_array().unwrap();
    assert!(!vectors.is_empty());

    for row in vectors {
        let id = row["id"].as_str().unwrap();
        let op = row["op"].as_str().unwrap();
        let input = &row["input"];
        let snapshot = input.clone();
        match op {
            "virtual_definition_id" => match virtual_definition_id(input) {
                Ok(actual) => {
                    let canonical =
                        String::from_utf8(canonical_value(&Value::String(actual)).unwrap())
                            .unwrap();
                    assert_eq!(Some(canonical.as_str()), row["expected"].as_str(), "{id}");
                }
                Err(error) => {
                    assert_eq!(Some(error.code.as_str()), row["error"].as_str(), "{id}");
                }
            },
            "applicable_conversions" => {
                if row["valid_body"].as_bool() == Some(true) {
                    validate_body(&definition_header(input), input)
                        .unwrap_or_else(|e| panic!("{id} invalid test body: {e}"));
                }
                let actual = applicable_conversions(input);
                let canonical =
                    String::from_utf8(canonical_value(&json!(actual)).unwrap()).unwrap();
                assert_eq!(Some(canonical.as_str()), row["expected"].as_str(), "{id}");
                if row["valid_body"].as_bool() == Some(true) {
                    let interpreted = interpret_definition(input);
                    assert_eq!(
                        applicable_conversions(&interpreted),
                        actual,
                        "{id} interpreted"
                    );
                }
            }
            "convert_definition" => {
                let conversion = row["conversion"].as_str().unwrap();
                match convert_definition(input, conversion) {
                    Ok(actual) => {
                        let keys: Vec<&str> = actual
                            .as_object()
                            .unwrap()
                            .keys()
                            .map(String::as_str)
                            .collect();
                        assert_eq!(
                            keys,
                            vec![
                                "frame", "glosses", "language", "notes", "operands", "text", "word"
                            ],
                            "{id} keys"
                        );
                        let canonical =
                            String::from_utf8(canonical_value(&actual).unwrap()).unwrap();
                        assert_eq!(Some(canonical.as_str()), row["expected"].as_str(), "{id}");
                    }
                    Err(error) => {
                        assert_eq!(Some(error.code.as_str()), row["error"].as_str(), "{id}");
                    }
                }
            }
            other => panic!("unknown vector op {other}"),
        }
        assert_eq!(input, &snapshot, "{id} mutated input");
    }
}

#[test]
fn t1_format_vector_and_distinct_changes() {
    let data = fixture();
    let vectors = data["vectors"].as_array().unwrap();
    let first = virtual_definition_id(&find_vector(vectors, "t1-format-vector")["input"]).unwrap();
    let second = virtual_definition_id(&find_vector(vectors, "t1-changed-base")["input"]).unwrap();
    let third =
        virtual_definition_id(&find_vector(vectors, "t1-changed-conversion")["input"]).unwrap();
    assert_eq!(
        first,
        "jvv1:621af66a8812cbb27dcdeb5bf42f35b6f9ee9aca6a46a9e04775ad70971c2756"
    );
    assert_ne!(first, second);
    assert_ne!(first, third);
    assert_ne!(second, third);
}

#[test]
fn t5_and_t6_every_named_exchange_site_and_every_unchanged_field() {
    let data = fixture();
    let vectors = data["vectors"].as_array().unwrap();
    let fixed_base = &find_vector(vectors, "t5-t6-fixed-5-te")["input"];
    let variadic_base = &find_vector(vectors, "t5-t6-variadic-5-te")["input"];
    validate_body(&definition_header(fixed_base), fixed_base).unwrap();
    validate_body(&definition_header(variadic_base), variadic_base).unwrap();

    let fixed = convert_definition(fixed_base, "te").unwrap();
    let variadic = convert_definition(variadic_base, "te").unwrap();
    let swapped = json!([3, " ", 1, " ", 2]);

    // T5: 11 assertions, one for each named exchange site in Contract 3.
    assert_eq!(fixed["text"][0], swapped, "site 1: text");
    assert_eq!(fixed["notes"][0], swapped, "site 2: notes");
    assert_eq!(
        fixed["frame"]["constraints"][0][0], swapped,
        "site 3: frame.constraints"
    );
    assert_eq!(
        fixed["frame"]["places"][2]["description"][0], swapped,
        "site 4: frame.places.description"
    );
    assert_eq!(
        fixed["frame"]["places"][2]["constraints"][0][0], swapped,
        "site 5: frame.places.constraints"
    );
    assert_eq!(
        fixed["frame"]["places"][2]["defaults"][0]["condition"][0], swapped,
        "site 6: frame.places.defaults.condition"
    );
    assert_eq!(
        fixed["frame"]["places"][2]["defaults"][0]["explanation"][0], swapped,
        "site 7: frame.places.defaults.explanation"
    );
    assert_eq!(
        fixed["frame"]["places"][2]["type_hints"][0]["note"][0], swapped,
        "site 8: frame.places.type_hints.note"
    );
    assert_eq!(
        variadic["frame"]["tail"]["description"][0], swapped,
        "site 9: frame.tail.description"
    );
    assert_eq!(
        variadic["frame"]["tail"]["type_hints"][0]["note"][0], swapped,
        "site 10: frame.tail.type_hints.note"
    );
    assert_eq!(
        fixed["operands"][0]["description"][0], swapped,
        "site 11: operands.description"
    );

    // T6: one assertion for each value that must stay unchanged.
    assert_eq!(
        fixed["frame"]["places"][2]["derivation"][0]["place"],
        json!(1),
        "unchanged: derivation[0].place = 1"
    );
    assert_eq!(
        fixed["frame"]["places"][1]["derivation"][0]["place"],
        json!(3),
        "unchanged: derivation[0].place = 3"
    );
    assert_eq!(
        fixed["frame"]["places"][2]["type_hints"][0]["alternatives"][0]["relation_arity"]["count"],
        json!(3),
        "unchanged: relation_arity.count"
    );
    assert_eq!(
        fixed["operands"][0]["cardinality"]["minimum"],
        json!(1),
        "unchanged: operands[0].cardinality.minimum"
    );
    assert_eq!(
        fixed["operands"][0]["cardinality"]["maximum"],
        json!(3),
        "unchanged: operands[0].cardinality.maximum"
    );
    assert_eq!(fixed["text"][1][0], json!("1"), "unchanged: string node 1");
    assert_eq!(fixed["text"][1][2], json!("3"), "unchanged: string node 3");
    assert_eq!(
        fixed["text"][2][0],
        json!({"code": "x1 x3"}),
        "unchanged: code node"
    );
    assert_eq!(
        fixed["text"][2][2]["label"],
        json!("x1 x3"),
        "unchanged: word link label"
    );
    assert_eq!(
        fixed["text"][2][4]["label"],
        json!("x1 x3"),
        "unchanged: url link label"
    );
    assert_eq!(
        variadic["frame"]["arity"]["minimum"],
        json!(3),
        "unchanged: variadic arity.minimum"
    );
    assert_eq!(
        variadic["frame"]["tail"]["from"],
        json!(6),
        "unchanged: variadic tail.from"
    );
}

#[test]
fn t8_and_t9_and_t10_places_glosses_and_canonical_equality() {
    let data = fixture();
    let vectors = data["vectors"].as_array().unwrap();

    // T8: context 1, 3, 6 with te, and fixed 5 with xe.
    let ctx_base = &find_vector(vectors, "t8-context-1-3-6-te")["input"];
    let ctx_out = convert_definition(ctx_base, "te").unwrap();
    let indices: Vec<u64> = ctx_out["frame"]["places"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| p["index"].as_u64().unwrap())
        .collect();
    assert_eq!(indices, vec![1, 3, 6]);
    assert_eq!(
        ctx_out["frame"]["places"][0]["description"],
        ctx_base["frame"]["places"][1]["description"]
    );
    assert_eq!(
        ctx_out["frame"]["places"][1]["description"],
        ctx_base["frame"]["places"][0]["description"]
    );
    assert_eq!(
        ctx_out["frame"]["places"][2],
        ctx_base["frame"]["places"][2]
    );

    let xe_base = &find_vector(vectors, "t8-fixed-5-xe")["input"];
    let xe_out = convert_definition(xe_base, "xe").unwrap();
    for slot in [1usize, 2, 3] {
        assert_eq!(
            xe_out["frame"]["places"][slot],
            xe_base["frame"]["places"][slot],
            "place index {}",
            slot + 1
        );
    }

    // T9: top-level glosses come only from base place k, while moved place keeps its glosses.
    let g_out = convert_definition(
        &find_vector(vectors, "t9-two-glosses-with-sense")["input"],
        "te",
    )
    .unwrap();
    assert_eq!(g_out["glosses"].as_array().unwrap().len(), 2);
    assert_eq!(g_out["frame"]["places"][0]["glosses"], g_out["glosses"]);

    let empty_out = convert_definition(
        &find_vector(vectors, "t9-empty-place-glosses-no-fallback")["input"],
        "te",
    )
    .unwrap();
    assert_eq!(empty_out["glosses"], json!([]));
    assert!(
        !canonical_value(&empty_out)
            .unwrap()
            .windows(4)
            .any(|w| w == b"sell")
    );

    // T10: signed omitted defaults and interpreted form produce byte-identical canonical JSON.
    let signed_base = &find_vector(vectors, "t10-signed-omitted-defaults")["input"];
    let interpreted_base = interpret_definition(signed_base);
    let from_signed = convert_definition(signed_base, "se").unwrap();
    let from_interpreted = convert_definition(&interpreted_base, "se").unwrap();
    assert_eq!(
        canonical_value(&from_signed).unwrap(),
        canonical_value(&from_interpreted).unwrap()
    );
}

#[test]
fn t11_reviewed_fixture_produces_61_valid_converted_bodies() {
    let carriers = include_str!(
        "../../../packages/core/test/fixtures/place-conversions-reviewed/carriers.jsonl"
    );
    let mut total = 0usize;
    let mut by_conversion: BTreeMap<String, usize> = BTreeMap::new();
    let mut records = 0usize;
    for line in carriers.lines() {
        let row = parse_json(line.as_bytes()).unwrap();
        records += 1;
        let base_body = &row["body"];
        for conversion in applicable_conversions(base_body) {
            let converted = convert_definition(base_body, conversion).unwrap();
            let mut candidate = base_body.clone();
            let target = candidate.as_object_mut().unwrap();
            for (key, value) in converted.as_object().unwrap() {
                target.insert(key.clone(), value.clone());
            }
            target.remove("legacy");
            let trimmed = omit_definition_defaults(&candidate);
            validate_body(&definition_header(&trimmed), &trimmed).unwrap_or_else(|e| {
                panic!(
                    "converted {} {} failed body validation: {e}",
                    conversion, base_body["word"]["spelling"]
                )
            });
            total += 1;
            *by_conversion.entry(conversion.to_owned()).or_default() += 1;
        }
    }
    assert_eq!(records, 30);
    assert_eq!(total, 61);
    assert_eq!(by_conversion.get("se"), Some(&30));
    assert_eq!(by_conversion.get("te"), Some(&18));
    assert_eq!(by_conversion.get("ve"), Some(&9));
    assert_eq!(by_conversion.get("xe"), Some(&4));
}

#[test]
fn t13_virtual_judgment_is_admitted_in_slice_3() {
    let base = format!("jve1:{}", "0".repeat(64));
    let descriptor = json!({
        "base": base,
        "conversion": "te",
        "rule": "place-conversion-v1",
    });
    let target = virtual_definition_id(&descriptor).unwrap();
    assert_eq!(virtual_definition_id_parts(&base, "te").unwrap(), target);
    let header = Header {
        version: 1,
        issuer: identity_from_seed(&[19; 32]),
        previous: vec![],
        nonce: "00".repeat(16),
        action: json!({
            "kind": "judgment.set",
            "target": target,
            "value": "bless",
            "virtual": descriptor,
        }),
        content: None,
    };
    let signed = sign_header(&[19; 32], header).unwrap();
    assert!(validate_action(signed.header()).is_ok());

    let native_body = parse_json(include_bytes!("fixtures/definition.json")).unwrap();
    assert_eq!(applicable_conversion_bits(&native_body), 0b0011);
    assert_eq!(conversion_names(0b0011), vec!["se", "te"]);
    assert!(frame_reviewed("native", &native_body));
    assert!(!frame_reviewed("import", &native_body));
    assert!(frame_reviewed(
        "import",
        &json!({"legacy": {"conversion": {"review": "reviewed"}}})
    ));
    assert!(!frame_reviewed(
        "import",
        &json!({"legacy": {"conversion": {"review": "unreviewed"}}})
    ));
}
