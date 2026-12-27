use std::collections::HashMap;
use tinyjson::JsonValue;

pub type JsonMap = HashMap<String, JsonValue>;

pub const MAX_JSON_DEPTH: usize = 32;

/// Iterative nesting-depth guard run before `tinyjson`'s recursive parser so deeply nested
/// `{` / `[` frames cannot overflow the stack.
pub fn check_json_depth(line: &str, max_depth: usize) -> Result<(), String> {
    let mut depth = 0usize;
    let mut in_string = false;
    let mut escaped = false;
    for b in line.bytes() {
        if in_string {
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == b'"' {
                in_string = false;
            }
            continue;
        }
        match b {
            b'"' => in_string = true,
            b'{' | b'[' => {
                depth += 1;
                if depth > max_depth {
                    return Err(format!("JSON nesting depth exceeds limit ({max_depth})"));
                }
            }
            b'}' | b']' => {
                depth = depth.saturating_sub(1);
            }
            _ => {}
        }
    }
    Ok(())
}

pub fn parse_object(line: &str) -> Result<JsonMap, String> {
    check_json_depth(line, MAX_JSON_DEPTH)?;
    let val: JsonValue = line
        .parse()
        .map_err(|e| format!("Malformed JSON frame: {e:?}"))?;
    match val {
        JsonValue::Object(map) => Ok(map),
        _ => Err("JSON frame must be an object".to_string()),
    }
}

pub fn stringify_value(val: &JsonValue) -> String {
    val.stringify().unwrap_or_else(|_| "{}".to_string())
}

pub fn j_str<S: Into<String>>(s: S) -> JsonValue {
    JsonValue::String(s.into())
}

pub fn j_bool(b: bool) -> JsonValue {
    JsonValue::Boolean(b)
}

pub fn j_i64(n: i64) -> JsonValue {
    JsonValue::Number(n as f64)
}

pub fn j_u64(n: u64) -> JsonValue {
    JsonValue::Number(n as f64)
}

pub fn j_u32(n: u32) -> JsonValue {
    JsonValue::Number(n as f64)
}

pub fn j_null() -> JsonValue {
    JsonValue::Null
}

pub fn j_arr(items: Vec<JsonValue>) -> JsonValue {
    JsonValue::Array(items)
}

pub fn j_obj(entries: Vec<(&str, JsonValue)>) -> JsonValue {
    let mut map = HashMap::with_capacity(entries.len());
    for (k, v) in entries {
        map.insert(k.to_string(), v);
    }
    JsonValue::Object(map)
}

pub fn get_str<'a>(map: &'a JsonMap, key: &str) -> Option<&'a str> {
    match map.get(key) {
        Some(JsonValue::String(s)) => Some(s.as_str()),
        _ => None,
    }
}

pub fn get_bool(map: &JsonMap, key: &str) -> Option<bool> {
    match map.get(key) {
        Some(JsonValue::Boolean(b)) => Some(*b),
        _ => None,
    }
}

pub fn get_u64(map: &JsonMap, key: &str) -> Option<u64> {
    match map.get(key) {
        Some(JsonValue::Number(n)) if n.is_finite() && *n >= 0.0 && n.fract() == 0.0 => {
            Some(*n as u64)
        }
        Some(JsonValue::String(s)) => s.parse::<u64>().ok(),
        _ => None,
    }
}

pub fn get_u32(map: &JsonMap, key: &str) -> Option<u32> {
    get_u64(map, key).and_then(|v| u32::try_from(v).ok())
}

pub fn get_obj<'a>(map: &'a JsonMap, key: &str) -> Option<&'a JsonMap> {
    match map.get(key) {
        Some(JsonValue::Object(obj)) => Some(obj),
        _ => None,
    }
}

pub fn get_str_array(map: &JsonMap, key: &str) -> Option<Vec<String>> {
    match map.get(key) {
        Some(JsonValue::Array(arr)) => {
            let mut out = Vec::with_capacity(arr.len());
            for item in arr {
                match item {
                    JsonValue::String(s) => out.push(s.clone()),
                    _ => return None,
                }
            }
            Some(out)
        }
        _ => None,
    }
}

pub fn ok_response(id: u64, value: JsonValue) -> JsonValue {
    j_obj(vec![
        ("protocolVersion", j_u32(1)),
        ("id", j_u64(id)),
        ("ok", j_bool(true)),
        ("value", value),
    ])
}

pub fn err_response(id: u64, code: &str, message: &str) -> JsonValue {
    j_obj(vec![
        ("protocolVersion", j_u32(1)),
        ("id", j_u64(id)),
        ("ok", j_bool(false)),
        (
            "error",
            j_obj(vec![("code", j_str(code)), ("message", j_str(message))]),
        ),
    ])
}
