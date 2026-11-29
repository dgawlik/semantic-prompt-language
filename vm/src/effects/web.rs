use crate::catalog::SignatureCatalog;
use crate::trace::EffectOutcome;
use crate::value::{JsonValue, SplErrorValue};
use crate::vm::EffectDispatchResult;
use futures_util::StreamExt;
use std::collections::BTreeMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::time::{Duration, Instant};
use url::Url;

pub fn is_private_or_reserved_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_private_v4(v4),
        IpAddr::V6(v6) => is_private_v6(v6),
    }
}

fn is_private_v4(v4: Ipv4Addr) -> bool {
    let [a, b, _, _] = v4.octets();
    a == 0 // 0.0.0.0/8
        || a == 10 // 10.0.0.0/8
        || a == 127 // 127.0.0.0/8 loopback
        || (a == 169 && b == 254) // link-local / cloud metadata
        || (a == 172 && (16..=31).contains(&b)) // 172.16.0.0/12
        || (a == 192 && b == 168) // 192.168.0.0/16
        || (a == 100 && (64..=127).contains(&b)) // CGNAT 100.64.0.0/10
        || a >= 224 // multicast & reserved
}

fn is_private_v6(v6: Ipv6Addr) -> bool {
    if let Some(mapped) = v6.to_ipv4_mapped() {
        return is_private_v4(mapped);
    }
    if v6.is_unspecified() || v6.is_loopback() || v6.is_multicast() {
        return true;
    }
    let segs = v6.segments();
    // ULA fc00::/7
    if (segs[0] & 0xfe00) == 0xfc00 {
        return true;
    }
    // Link-local fe80::/10
    if (segs[0] & 0xffc0) == 0xfe80 {
        return true;
    }
    false
}

pub fn match_domain_pattern(hostname: &str, pattern: &str) -> bool {
    let host = hostname.to_ascii_lowercase();
    let pat = pattern.to_ascii_lowercase();
    if pat == "*" {
        return true;
    }
    if let Some(suffix) = pat.strip_prefix("*.") {
        return host == suffix || host.ends_with(&format!(".{suffix}"));
    }
    host == pat
}

pub struct WebFetchAdapter {
    catalog: SignatureCatalog,
}

impl WebFetchAdapter {
    pub fn new(catalog: SignatureCatalog) -> Self {
        Self { catalog }
    }

    pub async fn fetch(&self, args: &BTreeMap<String, JsonValue>) -> EffectDispatchResult {
        let start = Instant::now();
        match self.fetch_inner(args).await {
            Ok(val) => {
                let mut meta = BTreeMap::new();
                meta.insert(
                    "latency_ms".into(),
                    JsonValue::Int(start.elapsed().as_millis() as i64),
                );
                EffectDispatchResult {
                    outcome: EffectOutcome::Ok {
                        value: val,
                        decision_scores: None,
                        confidence: None,
                    },
                    non_normative_meta: Some(meta),
                }
            }
            Err(err) => {
                let mut meta = BTreeMap::new();
                meta.insert(
                    "latency_ms".into(),
                    JsonValue::Int(start.elapsed().as_millis() as i64),
                );
                EffectDispatchResult {
                    outcome: EffectOutcome::Error { error: err },
                    non_normative_meta: Some(meta),
                }
            }
        }
    }

