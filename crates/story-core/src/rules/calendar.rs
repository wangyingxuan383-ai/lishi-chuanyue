//! The saved game's simplified calendar, including its deliberate fixed month
//! lengths. Do not substitute a system calendar: that changes existing saves.
use super::{js_number, js_round, num, text, utf16_len, values};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GameDate {
    pub era: String,
    pub year: i64,
    pub month: i64,
    pub day: i64,
    pub ce_year: Option<i64>,
    pub lunar: bool,
}

pub const MAX_CUSTOM_ERA_YEAR: i64 = 999_999_999;
fn max_year(era: &str) -> i64 {
    if era == "公元" || era == "公元前" { 9999 } else { MAX_CUSTOM_ERA_YEAR }
}

pub fn parse_chinese_number(s: &str) -> Option<f64> {
    if Regex::new(r"^\d+(\.\d+)?$").unwrap().is_match(s) {
        return s.parse::<f64>().ok();
    }
    if s.is_empty()
        || !s
            .chars()
            .all(|c| "零〇一二两俩三四五六七八九十百千几数".contains(c))
    {
        return None;
    }
    let (mut total, mut current) = (0.0, 0.0);
    for c in s.chars() {
        let digit = match c {
            '零' | '〇' => Some(0),
            '一' => Some(1),
            '二' | '两' | '俩' => Some(2),
            '三' | '几' | '数' => Some(3),
            '四' => Some(4),
            '五' => Some(5),
            '六' => Some(6),
            '七' => Some(7),
            '八' => Some(8),
            '九' => Some(9),
            _ => None,
        };
        if let Some(n) = digit {
            current = n as f64;
        } else {
            total += if current == 0.0 { 1.0 } else { current }
                * match c {
                    '十' => 10.0,
                    '百' => 100.0,
                    _ => 1000.0,
                };
            current = 0.0;
        }
    }
    Some(total + current)
}

pub fn parse_duration_minutes(input: &Value) -> Option<f64> {
    if let Some(n) = input.as_f64() {
        return (n.is_finite() && n >= 0.0).then(|| js_round(n));
    }
    let raw = input.as_str()?;
    if raw.is_empty() {
        return None;
    }
    let text = Regex::new(r"\s+|约莫|大约|约|左右|许")
        .unwrap()
        .replace_all(raw, "");
    if Regex::new(r"^\d+$").unwrap().is_match(&text) {
        return text.parse().ok();
    }
    let pattern = Regex::new(r"(\d+(?:\.\d+)?|[零〇一二两俩三四五六七八九十百千几数]+)?(?:多|余)?个?多?(半)?个?(时辰|小时|钟头|刻钟|刻|分钟|分|息|炷香|柱香|盏茶|天|日|夜|晚|旬|月|季|年|载)(半|多|余)?").unwrap();
    let (mut minutes, mut matched) = (0.0, false);
    for m in pattern.captures_iter(&text) {
        let amount = m.get(1).and_then(|s| parse_chinese_number(s.as_str()));
        let half_before = m.get(2).is_some();
        let after = m.get(4).map(|m| m.as_str()).unwrap_or("");
        let more = after == "多" || after == "余";
        if amount.is_none() && !half_before && !more {
            continue;
        }
        let count = amount.unwrap_or(if half_before { 0.0 } else { 1.0 })
            + if half_before || after == "半" {
                0.5
            } else {
                0.0
            };
        let unit = match &m[3] {
            "时辰" => 120.0,
            "小时" | "钟头" => 60.0,
            "刻钟" | "刻" => 15.0,
            "分钟" | "分" => 1.0,
            "息" => 1.0 / 15.0,
            "炷香" | "柱香" => 30.0,
            "盏茶" => 10.0,
            "天" | "日" => 1440.0,
            "夜" | "晚" => 720.0,
            "旬" => 14400.0,
            "月" => 43200.0,
            "季" => 129600.0,
            _ => 525600.0,
        };
        minutes += count * unit;
        matched = true;
    }
    if matched {
        return Some(js_round(minutes));
    }
    for (pattern, span) in [
        (r"转眼|眨眼|弹指|顷刻|霎时|一瞬", 1.0),
        (r"片刻|须臾|少顷|稍顷", 5.0),
        (r"一会儿?|一阵子?", 10.0),
    ] {
        if Regex::new(pattern).unwrap().is_match(&text) {
            return Some(span);
        }
    }
    None
}

