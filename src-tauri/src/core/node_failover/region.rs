use std::collections::HashSet;

pub const MAX_FALLBACK_COUNTRIES: usize = 2;

pub fn normalize_country_code(raw: &str) -> Option<String> {
    let trimmed = raw.trim().to_ascii_uppercase();
    if trimmed.len() == 2 && trimmed.bytes().all(|b| b.is_ascii_uppercase()) {
        return Some(if trimmed == "UK" { "GB".to_owned() } else { trimmed });
    }
    None
}

pub fn country_flag_emoji(code: &str) -> String {
    let bytes = code.as_bytes();
    if bytes.len() != 2 || !bytes.iter().all(u8::is_ascii_uppercase) {
        return "🌐".to_owned();
    }
    let first = char::from_u32(0x1F1E6 + u32::from(bytes[0] - b'A'));
    let second = char::from_u32(0x1F1E6 + u32::from(bytes[1] - b'A'));
    match (first, second) {
        (Some(a), Some(b)) => {
            let mut s = String::with_capacity(8);
            s.push(a);
            s.push(b);
            s
        }
        _ => "🌐".to_owned(),
    }
}

pub fn country_display_name(code: &str, zh: bool) -> String {
    let pair = match code {
        "JP" => ("日本", "Japan"),
        "US" => ("美国", "United States"),
        "SG" => ("新加坡", "Singapore"),
        "HK" => ("香港", "Hong Kong"),
        "TW" => ("台湾", "Taiwan"),
        "DE" => ("德国", "Germany"),
        "GB" => ("英国", "United Kingdom"),
        "KR" => ("韩国", "South Korea"),
        "SE" => ("瑞典", "Sweden"),
        "MO" => ("澳门", "Macau"),
        "TH" => ("泰国", "Thailand"),
        "TR" => ("土耳其", "Turkey"),
        "CA" => ("加拿大", "Canada"),
        "AU" => ("澳大利亚", "Australia"),
        "FR" => ("法国", "France"),
        "NL" => ("荷兰", "Netherlands"),
        "IN" => ("印度", "India"),
        "RU" => ("俄罗斯", "Russia"),
        "MY" => ("马来西亚", "Malaysia"),
        "VN" => ("越南", "Vietnam"),
        "CH" => ("瑞士", "Switzerland"),
        "IT" => ("意大利", "Italy"),
        "ES" => ("西班牙", "Spain"),
        "BR" => ("巴西", "Brazil"),
        "AR" => ("阿根廷", "Argentina"),
        "PL" => ("波兰", "Poland"),
        "FI" => ("芬兰", "Finland"),
        "IE" => ("爱尔兰", "Ireland"),
        "NO" => ("挪威", "Norway"),
        "AE" => ("阿联酋", "UAE"),
        "PH" => ("菲律宾", "Philippines"),
        "ID" => ("印尼", "Indonesia"),
        "NZ" => ("新西兰", "New Zealand"),
        "MX" => ("墨西哥", "Mexico"),
        "ZA" => ("南非", "South Africa"),
        "UA" => ("乌克兰", "Ukraine"),
        "IL" => ("以色列", "Israel"),
        _ => return code.to_owned(),
    };
    if zh { pair.0 } else { pair.1 }.to_owned()
}