    async fn fetch_inner(
        &self,
        args: &BTreeMap<String, JsonValue>,
    ) -> Result<JsonValue, SplErrorValue> {
        let policy = &self.catalog.web.fetch;
        if !policy.enabled {
            return Err(SplErrorValue::new(
                "POLICY_DENIED",
                "web.fetch is disabled by catalog policy",
                false,
            ));
        }

        let raw_url = match args.get("url") {
            Some(JsonValue::String(s)) => s.clone(),
            _ => return Err(SplErrorValue::new("INVALID_ARGUMENT", "Missing url", false)),
        };

        let method_str = match args.get("method") {
            Some(JsonValue::String(s)) => s.to_ascii_uppercase(),
            _ => "GET".to_string(),
        };
        if !policy
            .allowed_methods
            .iter()
            .any(|m| m.eq_ignore_ascii_case(&method_str))
        {
            return Err(SplErrorValue::new(
                "POLICY_DENIED",
                format!("HTTP method '{method_str}' is not allowed by catalog policy"),
                false,
            ));
        }

        let req_headers: BTreeMap<String, String> = match args.get("headers") {
            Some(JsonValue::Object(m)) => m
                .iter()
                .filter_map(|(k, v)| match v {
                    JsonValue::String(s) => Some((k.clone(), s.clone())),
                    _ => None,
                })
                .collect(),
            _ => BTreeMap::new(),
        };
        let req_body = match args.get("body") {
            Some(JsonValue::String(s)) => Some(s.clone()),
            _ => None,
        };

        let mut current_url = Url::parse(&raw_url).map_err(|e| {
            SplErrorValue::new("INVALID_ARGUMENT", format!("Invalid URL '{raw_url}': {e}"), false)
        })?;
        let mut current_method = method_str;
        let mut current_body = req_body;
        let mut redirects: u64 = 0;

        loop {
            let (host, pinned_addr) = self.validate_url_and_resolve(&current_url).await?;

            // Build a DNS-pinned client for this hop (defeats DNS rebinding)
            let mut builder = reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(Duration::from_secs(30));
            if let Some(addr) = pinned_addr {
                builder = builder.resolve(&host, addr);
            }
            let client = builder.build().map_err(|e| {
                SplErrorValue::new("WEB_ERROR", format!("HTTP client build error: {e}"), true)
            })?;

            let method = reqwest::Method::from_bytes(current_method.as_bytes()).map_err(|e| {
                SplErrorValue::new("INVALID_ARGUMENT", format!("Invalid HTTP method: {e}"), false)
            })?;
            let mut req = client.request(method, current_url.as_str());
            for (k, v) in &req_headers {
                req = req.header(k.as_str(), v.as_str());
            }
            if let Some(ref body) = current_body {
                if current_method != "GET" && current_method != "HEAD" {
                    req = req.body(body.clone());
                }
            }

            let resp = req.send().await.map_err(|e| {
                SplErrorValue::new("WEB_ERROR", format!("web.fetch network error: {e}"), true)
            })?;

            let status = resp.status();
            if status.is_redirection() {
                if let Some(loc_hdr) = resp.headers().get(reqwest::header::LOCATION) {
                    if redirects >= policy.max_redirects {
                        return Err(SplErrorValue::new(
                            "POLICY_DENIED",
                            format!("Exceeded max_redirects ({})", policy.max_redirects),
                            false,
                        ));
                    }
                    let loc_str = loc_hdr.to_str().map_err(|_| {
                        SplErrorValue::new("WEB_ERROR", "Invalid redirect Location header", false)
                    })?;
                    current_url = current_url.join(loc_str).map_err(|e| {
                        SplErrorValue::new("WEB_ERROR", format!("Invalid redirect URL: {e}"), false)
                    })?;
                    if matches!(status.as_u16(), 301..=303) {
                        current_method = "GET".to_string();
                        current_body = None;
                    }
                    redirects += 1;
                    continue;
                }
            }

            let mut headers_map = BTreeMap::new();
            for (k, v) in resp.headers() {
                let key_lower = k.as_str().to_ascii_lowercase();
                let val_str = v.to_str().unwrap_or("").to_string();
                headers_map.insert(key_lower, JsonValue::String(val_str));
            }
            let content_type = match headers_map.get("content-type") {
                Some(JsonValue::String(s)) => s.clone(),
                _ => String::new(),
            };

            let max_bytes = policy.max_response_bytes as usize;
            let mut body_bytes = Vec::new();
            let mut truncated = false;
            let mut stream = resp.bytes_stream();
            while let Some(chunk_res) = stream.next().await {
                let chunk = chunk_res.map_err(|e| {
                    SplErrorValue::new("WEB_ERROR", format!("Error reading response body: {e}"), true)
                })?;
                if body_bytes.len() + chunk.len() > max_bytes {
                    let rem = max_bytes.saturating_sub(body_bytes.len());
                    body_bytes.extend_from_slice(&chunk[..rem]);
                    truncated = true;
                    break;
                }
                body_bytes.extend_from_slice(&chunk);
            }

            let body_text = String::from_utf8_lossy(&body_bytes).to_string();
            let mut out = BTreeMap::new();
            out.insert("body".into(), JsonValue::String(body_text));
            out.insert("content_type".into(), JsonValue::String(content_type));
            out.insert("headers".into(), JsonValue::Object(headers_map));
            out.insert("status".into(), JsonValue::Int(status.as_u16() as i64));
            out.insert("truncated".into(), JsonValue::Bool(truncated));
            out.insert("url".into(), JsonValue::String(current_url.to_string()));
            return Ok(JsonValue::Object(out));
        }
    }