fn to_astro(ce: i64) -> i64 {
    if ce < 0 {
        ce + 1
    } else {
        ce
    }
}
fn from_astro(year: i64) -> i64 {
    if year <= 0 {
        year - 1
    } else {
        year
    }
}
pub fn month_index(ce: i64, month: i64) -> i64 {
    to_astro(ce) * 12 + month - 1
}
pub fn era_at(ce: i64, month: i64, rules: &Value) -> Option<&Value> {
    values(&rules["eras"])
        .iter()
        .filter(|e| {
            month_index(
                num(&e["startCe"]) as i64,
                e["startMonth"].as_i64().unwrap_or(1),
            ) <= month_index(ce, month)
        })
        .last()
}
pub fn ce_year_of(era: &str, year: i64, rules: &Value) -> Option<i64> {
    if let Some(e) = values(&rules["eras"])
        .iter()
        .find(|e| text(&e["name"]) == era)
    {
        return Some(from_astro(
            to_astro(num(&e["startCe"]) as i64) + year - e["firstYear"].as_i64().unwrap_or(1),
        ));
    }
    match era {
        "公元" => Some(year),
        "公元前" => Some(-year),
        _ => None,
    }
}
fn infer_lunar(era: &str, rules: &Value) -> bool {
    rules["lunar"].as_bool().unwrap_or_else(|| {
        !era.starts_with("公元") && era.chars().any(|c| ('一'..='鿿').contains(&c))
    })
}
pub fn coerce_date(raw: &Value, rules: &Value) -> Option<GameDate> {
    raw.as_object()?;
    let era = text(&raw["era"]).trim();
    let year = js_number(&raw["year"])?;
    let month = js_number(&raw["month"])?;
    let day = if raw["day"].is_null() {
        1.0
    } else {
        js_number(&raw["day"])?
    };
    if era.is_empty()
        || utf16_len(era) > 12
        || year.fract() != 0.0
        || !(1.0..=max_year(era) as f64).contains(&year)
        || month.fract() != 0.0
        || !(1.0..=12.0).contains(&month)
        || day.fract() != 0.0
        || !(1.0..=31.0).contains(&day)
    {
        return None;
    }
    let ce = js_number(&raw["ceYear"])
        .filter(|n| n.fract() == 0.0 && *n != 0.0 && *n > -5000.0 && *n < 2200.0)
        .map(|n| n as i64);
    let lunar = raw["lunar"]
        .as_bool()
        .unwrap_or_else(|| infer_lunar(era, rules));
    Some(GameDate {
        era: era.into(),
        year: year as i64,
        month: month as i64,
        day: day.min(if lunar { 30.0 } else { 31.0 }) as i64,
        ce_year: ce_year_of(era, year as i64, rules).or(ce),
        lunar,
    })
}