const COUNTRY_KEYWORDS: &[(&str, &[&str])] = &[
    ("JP", &["日本", "东京", "大阪", "japan", "tokyo", "osaka"]),
    ("HK", &["香港", "hong kong", "hongkong"]),
    ("TW", &["台湾", "台灣", "台北", "taiwan", "taipei"]),
    ("SG", &["新加坡", "狮城", "singapore"]),
    (
        "US",
        &[
            "美国",
            "美國",
            "洛杉矶",
            "圣何塞",
            "西雅图",
            "硅谷",
            "纽约",
            "芝加哥",
            "达拉斯",
            "凤凰城",
            "united states",
            "america",
            "los angeles",
            "san jose",
            "seattle",
            "silicon valley",
            "new york",
        ],
    ),
    ("KR", &["韩国", "韓國", "首尔", "korea", "seoul"]),
    ("GB", &["英国", "英國", "伦敦", "united kingdom", "britain", "london"]),
    ("DE", &["德国", "德國", "法兰克福", "germany", "frankfurt"]),
    ("FR", &["法国", "法國", "巴黎", "france", "paris"]),
    ("NL", &["荷兰", "荷蘭", "阿姆斯特丹", "netherlands", "amsterdam"]),
    ("CA", &["加拿大", "多伦多", "温哥华", "canada", "toronto", "vancouver"]),
    ("AU", &["澳大利亚", "澳洲", "悉尼", "australia", "sydney"]),
    ("MO", &["澳门", "澳門", "macau", "macao"]),
    ("TH", &["泰国", "泰國", "曼谷", "thailand", "bangkok"]),
    ("TR", &["土耳其", "伊斯坦布尔", "turkey", "istanbul"]),
    ("SE", &["瑞典", "斯德哥尔摩", "sweden", "stockholm"]),
    ("IN", &["印度", "孟买", "india", "mumbai"]),
    ("RU", &["俄罗斯", "俄羅斯", "莫斯科", "russia", "moscow"]),
    ("MY", &["马来西亚", "馬來西亞", "吉隆坡", "malaysia"]),
    ("VN", &["越南", "胡志明", "vietnam"]),
    ("CH", &["瑞士", "苏黎世", "switzerland", "zurich"]),
    ("IT", &["意大利", "米兰", "italy", "milan"]),
    ("ES", &["西班牙", "马德里", "spain", "madrid"]),
    ("BR", &["巴西", "圣保罗", "brazil"]),
    ("AR", &["阿根廷", "argentina"]),
    ("PL", &["波兰", "poland"]),
    ("FI", &["芬兰", "finland"]),
    ("IE", &["爱尔兰", "ireland"]),
    ("NO", &["挪威", "norway"]),
    ("AE", &["阿联酋", "迪拜", "dubai", "emirates"]),
    ("PH", &["菲律宾", "philippines"]),
    ("ID", &["印尼", "印度尼西亚", "indonesia"]),
    ("NZ", &["新西兰", "new zealand"]),
];

const TOKEN_ISO_MAP: &[(&str, &str)] = &[
    ("JP", "JP"),
    ("JPN", "JP"),
    ("HK", "HK"),
    ("HKG", "HK"),
    ("SG", "SG"),
    ("SGP", "SG"),
    ("TW", "TW"),
    ("TWN", "TW"),
    ("US", "US"),
    ("USA", "US"),
    ("UK", "GB"),
    ("GB", "GB"),
    ("GBR", "GB"),
    ("DE", "DE"),
    ("DEU", "DE"),
    ("KR", "KR"),
    ("KOR", "KR"),
    ("FR", "FR"),
    ("FRA", "FR"),
    ("NL", "NL"),
    ("NLD", "NL"),
    ("CA", "CA"),
    ("CAN", "CA"),
    ("AU", "AU"),
    ("AUS", "AU"),
    ("MO", "MO"),
    ("MAC", "MO"),
    ("TH", "TH"),
    ("THA", "TH"),
    ("TR", "TR"),
    ("TUR", "TR"),
    ("SE", "SE"),
    ("SWE", "SE"),
    ("RU", "RU"),
    ("RUS", "RU"),
    ("MY", "MY"),
    ("MYS", "MY"),
    ("VN", "VN"),
    ("VNM", "VN"),
    ("CH", "CH"),
    ("CHE", "CH"),
    ("IT", "IT"),
    ("ES", "ES"),
    ("BR", "BR"),
    ("AR", "AR"),
    ("PL", "PL"),
    ("FI", "FI"),
    ("IE", "IE"),
    ("NO", "NO"),
    ("AE", "AE"),
    ("UAE", "AE"),
    ("PH", "PH"),
    ("NZ", "NZ"),
];

