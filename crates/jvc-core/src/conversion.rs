//! Deterministic virtual definition identifiers and place-conversion projections.
use crate::{
    Error, Result, canonical_value, hash_id, interpret_definition, valid_id, validate_word_spelling,
};
use serde_json::{Map, Value, json};

pub const PLACE_CONVERSION_RULE: &str = "place-conversion-v1";
const VIRTUAL_DEFINITION_DOMAIN: &[u8] = b"jbovlacku-virtual-definition-v1\n";
const CONVERSIONS: [(&str, u64); 4] = [("se", 2), ("te", 3), ("ve", 4), ("xe", 5)];

/// 2, 3, 4, 5 for "se", "te", "ve", "xe". None for another string.
pub fn conversion_place(conversion: &str) -> Option<u64> {
    match conversion {
        "se" => Some(2),
        "te" => Some(3),
        "ve" => Some(4),
        "xe" => Some(5),
        _ => None,
    }
}

/// Bit flag 1, 2, 4, 8 for "se", "te", "ve", "xe". None for another string.
pub fn conversion_bit(conversion: &str) -> Option<u8> {
    match conversion {
        "se" => Some(1 << 0),
        "te" => Some(1 << 1),
        "ve" => Some(1 << 2),
        "xe" => Some(1 << 3),
        _ => None,
    }
}

const CONVERSION_NAME_LISTS: [&[&str]; 16] = [
    &[],
    &["se"],
    &["te"],
    &["se", "te"],
    &["ve"],
    &["se", "ve"],
    &["te", "ve"],
    &["se", "te", "ve"],
    &["xe"],
    &["se", "xe"],
    &["te", "xe"],
    &["se", "te", "xe"],
    &["ve", "xe"],
    &["se", "ve", "xe"],
    &["te", "ve", "xe"],
    &["se", "te", "ve", "xe"],
];

/// Static slice of conversion names present in a four-bit mask, in the order se, te, ve, xe.
pub fn conversion_names_slice(bits: u8) -> &'static [&'static str] {
    CONVERSION_NAME_LISTS[(bits & 0x0f) as usize]
}

/// Conversion names present in a four-bit mask, in the order se, te, ve, xe.
pub fn conversion_names(bits: u8) -> Vec<&'static str> {
    conversion_names_slice(bits).to_vec()
}

/// Fast `jvv1:` ID computation from validated or unvalidated `(base, conversion)` parts.
pub fn virtual_definition_id_parts(base: &str, conversion: &str) -> Result<String> {
    let bad = |message: &'static str| Error::new("virtual", message);
    if !valid_id(base, "jve1:") {
        return Err(bad("virtual descriptor base must use the jve1 prefix"));
    }
    if conversion_place(conversion).is_none() {
        return Err(bad(
            "virtual descriptor conversion must be se, te, ve, or xe",
        ));
    }
    let canonical = format!(
        "{{\"base\":\"{base}\",\"conversion\":\"{conversion}\",\"rule\":\"{PLACE_CONVERSION_RULE}\"}}"
    );
    Ok(hash_id(
        "jvv1:",
        VIRTUAL_DEFINITION_DOMAIN,
        canonical.as_bytes(),
    ))
}

/// Whether a valid `definition.publish` body carries a reviewed frame claim.
pub fn frame_reviewed(origin: &str, body: &Value) -> bool {
    match origin {
        "native" => true,
        "import" => {
            body.get("legacy")
                .and_then(|legacy| legacy.get("conversion"))
                .and_then(|conversion| conversion.get("review"))
                .and_then(Value::as_str)
                == Some("reviewed")
        }
        _ => false,
    }
}