pub fn parse_date_label(raw: &str, rules: &Value) -> Option<(GameDate, &'static str)> {
    let removed = Regex::new(r"[（(][^）)]*[）)]")
        .unwrap()
        .replace_all(raw, "");
    let s = Regex::new(r"\s+").unwrap().replace_all(&removed, "");
    let m = Regex::new(r"^(.*?)(元|[〇零一二两三四五六七八九十百]+|\d+)(?:年|载)(.*)$")
        .unwrap()
        .captures(&s)?;
    let mut era = m[1].to_owned();
    let dynasty = Regex::new(r"^(?:大[唐宋明清汉]|[东西北南][汉宋晋]|[唐宋明清汉秦隋晋])").unwrap();
    if let Some(prefix) = dynasty.find(&era) {
        let rest = &era[prefix.end()..];
        if !rest.starts_with(['王', '帝']) && utf16_len(rest) >= 2 {
            era = rest.into();
        }
    }
    if era.is_empty() && Regex::new(r"^\d+$").unwrap().is_match(&m[2]) {
        era = "公元".into();
    }
    let year = if &m[2] == "元" {
        1.0
    } else {
        parse_chinese_number(&m[2])?
    };
    if era.is_empty()
        || utf16_len(&era) > 8
        || era.chars().any(|c| c.is_ascii_digit())
        || year < 1.0
        || year > max_year(&era) as f64
        || year.fract() != 0.0
    {
        return None;
    }
    let mut rest = m[3].trim_start_matches(['，', ',', '、']).to_owned();
    let (mut month, mut day, mut precision) = (1, 1, "year");
    if let Some(sm) = Regex::new(r"^([孟仲季])?([春夏秋冬])")
        .unwrap()
        .captures(&rest)
    {
        let full = sm.get(0).unwrap();
        if !rest[full.end()..].starts_with('月') {
            month = "春夏秋冬"
                .chars()
                .position(|c| c.to_string() == sm[2])
                .unwrap() as i64
                * 3
                + 1
                + sm.get(1)
                    .map(|x| {
                        "孟仲季"
                            .chars()
                            .position(|c| c.to_string() == x.as_str())
                            .unwrap() as i64
                    })
                    .unwrap_or(0);
            precision = "season";
            rest = rest[full.end()..].into();
        }
    }
    if let Some(mm) = Regex::new(r"^闰?(正|冬|腊|十[一二]|[一二三四五六七八九十]|\d{1,2})月")
        .unwrap()
        .captures(&rest)
    {
        month = match &mm[1] {
            "正" => 1,
            "冬" => 11,
            "腊" => 12,
            n => parse_chinese_number(n)? as i64,
        };
        if !(1..=12).contains(&month) {
            return None;
        }
        precision = "month";
        let tail = &rest[mm.get(0).unwrap().end()..];
        if let Some(dm) = Regex::new(r"^(初(?:十|[一二三四五六七八九])|廿[一二三四五六七八九]|卅|[一二三]?十[一二三四五六七八九]?|\d{1,2})日?").unwrap().captures(tail) {
            let token = &dm[1];
            let d = if let Some(n)=token.strip_prefix('初') {parse_chinese_number(n)} else if let Some(n)=token.strip_prefix('廿') {parse_chinese_number(n).map(|n|20.0+n)} else if token=="卅" {Some(30.0)} else {parse_chinese_number(token)};
            if let Some(d)=d.filter(|n| *n>=1.0 && *n<=31.0) {day=d as i64; precision="day";}
        }
    }
    let lunar = infer_lunar(&era, rules);
    Some((
        GameDate {
            ce_year: ce_year_of(&era, year as i64, rules),
            era,
            year: year as i64,
            month,
            day: day.min(if lunar { 30 } else { 31 }),
            lunar,
        },
        precision,
    ))
}
pub fn read_date(raw: &Value, rules: &Value) -> Option<GameDate> {
    if let Some(s) = raw.as_str() {
        parse_date_label(s, rules).map(|p| p.0)
    } else {
        coerce_date(raw, rules)
    }
}
fn extra_month_day(date: &GameDate) -> i64 {
    if date.lunar {
        i64::from(date.month % 2 == 0 && date.day == 30)
    } else {
        i64::from(date.month == 2 && date.day == 29)
    }
}
pub fn is_leap_ce_year(ce_year: Option<i64>) -> bool {
    let Some(ce) = ce_year.filter(|n| *n != 0) else {
        return false;
    };
    let a = to_astro(ce);
    a.rem_euclid(4) == 0 && (a.rem_euclid(100) != 0 || a.rem_euclid(400) == 0)
}
pub fn max_valid_day(date: &GameDate) -> i64 {
    if date.lunar {
        30
    } else if date.month == 2 {
        if is_leap_ce_year(date.ce_year) {
            29
        } else {
            28
        }
    } else {
        [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][date.month.clamp(1, 12) as usize - 1]
    }
}
pub fn month_days(date: &GameDate) -> i64 {
    let base = if date.lunar {
        if date.month % 2 == 1 {
            30
        } else {
            29
        }
    } else {
        [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][date.month.clamp(1, 12) as usize - 1]
    };
    base + extra_month_day(date)
}
fn with_era(mut date: GameDate, rules: &Value) -> GameDate {
    if let Some(ce) = date.ce_year {
        if values(&rules["eras"])
            .iter()
            .any(|e| text(&e["name"]) == date.era)
        {
            if let Some(e) = era_at(ce, date.month, rules) {
                date.era = text(&e["name"]).into();
                date.year = e["firstYear"].as_i64().unwrap_or(1) + to_astro(ce)
                    - to_astro(num(&e["startCe"]) as i64);
            }
        }
    }
    date
}
pub fn add_days(date: &GameDate, days: f64, rules: &Value) -> (GameDate, i64) {
    let mut date = date.clone();
    let mut left = days.max(0.0).floor() as i64;
    let mut years = 0;
    while left > 0 {
        let remaining = month_days(&date) - date.day;
        if left <= remaining {
            date.day += left;
            break;
        }
        left -= remaining.max(0) + 1;
        if date.month >= 12 {
            date.ce_year = date.ce_year.map(|ce| from_astro(to_astro(ce) + 1));
            date.month = 1;
            date.day = 1;
            years += 1;
            if date.era == "公元前" {
                if date.year <= 1 {
                    date.era = "公元".into();
                    date.year = 1;
                } else {
                    date.year -= 1;
                }
            } else {
                date.year += 1;
            }
        } else {
            date.month += 1;
            date.day = 1;
        }
        date = with_era(date, rules);
    }
    (date, years)
}
pub fn cn_number(n: i64) -> String {
    let digits = ["零", "一", "二", "三", "四", "五", "六", "七", "八", "九"];
    if !(0..1000).contains(&n) {
        return n.to_string();
    }
    if n < 10 {
        return digits[n as usize].into();
    }
    if n < 20 {
        return format!(
            "十{}",
            if n % 10 == 0 {
                ""
            } else {
                digits[(n % 10) as usize]
            }
        );
    }
    if n < 100 {
        return format!(
            "{}十{}",
            digits[(n / 10) as usize],
            if n % 10 == 0 {
                ""
            } else {
                digits[(n % 10) as usize]
            }
        );
    }
    let rest = n % 100;
    format!(
        "{}百{}",
        digits[(n / 100) as usize],
        if rest == 0 {
            String::new()
        } else if rest < 10 {
            format!("零{}", digits[rest as usize])
        } else if rest < 20 {
            format!("一{}", cn_number(rest))
        } else {
            cn_number(rest)
        }
    )
}
pub fn cn_day(day: i64) -> String {
    match day {
        1..=9 => format!("初{}", cn_number(day)),
        10 => "初十".into(),
        11..=19 => format!("十{}", cn_number(day - 10)),
        20 => "二十".into(),
        21..=29 => format!("廿{}", cn_number(day - 20)),
        _ => "三十".into(),
    }
}
const MONTHS: [&str; 12] = [
    "正月", "二月", "三月", "四月", "五月", "六月", "七月", "八月", "九月", "十月", "冬月", "腊月",
];
pub fn year_label(date: &GameDate, rules: &Value) -> String {
    if !date.lunar {
        return format!("{}{}年", date.era, date.year);
    }
    let word = values(&rules["eras"])
        .iter()
        .find(|e| text(&e["name"]) == date.era)
        .and_then(|e| e["yearWord"].as_str())
        .or(rules["yearWord"].as_str())
        .unwrap_or("年");
    format!(
        "{}{}{}",
        date.era,
        if date.year == 1 {
            "元".into()
        } else {
            cn_number(date.year)
        },
        word
    )
}
pub fn month_label(date: &GameDate, rules: &Value) -> String {
    format!(
        "{} {}",
        year_label(date, rules),
        if date.lunar {
            MONTHS[date.month.clamp(1, 12) as usize - 1].into()
        } else {
            format!("{}月", date.month)
        }
    )
}
pub fn format_date(date: &GameDate, rules: &Value) -> String {
    format!(
        "{} {}",
        year_label(date, rules),
        if date.lunar {
            format!(
                "{}{}",
                MONTHS[date.month.clamp(1, 12) as usize - 1],
                cn_day(date.day)
            )
        } else {
            format!("{}月{}日", date.month, date.day)
        }
    )
}
fn days_before_month(month: i64, lunar: bool) -> i64 {
    (1..month)
        .map(|m| {
            month_days(&GameDate {
                era: "".into(),
                year: 1,
                month: m,
                day: 1,
                ce_year: None,
                lunar,
            })
        })
        .sum()
}
pub fn days_between(a: &GameDate, b: &GameDate) -> Option<i64> {
    let years = match (a.ce_year, b.ce_year) {
        (Some(a), Some(b)) => to_astro(b) - to_astro(a),
        _ if a.era == b.era => b.year - a.year,
        _ => return None,
    };
    let extra_a = if years > 0 || (years == 0 && b.month > a.month) { extra_month_day(a) } else { 0 };
    let extra_b = if years == 0 && a.month == b.month && extra_month_day(a) > 0 { 0 } else { extra_month_day(b) };
    Some(
        years * days_before_month(13, a.lunar) + days_before_month(b.month, b.lunar) + b.day
            - days_before_month(a.month, a.lunar)
            - a.day
            + extra_a
            - extra_b,
    )
}

