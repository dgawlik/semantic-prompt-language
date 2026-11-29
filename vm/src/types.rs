use crate::value::escape_json_string;
use std::collections::BTreeMap;

/// Static SPL type representation (SPLB 6 `TYPES` pool).
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum SplType {
    Null,
    Bool,
    Int,
    Float,
    String,
    Json,
    Void,
    Error,
    List(Box<SplType>),
    Map(Box<SplType>),
    Record(BTreeMap<String, SplType>),
    StrUnion(Vec<String>), // sorted, deduplicated, len >= 2
    Nullable(Box<SplType>),
}

impl SplType {
    pub fn nullable(inner: SplType) -> SplType {
        match inner {
            SplType::Null => SplType::Null,
            SplType::Nullable(_) => inner,
            other => SplType::Nullable(Box::new(other)),
        }
    }

    pub fn str_union(mut lits: Vec<String>) -> SplType {
        lits.sort();
        lits.dedup();
        SplType::StrUnion(lits)
    }

    pub fn error_record_type() -> SplType {
        let mut fields = BTreeMap::new();
        fields.insert("code".to_string(), SplType::String);
        fields.insert("details".to_string(), SplType::nullable(SplType::Json));
        fields.insert("message".to_string(), SplType::String);
        fields.insert("retryable".to_string(), SplType::Bool);
        SplType::Record(fields)
    }

    pub fn web_search_result_type() -> SplType {
        let mut fields = BTreeMap::new();
        fields.insert("snippet".to_string(), SplType::String);
        fields.insert("title".to_string(), SplType::String);
        fields.insert("url".to_string(), SplType::String);
        SplType::Record(fields)
    }

    pub fn web_fetch_response_type() -> SplType {
        let mut fields = BTreeMap::new();
        fields.insert("body".to_string(), SplType::String);
        fields.insert("content_type".to_string(), SplType::String);
        fields.insert("headers".to_string(), SplType::Map(Box::new(SplType::String)));
        fields.insert("status".to_string(), SplType::Int);
        fields.insert("truncated".to_string(), SplType::Bool);
        fields.insert("url".to_string(), SplType::String);
        SplType::Record(fields)
    }

    pub fn fs_stat_type() -> SplType {
        let mut fields = BTreeMap::new();
        fields.insert("exists".to_string(), SplType::Bool);
        fields.insert("is_dir".to_string(), SplType::Bool);
        fields.insert("is_file".to_string(), SplType::Bool);
        fields.insert("size_bytes".to_string(), SplType::Int);
        SplType::Record(fields)
    }

    pub fn shell_result_type() -> SplType {
        let mut fields = BTreeMap::new();
        fields.insert("exit_code".to_string(), SplType::Int);
        fields.insert("stderr".to_string(), SplType::String);
        fields.insert("stdout".to_string(), SplType::String);
        fields.insert("truncated".to_string(), SplType::Bool);
        SplType::Record(fields)
    }

    pub fn canonical_string(&self) -> String {
        match self {
            SplType::Null => "null".to_string(),
            SplType::Bool => "bool".to_string(),
            SplType::Int => "int".to_string(),
            SplType::Float => "float".to_string(),
            SplType::String => "string".to_string(),
            SplType::Json => "json".to_string(),
            SplType::Void => "void".to_string(),
            SplType::Error => "Error".to_string(),
            SplType::List(elem) => format!("list<{}>", elem.canonical_string()),
            SplType::Map(val) => format!("map<string,{}>", val.canonical_string()),
            SplType::Record(fields) => {
                let mut s = String::from("{");
                for (i, (k, v)) in fields.iter().enumerate() {
                    if i > 0 {
                        s.push(',');
                    }
                    s.push_str(k);
                    s.push(':');
                    s.push_str(&v.canonical_string());
                }
                s.push('}');
                s
            }
            SplType::StrUnion(lits) => {
                let mut s = String::from("(");
                for (i, lit) in lits.iter().enumerate() {
                    if i > 0 {
                        s.push('|');
                    }
                    s.push_str(&escape_json_string(lit));
                }
                s.push(')');
                s
            }
            SplType::Nullable(inner) => format!("{}?", inner.canonical_string()),
        }
    }
}