/// The `jvv1:` ID. Err when the value is not an exact descriptor.
pub fn virtual_definition_id(descriptor: &Value) -> Result<String> {
    let bad = |message: &'static str| Error::new("virtual", message);
    let Some(object) = descriptor.as_object() else {
        return Err(bad("virtual descriptor must be an object"));
    };
    if object.len() != 3
        || !object.contains_key("base")
        || !object.contains_key("conversion")
        || !object.contains_key("rule")
    {
        return Err(bad(
            "virtual descriptor requires exact keys base, conversion, and rule",
        ));
    }
    let Some(base) = object["base"].as_str() else {
        return Err(bad("virtual descriptor base must be an event identifier"));
    };
    if !valid_id(base, "jve1:") {
        return Err(bad("virtual descriptor base must use the jve1 prefix"));
    }
    let Some(conversion) = object["conversion"].as_str() else {
        return Err(bad("virtual descriptor conversion must be a string"));
    };
    if conversion_place(conversion).is_none() {
        return Err(bad(
            "virtual descriptor conversion must be se, te, ve, or xe",
        ));
    }
    let Some(rule) = object["rule"].as_str() else {
        return Err(bad("virtual descriptor rule must be a string"));
    };
    if rule != PLACE_CONVERSION_RULE {
        return Err(bad("virtual descriptor rule is unsupported"));
    }
    let bytes =
        canonical_value(descriptor).map_err(|_| bad("virtual descriptor is not valid JSON"))?;
    Ok(hash_id("jvv1:", VIRTUAL_DEFINITION_DOMAIN, &bytes))
}

/// The permitted conversions, in the order se, te, ve, xe.
pub fn applicable_conversions(body: &Value) -> Vec<&'static str> {
    let Some(body_obj) = body.as_object() else {
        return Vec::new();
    };
    let Some(frame) = body_obj.get("frame").and_then(Value::as_object) else {
        return Vec::new();
    };
    if frame.get("role").and_then(Value::as_str) != Some("predicate") {
        return Vec::new();
    }
    let Some(base_spelling) = body_obj
        .get("word")
        .and_then(Value::as_object)
        .and_then(|word| word.get("spelling"))
        .and_then(Value::as_str)
    else {
        return Vec::new();
    };
    if base_spelling.len() > 253 {
        return Vec::new();
    }
    let places = match frame.get("places") {
        None => &[][..],
        Some(Value::Array(items)) => items.as_slice(),
        Some(_) => return Vec::new(),
    };
    let mut declared = [false; 6];
    for place in places {
        if let Some(index) = place
            .as_object()
            .and_then(|p| p.get("index"))
            .and_then(Value::as_u64)
            && (1..=5).contains(&index)
        {
            declared[index as usize] = true;
        }
    }
    if !declared[1] {
        return Vec::new();
    }
    let variadic_minimum = match frame.get("arity").and_then(Value::as_object) {
        Some(arity) if arity.get("mode").and_then(Value::as_str) == Some("variadic") => {
            let Some(minimum) = arity.get("minimum").and_then(Value::as_u64) else {
                return Vec::new();
            };
            Some(minimum)
        }
        _ => None,
    };
    let mut candidate = String::with_capacity(3 + base_spelling.len());
    let mut out = Vec::new();
    for (name, k) in CONVERSIONS {
        if !declared[k as usize] {
            continue;
        }
        if variadic_minimum.is_some_and(|minimum| k > minimum) {
            continue;
        }
        candidate.clear();
        candidate.push_str(name);
        candidate.push(' ');
        candidate.push_str(base_spelling);
        if validate_word_spelling(&candidate).is_ok() {
            out.push(name);
        }
    }
    out
}

/// Permitted conversions encoded as four bits (`se` = 1, `te` = 2, `ve` = 4, `xe` = 8).
pub fn applicable_conversion_bits(body: &Value) -> u8 {
    applicable_conversions(body)
        .into_iter()
        .fold(0u8, |acc, name| acc | conversion_bit(name).unwrap_or(0))
}