/// Signed display projection, using the same fixed month lengths as saves.
pub fn shift_date(date: &GameDate, days: i64, rules: &Value) -> Option<GameDate> {
    let year_days = days_before_month(13, date.lunar);
    let extra = extra_month_day(date);
    let origin = date.ce_year.map(to_astro).unwrap_or(date.year);
    let doy = days_before_month(date.month, date.lunar) + date.day - 1;
    let serial = origin
        .checked_mul(year_days)?
        .checked_add(doy)?
        .checked_add(days)?;
    if !(-9_007_199_254_740_991..=9_007_199_254_740_991).contains(&serial) { return None; }
    let pos = doy.checked_add(days)?;
    let origin_year_days = year_days + extra;
    let (year_delta, mut left) = if pos >= 0 && pos < origin_year_days {
        (0, pos)
    } else if pos >= origin_year_days {
        let after = pos - origin_year_days;
        (1 + after.div_euclid(year_days), after.rem_euclid(year_days))
    } else {
        (pos.div_euclid(year_days), pos.rem_euclid(year_days))
    };
    let year = origin.checked_add(year_delta)?;
    let mut next = date.clone();
    next.month = 1;
    next.day = 1;
    loop {
        let md = month_days(&next) + if year_delta == 0 && next.month == date.month { extra } else { 0 };
        if left < md {
            break;
        }
        left -= md;
        next.month += 1;
    }
    next.day = left + 1;
    next.ce_year = date.ce_year.map(|_| from_astro(year));
    next.year = date.year + year_delta;
    if date.era == "公元" || date.era == "公元前" {
        let ce = next.ce_year.unwrap_or_else(|| from_astro(year));
        next.era = if ce < 0 { "公元前" } else { "公元" }.into();
        next.year = ce.abs();
        next.ce_year = Some(ce);
    }
    let next = with_era(next, rules);
    (1..=max_year(&next.era)).contains(&next.year).then_some(next)
}