/// Detects a canonical ISO-3166 alpha-2 country/region code from a proxy node name.
/// Order: Unicode flag emoji -> Chinese/English region keywords -> boundary-delimited ASCII ISO tokens.
/// Two-letter ISO tokens require exact uppercase in the source name so ordinary English words like
/// `No`, `My`, or `It` in `No-Limit-US-01` are never misclassified as Norway / Malaysia / Italy.
pub fn detect_node_country_code(name: &str) -> Option<String> {
    // 1. Flag emoji pair (Regional Indicator Symbols U+1F1E6..=U+1F1FF).
    let mut prev_ri: Option<u8> = None;
    for ch in name.chars() {
        let cp = ch as u32;
        if (0x1F1E6..=0x1F1FF).contains(&cp) {
            let letter = u8::try_from(cp - 0x1F1E6).ok()? + b'A';
            if let Some(first) = prev_ri {
                let code = [first, letter];
                if let Ok(s) = std::str::from_utf8(&code) {
                    return normalize_country_code(s);
                }
            }
            prev_ri = Some(letter);
        } else {
            prev_ri = None;
        }
    }

    // 2. Chinese & English region/city names.
    let lower = name.to_ascii_lowercase();
    for (code, keywords) in COUNTRY_KEYWORDS {
        if keywords.iter().any(|kw| lower.contains(kw)) {
            return Some((*code).to_owned());
        }
    }

    // 3. Word-boundary ASCII ISO tokens: 2-letter tokens require exact uppercase to avoid English stop-word hits.
    for token in name.split(|c: char| !c.is_ascii_alphabetic()) {
        if token.len() == 2 {
            if !token.bytes().all(|b| b.is_ascii_uppercase()) {
                continue;
            }
            if let Some((_, canonical)) = TOKEN_ISO_MAP.iter().find(|(k, _)| *k == token) {
                return Some((*canonical).to_owned());
            }
        } else if token.len() == 3 {
            let upper = token.to_ascii_uppercase();
            if let Some((_, canonical)) = TOKEN_ISO_MAP.iter().find(|(k, _)| *k == upper.as_str()) {
                return Some((*canonical).to_owned());
            }
        }
    }

    None
}

pub fn normalize_fallback_countries<S: AsRef<str>>(primary: Option<&str>, raw: &[S]) -> Vec<String> {
    let primary_norm = primary.and_then(normalize_country_code);
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in raw {
        let Some(code) = normalize_country_code(item.as_ref()) else {
            continue;
        };
        if primary_norm.as_deref() == Some(code.as_str()) {
            continue;
        }
        if seen.insert(code.clone()) {
            out.push(code);
            if out.len() >= MAX_FALLBACK_COUNTRIES {
                break;
            }
        }
    }
    out
}

/// Rotates fallback countries when the active country changes from `old_primary` to `new_primary`.
/// - If `new_primary` was one of `current_fallbacks`, `old_primary` is swapped into fallbacks
///   (at the back on automatic degradation so untouched backups are tried first; at the front on
///   manual return so the original priority order is symmetrically restored).
/// - If `new_primary` was an unrelated country, `current_fallbacks` is preserved minus `new_primary`.
pub fn rotate_fallback_countries(
    old_primary: Option<&str>,
    new_primary: &str,
    current_fallbacks: &[String],
    demoted_primary_to_back: bool,
) -> Vec<String> {
    let Some(new_norm) = normalize_country_code(new_primary) else {
        return normalize_fallback_countries(None, current_fallbacks);
    };
    let old_norm = old_primary.and_then(normalize_country_code);
    let normalized_current = normalize_fallback_countries(old_norm.as_deref(), current_fallbacks);
    let picked_from_fallback = normalized_current.iter().any(|c| c == &new_norm);

    let mut next: Vec<String> = normalized_current
        .into_iter()
        .filter(|c| c != &new_norm)
        .collect();

    if picked_from_fallback
        && let Some(old_code) = old_norm
        && old_code != new_norm
    {
        if demoted_primary_to_back {
            next.push(old_code);
        } else {
            next.insert(0, old_code);
        }
    }

    normalize_fallback_countries(Some(&new_norm), &next)
}