/// Structural assignability (`source` assignable to `target`).
pub fn is_assignable(source: &SplType, target: &SplType) -> bool {
    if source == target {
        return true;
    }
    match (source, target) {
        // Void return slot accepts null
        (SplType::Null, SplType::Void) => true,
        // Nullable target accepts null or inner
        (SplType::Null, SplType::Nullable(_)) => true,
        (s, SplType::Nullable(t_inner)) => is_assignable(s, t_inner),
        // Closed string literal union is assignable to string or superset union
        (SplType::StrUnion(_), SplType::String) => true,
        (SplType::StrUnion(s_lits), SplType::StrUnion(t_lits)) => {
            s_lits.iter().all(|l| t_lits.contains(l))
        }
        // Any non-void value is assignable to json
        (s, SplType::Json) if !matches!(s, SplType::Void) => true,
        // Error <-> Error record structural compatibility
        (SplType::Error, SplType::Record(fields)) => *fields == match SplType::error_record_type() {
            SplType::Record(f) => f,
            _ => unreachable!(),
        },
        (SplType::Record(fields), SplType::Error) => *fields == match SplType::error_record_type() {
            SplType::Record(f) => f,
            _ => unreachable!(),
        },
        // Structural covariance for containers
        (SplType::List(a), SplType::List(b)) => is_assignable(a, b),
        (SplType::Map(a), SplType::Map(b)) => is_assignable(a, b),
        (SplType::Record(a), SplType::Record(b)) => {
            a.len() == b.len()
                && a.iter()
                    .all(|(k, vt)| b.get(k).map_or(false, |bt| is_assignable(vt, bt)))
        }
        _ => false,
    }
}

/// Unify two stack value types at a CFG merge point.
pub fn unify_types(a: &SplType, b: &SplType) -> Option<SplType> {
    if a == b {
        return Some(a.clone());
    }
    if is_assignable(a, b) {
        return Some(b.clone());
    }
    if is_assignable(b, a) {
        return Some(a.clone());
    }
    match (a, b) {
        (SplType::Null, other) | (other, SplType::Null) if !matches!(other, SplType::Void) => {
            Some(SplType::nullable(other.clone()))
        }
        (SplType::StrUnion(_), SplType::StrUnion(_)) => Some(SplType::String),
        (SplType::Nullable(x), SplType::Nullable(y)) => {
            unify_types(x, y).map(SplType::nullable)
        }
        (SplType::Nullable(x), y) | (y, SplType::Nullable(x)) => {
            unify_types(x, y).map(SplType::nullable)
        }
        _ => None,
    }
}

/// Equality compatibility (`==` / `!=`).
pub fn are_eq_compatible(a: &SplType, b: &SplType) -> bool {
    unify_types(a, b).is_some()
        || matches!(
            (a, b),
            (SplType::String, SplType::StrUnion(_))
                | (SplType::StrUnion(_), SplType::String)
                | (SplType::Nullable(_), SplType::Null)
                | (SplType::Null, SplType::Nullable(_))
        )
}

/// Parse a canonical SPLB 6 type string (e.g., `{a:int,b:("x"|"y")?}`).
pub fn parse_canonical_type(input: &str) -> Result<SplType, String> {
    let mut p = TypeParser::new(input);
    let ty = p.parse_type()?;
    p.skip_ws();
    if p.pos != p.bytes.len() {
        return Err(format!(
            "Unexpected trailing characters in type '{}': '{}'",
            input,
            &input[p.pos..]
        ));
    }
    Ok(ty)
}