/// The converted content. Err when the conversion is not permitted.
pub fn convert_definition(body: &Value, conversion: &str) -> Result<Value> {
    let bad = |message: &'static str| Error::new("conversion", message);
    let Some(k) = conversion_place(conversion) else {
        return Err(bad("conversion must be se, te, ve, or xe"));
    };
    if !applicable_conversions(body).contains(&conversion) {
        return Err(bad("conversion is not permitted for this definition body"));
    }
    let mut interpreted = interpret_definition(body);
    let Some(object) = interpreted.as_object_mut() else {
        return Err(bad("definition body must be an object"));
    };
    let Some(base_spelling) = object
        .get("word")
        .and_then(Value::as_object)
        .and_then(|word| word.get("spelling"))
        .and_then(Value::as_str)
        .map(str::to_owned)
    else {
        return Err(bad("definition body requires word spelling"));
    };
    let Some(language) = object.remove("language") else {
        return Err(bad("definition body requires language"));
    };
    let Some(mut text) = object.remove("text") else {
        return Err(bad("definition body requires text"));
    };
    let mut notes = object
        .remove("notes")
        .unwrap_or_else(|| Value::Array(Vec::new()));
    let Some(mut frame) = object.remove("frame") else {
        return Err(bad("definition body requires frame"));
    };
    let mut operands = object
        .remove("operands")
        .unwrap_or_else(|| Value::Array(Vec::new()));

    swap_rich_text(&mut text, k);
    swap_rich_text(&mut notes, k);
    if let Some(items) = operands.as_array_mut() {
        for operand in items {
            if let Some(description) = operand
                .as_object_mut()
                .and_then(|o| o.get_mut("description"))
            {
                swap_rich_text(description, k);
            }
        }
    }

    let mut glosses = Value::Array(Vec::new());
    if let Some(frame_obj) = frame.as_object_mut() {
        if let Some(constraints) = frame_obj
            .get_mut("constraints")
            .and_then(Value::as_array_mut)
        {
            for item in constraints {
                swap_rich_text(item, k);
            }
        }
        if let Some(places) = frame_obj.get_mut("places").and_then(Value::as_array_mut) {
            for place in places.iter_mut() {
                let Some(place_obj) = place.as_object_mut() else {
                    continue;
                };
                let index = place_obj.get("index").and_then(Value::as_u64);
                if index == Some(k)
                    && let Some(place_glosses) = place_obj.get("glosses")
                {
                    glosses = place_glosses.clone();
                }
                match index {
                    Some(1) => {
                        place_obj.insert("index".into(), Value::from(k));
                    }
                    Some(n) if n == k => {
                        place_obj.insert("index".into(), Value::from(1u64));
                    }
                    _ => {}
                }
                if let Some(description) = place_obj.get_mut("description") {
                    swap_rich_text(description, k);
                }
                if let Some(constraints) = place_obj
                    .get_mut("constraints")
                    .and_then(Value::as_array_mut)
                {
                    for item in constraints {
                        swap_rich_text(item, k);
                    }
                }
                if let Some(defaults) = place_obj.get_mut("defaults").and_then(Value::as_array_mut)
                {
                    for default in defaults {
                        let Some(default_obj) = default.as_object_mut() else {
                            continue;
                        };
                        if let Some(condition) = default_obj.get_mut("condition") {
                            swap_rich_text(condition, k);
                        }
                        if let Some(explanation) = default_obj.get_mut("explanation") {
                            swap_rich_text(explanation, k);
                        }
                    }
                }
                swap_type_hint_notes(place_obj, k);
            }
            let place_index = |place: &Value| {
                place
                    .as_object()
                    .and_then(|p| p.get("index"))
                    .and_then(Value::as_u64)
                    .unwrap_or(u64::MAX)
            };
            for i in 1..places.len() {
                let mut j = i;
                while j > 0 && place_index(&places[j - 1]) > place_index(&places[j]) {
                    places.swap(j - 1, j);
                    j -= 1;
                }
            }
        }
        if let Some(tail_obj) = frame_obj.get_mut("tail").and_then(Value::as_object_mut) {
            if let Some(description) = tail_obj.get_mut("description") {
                swap_rich_text(description, k);
            }
            swap_type_hint_notes(tail_obj, k);
        }
    }

    let mut result = Map::with_capacity(7);
    result.insert(
        "word".into(),
        json!({
            "language": "jbo",
            "spelling": format!("{conversion} {base_spelling}"),
        }),
    );
    result.insert("language".into(), language);
    result.insert("text".into(), text);
    result.insert("frame".into(), frame);
    result.insert("operands".into(), operands);
    result.insert("glosses".into(), glosses);
    result.insert("notes".into(), notes);
    Ok(Value::Object(result))
}

fn swap_type_hint_notes(parent: &mut Map<String, Value>, k: u64) {
    if let Some(hints) = parent.get_mut("type_hints").and_then(Value::as_array_mut) {
        for hint in hints {
            if let Some(note) = hint.as_object_mut().and_then(|h| h.get_mut("note")) {
                swap_rich_text(note, k);
            }
        }
    }
}

fn swap_rich_text(value: &mut Value, k: u64) {
    let Some(paragraphs) = value.as_array_mut() else {
        return;
    };
    for paragraph in paragraphs {
        let Some(nodes) = paragraph.as_array_mut() else {
            continue;
        };
        for node in nodes {
            match node.as_u64() {
                Some(1) => *node = Value::from(k),
                Some(n) if n == k => *node = Value::from(1u64),
                _ => {}
            }
        }
    }
}