    async fn validate_url_and_resolve(
        &self,
        url: &Url,
    ) -> Result<(String, Option<SocketAddr>), SplErrorValue> {
        let policy = &self.catalog.web.fetch;
        if !matches!(url.scheme(), "http" | "https") {
            return Err(SplErrorValue::new(
                "POLICY_DENIED",
                format!("Forbidden URL scheme '{}'", url.scheme()),
                false,
            ));
        }

        let host = url
            .host_str()
            .ok_or_else(|| SplErrorValue::new("POLICY_DENIED", "URL missing host", false))?
            .to_string();
        let host_unbracketed = host.trim_start_matches('[').trim_end_matches(']');

        // Deny list always overrides allow list
        if policy
            .denied_domains
            .iter()
            .any(|p| match_domain_pattern(host_unbracketed, p))
        {
            return Err(SplErrorValue::new(
                "POLICY_DENIED",
                format!("Domain '{host_unbracketed}' is denied by catalog policy"),
                false,
            ));
        }
        if !policy.allowed_domains.is_empty()
            && !policy
                .allowed_domains
                .iter()
                .any(|p| match_domain_pattern(host_unbracketed, p))
        {
            return Err(SplErrorValue::new(
                "POLICY_DENIED",
                format!("Domain '{host_unbracketed}' is not in allowed_domains"),
                false,
            ));
        }

        let port = url.port_or_known_default().unwrap_or(80);
        // Check literal IP first
        if let Ok(ip) = host_unbracketed.parse::<IpAddr>() {
            if policy.block_private_ips && is_private_or_reserved_ip(ip) {
                return Err(SplErrorValue::new(
                    "POLICY_DENIED",
                    format!("Private or reserved IP '{ip}' is blocked (SSRF protection)"),
                    false,
                ));
            }
            return Ok((host_unbracketed.to_string(), None));
        }

        // Resolve DNS and validate all returned IPs; pin first valid IP
        let addrs: Vec<SocketAddr> = tokio::net::lookup_host((host_unbracketed, port))
            .await
            .map_err(|e| {
                SplErrorValue::new(
                    "WEB_ERROR",
                    format!("DNS resolution failed for '{host_unbracketed}': {e}"),
                    true,
                )
            })?
            .collect();

        if addrs.is_empty() {
            return Err(SplErrorValue::new(
                "WEB_ERROR",
                format!("DNS returned no addresses for '{host_unbracketed}'"),
                true,
            ));
        }

        if policy.block_private_ips {
            for addr in &addrs {
                if is_private_or_reserved_ip(addr.ip()) {
                    return Err(SplErrorValue::new(
                        "POLICY_DENIED",
                        format!(
                            "Host '{host_unbracketed}' resolved to private/reserved IP '{}' (SSRF protection)",
                            addr.ip()
                        ),
                        false,
                    ));
                }
            }
        }

        Ok((host_unbracketed.to_string(), Some(addrs[0])))
    }
}