struct TypeParser<'a> {
    src: &'a str,
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> TypeParser<'a> {
    fn new(src: &'a str) -> Self {
        Self {
            src,
            bytes: src.as_bytes(),
            pos: 0,
        }
    }

    fn skip_ws(&mut self) {
        while self.pos < self.bytes.len() && self.bytes[self.pos].is_ascii_whitespace() {
            self.pos += 1;
        }
    }

    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.pos).copied()
    }

    fn eat(&mut self, ch: u8) -> bool {
        if self.peek() == Some(ch) {
            self.pos += 1;
            true
        } else {
            false
        }
    }

    fn expect(&mut self, ch: u8) -> Result<(), String> {
        if self.eat(ch) {
            Ok(())
        } else {
            Err(format!(
                "Expected '{}' at byte {} in type '{}'",
                ch as char, self.pos, self.src
            ))
        }
    }

    fn parse_type(&mut self) -> Result<SplType, String> {
        self.skip_ws();
        let mut base = self.parse_base()?;
        while self.eat(b'?') {
            base = SplType::nullable(base);
        }
        Ok(base)
    }

    fn parse_base(&mut self) -> Result<SplType, String> {
        self.skip_ws();
        match self.peek() {
            Some(b'{') => self.parse_record(),
            Some(b'(') => self.parse_str_union(),
            Some(b'"') => {
                // Single string literal (may appear in shorthand union parsing)
                let s = self.parse_json_string()?;
                self.skip_ws();
                if self.peek() == Some(b'|') {
                    let mut lits = vec![s];
                    while self.eat(b'|') {
                        self.skip_ws();
                        lits.push(self.parse_json_string()?);
                        self.skip_ws();
                    }
                    Ok(SplType::str_union(lits))
                } else {
                    Ok(SplType::StrUnion(vec![s]))
                }
            }
            Some(_) => {
                let ident = self.parse_ident()?;
                match ident.as_str() {
                    "null" => Ok(SplType::Null),
                    "bool" => Ok(SplType::Bool),
                    "int" => Ok(SplType::Int),
                    "float" => Ok(SplType::Float),
                    "string" => Ok(SplType::String),
                    "json" => Ok(SplType::Json),
                    "void" => Ok(SplType::Void),
                    "Error" => Ok(SplType::Error),
                    "list" => {
                        self.expect(b'<')?;
                        let elem = self.parse_type()?;
                        self.skip_ws();
                        self.expect(b'>')?;
                        Ok(SplType::List(Box::new(elem)))
                    }
                    "map" => {
                        self.expect(b'<')?;
                        self.skip_ws();
                        let k = self.parse_ident()?;
                        if k != "string" {
                            return Err(format!("map key type must be string, got '{k}'"));
                        }
                        self.skip_ws();
                        self.expect(b',')?;
                        let val = self.parse_type()?;
                        self.skip_ws();
                        self.expect(b'>')?;
                        Ok(SplType::Map(Box::new(val)))
                    }
                    other => Err(format!("Unknown type identifier '{other}' in '{}'", self.src)),
                }
            }
            None => Err(format!("Unexpected end of type string '{}'", self.src)),
        }
    }

    fn parse_record(&mut self) -> Result<SplType, String> {
        self.expect(b'{')?;
        let mut fields = BTreeMap::new();
        self.skip_ws();
        if self.eat(b'}') {
            return Ok(SplType::Record(fields));
        }
        loop {
            self.skip_ws();
            let name = self.parse_ident()?;
            self.skip_ws();
            self.expect(b':')?;
            let ty = self.parse_type()?;
            if fields.insert(name.clone(), ty).is_some() {
                return Err(format!("Duplicate record field '{name}' in '{}'", self.src));
            }
            self.skip_ws();
            if self.eat(b',') {
                self.skip_ws();
                if self.eat(b'}') {
                    break;
                }
                continue;
            }
            self.expect(b'}')?;
            break;
        }
        Ok(SplType::Record(fields))
    }

    fn parse_str_union(&mut self) -> Result<SplType, String> {
        self.expect(b'(')?;
        let mut lits = Vec::new();
        loop {
            self.skip_ws();
            lits.push(self.parse_json_string()?);
            self.skip_ws();
            if self.eat(b'|') {
                continue;
            }
            self.expect(b')')?;
            break;
        }
        if lits.len() < 2 {
            return Err(format!("String union must have >= 2 literals in '{}'", self.src));
        }
        Ok(SplType::str_union(lits))
    }

    fn parse_ident(&mut self) -> Result<String, String> {
        let start = self.pos;
        while self.pos < self.bytes.len() {
            let b = self.bytes[self.pos];
            if b.is_ascii_alphanumeric() || b == b'_' {
                self.pos += 1;
            } else {
                break;
            }
        }
        if self.pos == start {
            return Err(format!("Expected identifier at byte {} in '{}'", self.pos, self.src));
        }
        Ok(self.src[start..self.pos].to_string())
    }

    fn parse_json_string(&mut self) -> Result<String, String> {
        let start = self.pos;
        self.expect(b'"')?;
        while self.pos < self.bytes.len() {
            let b = self.bytes[self.pos];
            self.pos += 1;
            if b == b'\\' {
                if self.pos < self.bytes.len() {
                    self.pos += 1;
                }
            } else if b == b'"' {
                let slice = &self.src[start..self.pos];
                return serde_json::from_str::<String>(slice)
                    .map_err(|e| format!("Invalid string literal {slice}: {e}"));
            }
        }
        Err(format!("Unterminated string literal in '{}'", self.src))
    }
}