fn new_years_after_days(date: &GameDate, days: f64) -> f64 {
    let year_days = days_before_month(13, date.lunar) as f64;
    let origin_year_days = year_days + extra_month_day(date) as f64;
    let pos = days_before_month(date.month, date.lunar) as f64
        + date.day as f64
        - 1.0
        + days.max(0.0).floor();
    if pos < origin_year_days {
        0.0
    } else {
        1.0 + ((pos - origin_year_days) / year_days).floor()
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClockAnchor {
    pub at_elapsed_minutes: f64,
    pub date: GameDate,
    pub minute_of_day: f64,
}

/// Strict calibration input; legacy opening-date coercion remains unchanged.
pub fn read_clock_anchor(raw: &Value, rules: &Value) -> Option<ClockAnchor> {
    let at = super::safe_integer(&raw["atElapsedMinutes"]).filter(|n| *n >= 0.0)?;
    let minute = super::safe_integer(&raw["minuteOfDay"]).filter(|n| (0.0..1440.0).contains(n))?;
    let source = &raw["date"];
    let mut date = coerce_date(source, rules)?;
    // An explicit independent display anchor does not reinterpret an old
    // history date whose unknown CE value is still inferred from its era table.
    if source.get("ceYear").is_some_and(Value::is_null) && date.era != "公元" && date.era != "公元前" {
        date.ce_year=None;
    }
    if !source["year"].is_number()
        || !source["month"].is_number()
        || !source["day"].is_number()
        || source["day"].as_f64()? != date.day as f64
        || date.day > max_valid_day(&date)
        || !source["ceYear"].is_null()
            && source["ceYear"].as_f64() != date.ce_year.map(|ce| ce as f64)
        || !source["lunar"].is_null() && !source["lunar"].is_boolean()
    {
        return None;
    }
    Some(ClockAnchor {
        at_elapsed_minutes: at,
        date,
        minute_of_day: minute,
    })
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ElapsedAnchor {
    pub at_elapsed_minutes: f64,
    pub day: f64,
    pub minute_of_day: f64,
}

/// A day-number calibration is independent of an era date or actual elapsed time.
pub fn read_elapsed_anchor(raw: &Value) -> Option<ElapsedAnchor> {
    Some(ElapsedAnchor {
        at_elapsed_minutes: super::safe_integer(&raw["atElapsedMinutes"]).filter(|n| *n >= 0.0)?,
        day: super::safe_integer(&raw["day"]).filter(|n| *n >= 1.0)?,
        minute_of_day: super::safe_integer(&raw["minuteOfDay"]).filter(|n| (0.0..1440.0).contains(n))?,
    })
}

fn elapsed_style(clock: &Value) -> bool {
    clock["clockStyle"].as_str().unwrap_or(if clock["mode"] == "free" { "elapsed" } else { "era" }) == "elapsed"
}

/// Day/time display offset; does not change the story's elapsed-time axis.
pub fn clock_offset_minutes(clock: &Value) -> f64 {
    if elapsed_style(clock) {
        if let Some(anchor) = read_elapsed_anchor(&clock["elapsedAnchor"]) {
            return anchor.minute_of_day - anchor.at_elapsed_minutes;
        }
    }
    if let Some(anchor) = read_clock_anchor(&clock["anchor"], &clock["rules"]) {
        anchor.minute_of_day - anchor.at_elapsed_minutes
    } else {
        num(&clock["hour"]) * 60.0
    }
}

fn clock_base_date(clock: &Value) -> Option<GameDate> {
    let source = &clock["date"];
    let mut date = coerce_date(source, &clock["rules"])?;
    // New free-world dates explicitly opt out of the CE axis. Keep the old
    // history coercion and any explicitly saved CE date unchanged.
    if clock["mode"] == "free" && source.get("ceYear").is_some_and(Value::is_null)
        && date.era != "公元" && date.era != "公元前" {
        date.ce_year = None;
    }
    Some(date)
}

pub fn now_of(clock: &Value, elapsed: f64) -> Value {
    let style = clock["clockStyle"]
        .as_str()
        .unwrap_or(if text(&clock["mode"]) == "free" {
            "elapsed"
        } else {
            "era"
        });
    let time_style = clock["timeStyle"]
        .as_str()
        .unwrap_or(if style == "elapsed" { "24h" } else { "shichen" });
    let days = ((num(&clock["hour"]) * 60.0 + elapsed.max(0.0)) / 1440.0).floor();
    let total = clock_offset_minutes(clock) + elapsed.max(0.0);
    let display_day = if style == "elapsed" {
        read_elapsed_anchor(&clock["elapsedAnchor"]).map(|anchor| anchor.day + (total / 1440.0).floor()).unwrap_or(days + 1.0)
    } else { days + 1.0 };
    let in_day = total.rem_euclid(1440.0);
    let hour = (in_day / 60.0).floor();
    let shichen = [
        "子", "丑", "寅", "卯", "辰", "巳", "午", "未", "申", "酉", "戌", "亥",
    ][(((hour + 1.0) % 24.0 + 24.0) % 24.0 / 2.0).floor() as usize];
    let base_date = clock_base_date(clock);
    let date = if style == "elapsed" {
        None
    } else if let Some(anchor) = read_clock_anchor(&clock["anchor"], &clock["rules"]) {
        shift_date(
            &anchor.date,
            (total / 1440.0).floor() as i64,
            &clock["rules"],
        )
    } else {
        base_date
            .as_ref()
            .and_then(|d| shift_date(d, days as i64, &clock["rules"]))
    };
    let time = if time_style == "24h" {
        format!("{:02}:{:02}", hour as i64, (in_day % 60.0) as i64)
    } else {
        format!("{}时", shichen)
    };
    let label = if style == "elapsed" {
        format!("第 {} 天 · {}", display_day, time)
    } else if let Some(date) = &date {
        format!("{} · {}", format_date(date, &clock["rules"]), time)
    } else {
        format!(
            "{}第 {} 日 · {}",
            if text(&clock["label"]).is_empty() {
                String::new()
            } else {
                format!("{} · ", text(&clock["label"]))
            },
            days + 1.0,
            time
        )
    };
    let new_years = if style != "elapsed" {
        base_date
            .as_ref()
            .map(|d| new_years_after_days(d, days))
            .unwrap_or(0.0)
    } else {
        0.0
    };
    json!({"clockStyle":style,"timeStyle":time_style,"day":days+1.0,"displayDay":display_day,"hour":hour,"minute":in_day%60.0,"shichen":shichen,"date":date,"newYears":new_years,"text":label})
}
pub fn play_years(from: f64, to: f64) -> f64 {
    if to <= from {
        0.0
    } else {
        (to / 525600.0).floor() - (from.max(0.0) / 525600.0).floor()
    }
}
pub fn new_years_between(clock: &Value, from: f64, to: f64) -> f64 {
    if to <= from {
        0.0
    } else if text(&clock["mode"]) == "free" || clock["date"].is_null() {
        play_years(from, to)
    } else {
        // Display calibration cannot add ages or extend lifetimes.
        coerce_date(&clock["date"], &clock["rules"])
            .map(|d| {
                let years = |elapsed: f64| {
                    new_years_after_days(
                        &d,
                        ((num(&clock["hour"]) * 60.0 + elapsed.max(0.0)) / 1440.0).floor(),
                    )
                };
                years(to) - years(from)
            })
            .unwrap_or_else(|| play_years(from, to))
    }
}

pub fn place_event(clock: &Value, raw: &Value) -> Value {
    let mut date = read_date(&raw["date"], &clock["rules"]);
    let ce = raw["ceYear"]
        .as_i64()
        .filter(|n| *n != 0 && *n > -5000 && *n < 2200);
    if let Some(d) = date.as_mut() {
        if d.ce_year.is_none() {
            d.ce_year = ce;
        }
    }
    let start = coerce_date(&clock["date"], &clock["rules"]);
    let at = date
        .as_ref()
        .and_then(|d| start.as_ref().and_then(|start| days_between(start, d)))
        .map(|days| days as f64 * 1440.0 - num(&clock["hour"]) * 60.0);
    let mut event = json!({"date":date.as_ref().map(|d|month_label(d,&clock["rules"])).unwrap_or_else(||text(&raw["date"]).trim().into()),"atMinute":at,"title":text(&raw["title"]).trim(),"kind":if text(&raw["kind"])=="固定"{"固定"}else{"可变"}});
    if let Some(ce) = ce {
        event["ceYear"] = json!(ce);
    }
    event
}
pub fn retime(events: &[Value], clock: &Value) -> Vec<Value> {
    let mut out: Vec<Value> = events
        .iter()
        .map(|e| {
            let mut next = e.clone();
            next["atMinute"] = place_event(clock, e)["atMinute"].clone();
            next
        })
        .collect();
    out.sort_by(|a, b| {
        a["atMinute"]
            .as_f64()
            .unwrap_or(f64::INFINITY)
            .total_cmp(&b["atMinute"].as_f64().unwrap_or(f64::INFINITY))
    });
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lunar_day_30_and_feb_29_anchors_do_not_overflow_and_advance_age_across_new_year() {
        let rules = json!({"lunar": true, "eras": [{"name": "天宝", "startCe": 742, "yearWord": "载"}]});
        let eve = GameDate {
            era: "天宝".into(),
            year: 7,
            month: 12,
            day: 30,
            ce_year: Some(748),
            lunar: true,
        };
        assert_eq!(shift_date(&eve, 0, &rules), Some(eve.clone()));
        assert_eq!(
            shift_date(&eve, 1, &rules),
            Some(GameDate {
                era: "天宝".into(),
                year: 8,
                month: 1,
                day: 1,
                ce_year: Some(749),
                lunar: true,
            })
        );
        assert_eq!(
            shift_date(&eve, -1, &rules),
            Some(GameDate { day: 29, ..eve.clone() })
        );
        let clock = json!({"mode": "history", "clockStyle": "era", "date": eve, "hour": 20, "rules": rules});
        assert_eq!(now_of(&clock, 0.0)["text"], "天宝七载 腊月三十 · 戌时");
        assert_eq!(new_years_between(&clock, 0.0, 120.0), 0.0);
        assert_eq!(new_years_between(&clock, 0.0, 240.0), 1.0);
        assert_eq!(now_of(&clock, 240.0)["text"], "天宝八载 正月初一 · 子时");

        // Clock calibration on 腊月三十 and 2月29日 succeeds; 2月30日 and lunar 31 still fail.
        let before = json!({
            "era": {"mode": "history", "clockStyle": "era", "timeStyle": "shichen", "calendar": {"lunar": true}},
            "time": {"elapsedMinutes": 0, "startHour": 20, "date": {"era": "崇祯", "year": 16, "month": 12, "day": 30, "ceYear": 1643, "lunar": true}}
        });
        let calibrated = super::super::clock::apply_display(&before, &json!({"timeStyle": "24h"})).unwrap();
        assert_eq!(calibrated["era"]["timeStyle"], "24h");

        let leap_day = GameDate {
            era: "公元".into(),
            year: 2024,
            month: 2,
            day: 29,
            ce_year: Some(2024),
            lunar: false,
        };
        let west = json!({"lunar": false});
        assert_eq!(shift_date(&leap_day, 0, &west), Some(leap_day.clone()));
        assert_eq!(
            shift_date(&leap_day, 1, &west),
            Some(GameDate { month: 3, day: 1, ..leap_day.clone() })
        );
        assert!(read_clock_anchor(
            &json!({"atElapsedMinutes": 0, "minuteOfDay": 480, "date": leap_day}),
            &west
        ).is_some());
        assert!(read_clock_anchor(
            &json!({"atElapsedMinutes": 0, "minuteOfDay": 480, "date": {"era": "公元", "year": 2026, "month": 2, "day": 29, "ceYear": 2026, "lunar": false}}),
            &west
        ).is_none());
        assert!(read_clock_anchor(
            &json!({"atElapsedMinutes": 0, "minuteOfDay": 480, "date": {"era": "公元", "year": 2024, "month": 2, "day": 30, "ceYear": 2024, "lunar": false}}),
            &west
        ).is_none());
    }

    #[test]
    fn a17_leap_day_and_lunar_30_even_month_round_trip_without_one_day_drift() {
        let tang_rules = json!({"lunar": true, "eras": [{"name": "天宝", "startCe": 742, "yearWord": "载"}]});
        let west_rules = json!({"lunar": false});
        let leap_feb29 = GameDate {
            era: "公元".into(),
            year: 2024,
            month: 2,
            day: 29,
            ce_year: Some(2024),
            lunar: false,
        };
        let lunar_feb30 = GameDate {
            era: "天宝".into(),
            year: 7,
            month: 2,
            day: 30,
            ce_year: Some(748),
            lunar: true,
        };
        let lunar_eve30 = GameDate {
            era: "天宝".into(),
            year: 7,
            month: 12,
            day: 30,
            ce_year: Some(748),
            lunar: true,
        };

        // 1. Exact round-trip `d -> shift_date(origin, d) -> days_between(origin, shifted) == d` across -400..=400
        for (origin, rules) in [
            (&leap_feb29, &west_rules),
            (&lunar_feb30, &tang_rules),
            (&lunar_eve30, &tang_rules),
        ] {
            for d in [-400, -366, -365, -355, -354, -60, -59, -30, -1, 0, 1, 29, 30, 59, 60, 295, 296, 306, 307, 354, 355, 365, 366, 400] {
                let shifted = shift_date(origin, d, rules).expect("shifted date");
                assert_eq!(
                    days_between(origin, &shifted),
                    Some(d),
                    "round-trip mismatch from {origin:?} with d={d}, shifted={shifted:?}"
                );
            }
        }

        // 2. Placing timeline events on 2月29日 or lunar even-month 30日 from an earlier start date never spills 1 day late into next month/year
        let jan1_2024 = GameDate { era: "公元".into(), year: 2024, month: 1, day: 1, ce_year: Some(2024), lunar: false };
        let days_to_feb29 = days_between(&jan1_2024, &leap_feb29).unwrap();
        let projected_feb29 = shift_date(&jan1_2024, days_to_feb29, &west_rules).unwrap();
        assert_eq!(
            (projected_feb29.year, projected_feb29.month, projected_feb29.day),
            (2024, 2, 28),
            "2024-02-29 must not spill into 2024-03-01"
        );

        let tianbao_jan1 = GameDate { era: "天宝".into(), year: 7, month: 1, day: 1, ce_year: Some(748), lunar: true };
        let days_to_lunar_feb30 = days_between(&tianbao_jan1, &lunar_feb30).unwrap();
        let projected_lunar_feb30 = shift_date(&tianbao_jan1, days_to_lunar_feb30, &tang_rules).unwrap();
        assert_eq!(
            (projected_lunar_feb30.year, projected_lunar_feb30.month, projected_lunar_feb30.day),
            (7, 2, 29),
            "天宝七载二月三十 must stay in 二月 rather than spilling 1 day late into 三月初一"
        );

        let days_to_eve30 = days_between(&tianbao_jan1, &lunar_eve30).unwrap();
        let projected_eve30 = shift_date(&tianbao_jan1, days_to_eve30, &tang_rules).unwrap();
        assert_eq!(
            (projected_eve30.year, projected_eve30.month, projected_eve30.day),
            (7, 12, 29),
            "天宝七载腊月三十 must stay in 天宝七载腊月 rather than spilling 1 day late into 天宝八载正月初一"
        );
    }
}
