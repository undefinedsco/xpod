//! AgentFS `FileSystem`/`File` implementation backed by an Xpod Pod over HTTP.
//!
//! Contracts (aligned with `src/cli/agent-fs/pod-lower.ts`):
//! - `readdir`/`getattr`/`lookup` are metadata only; no file bodies are fetched.
//! - `pread` uses HTTP Range and only transfers the requested slice.
//! - Writes are conditional: create uses `If-None-Match: *`, overwrite/delete
//!   use `If-Match: <ETag>`. Without an ETag we refuse to overwrite instead of
//!   writing unconditionally.
//! - No persistent body cache: read-only handles are served fresh from the Pod,
//!   so external modifications are observed (the mount is also mounted with
//!   `noac,actimeo=0` to defeat the kernel NFS client cache).

use crate::session::SessionOverlay;
use agentfs_sdk::error::{Error as SdkError, Result as SdkResult};
use agentfs_sdk::{
    BoxedFile, DirEntry, File, FileSystem, FilesystemStats, FsError, Stats, TimeChange,
    DEFAULT_DIR_MODE, DEFAULT_FILE_MODE, S_IFDIR, S_IFREG,
};
use async_trait::async_trait;
use percent_encoding::{utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};
use reqwest::header::{
    HeaderMap, HeaderValue, ACCEPT, AUTHORIZATION, CONTENT_LENGTH, CONTENT_RANGE, CONTENT_TYPE,
    ETAG, IF_MATCH, IF_NONE_MATCH, LAST_MODIFIED, LINK, RANGE,
};
use reqwest::{Client, Method, StatusCode};
use serde::Deserialize;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use tokio::sync::Mutex;
use url::Url;

pub const ROOT_INO: i64 = 1;

/// RFC 3986 unreserved characters (`ALPHA / DIGIT / "-" / "." / "_" / "~"`)
/// must stay unencoded in path segments so servers validating DPoP `htu`
/// (e.g. Community Solid Server) match the canonical URL.
const PATH_SEGMENT_ENCODE_SET: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'.')
    .remove(b'_')
    .remove(b'~');

#[derive(Debug)]
pub enum CommitFailure {
    Conflict(String),
    Rejected(String),
    OutcomeUnknown(String),
}
impl std::fmt::Display for CommitFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self { Self::Conflict(message) | Self::Rejected(message) | Self::OutcomeUnknown(message) => f.write_str(message) }
    }
}
impl std::error::Error for CommitFailure {}

#[derive(Debug, Clone)]
pub struct HeadInfo {
    pub size: u64,
    pub version: Option<String>,
    pub is_dir: bool,
    pub last_modified: Option<i64>,
}

/// Parse an HTTP IMF-fixdate header (e.g. `Wed, 21 Oct 2015 07:28:00 GMT`)
/// into Unix epoch seconds without external date-parsing crates.
fn parse_http_date(value: &str) -> Option<i64> {
    let trimmed = value.trim();
    let rest = trimmed.split_once(',').map(|(_, after)| after.trim()).unwrap_or(trimmed);
    let parts: Vec<&str> = rest.split_whitespace().collect();
    if parts.len() < 4 {
        return None;
    }
    let day: i64 = parts[0].parse().ok()?;
    let month: i64 = match parts[1].to_ascii_lowercase().as_str() {
        "jan" => 1,
        "feb" => 2,
        "mar" => 3,
        "apr" => 4,
        "may" => 5,
        "jun" => 6,
        "jul" => 7,
        "aug" => 8,
        "sep" => 9,
        "oct" => 10,
        "nov" => 11,
        "dec" => 12,
        _ => return None,
    };
    let year: i64 = parts[2].parse().ok()?;
    let mut time_parts = parts[3].split(':');
    let hour: i64 = time_parts.next()?.parse().ok()?;
    let minute: i64 = time_parts.next()?.parse().ok()?;
    let second: i64 = time_parts.next()?.parse().ok()?;
    if !(1..=31).contains(&day)
        || !(0..=23).contains(&hour)
        || !(0..=59).contains(&minute)
        || !(0..=60).contains(&second)
    {
        return None;
    }
    // Howard Hinnant's civil-to-days algorithm (days since 1970-01-01).
    let y = year - if month <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let doy = (153 * (month + if month > 2 { -3 } else { 9 }) + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some(days * 86_400 + hour * 3_600 + minute * 60 + second)
}

// Only an unanchored Link with rel=type describes this resource's LDP kind.
// Split outside quoted strings/URI brackets, so titles and URI delimiters
// cannot manufacture a type relation. Malformed headers cannot be proof.
fn split_link_parts(value: &str, delimiter: char) -> SdkResult<Vec<&str>> {
    let mut parts = Vec::new();
    let (mut start, mut quoted, mut escaped, mut uri) = (0, false, false, false);
    for (index, character) in value.char_indices() {
        if escaped { escaped = false; continue; }
        if quoted && character == '\\' { escaped = true; continue; }
        if !uri && character == '"' { quoted = !quoted; continue; }
        if !quoted {
            if character == '<' {
                if uri { return Err(SdkError::Internal("invalid Link URI".into())); }
                uri = true;
            } else if character == '>' {
                if !uri { return Err(SdkError::Internal("invalid Link URI".into())); }
                uri = false;
            } else if !uri && character == delimiter {
                parts.push(value[start..index].trim());
                start = index + character.len_utf8();
            }
        }
    }
    if quoted || escaped || uri { return Err(SdkError::Internal("unterminated Link value".into())); }
    parts.push(value[start..].trim());
    Ok(parts)
}

fn ldp_container_type(headers: &HeaderMap) -> SdkResult<bool> {
    let mut container = false;
    for header in headers.get_all(LINK) {
        let header = header.to_str().map_err(|error| SdkError::Internal(error.to_string()))?;
        for link in split_link_parts(header, ',')? {
            if link.is_empty() { continue; }
            let parts = split_link_parts(link, ';')?;
            let target = parts[0].strip_prefix('<').and_then(|value| value.strip_suffix('>'))
                .ok_or_else(|| SdkError::Internal("invalid Link target".into()))?;
            let (mut relation, mut anchored) = (None, false);
            for parameter in &parts[1..] {
                let (name, value) = parameter.split_once('=').unwrap_or((parameter, ""));
                if name.trim().eq_ignore_ascii_case("anchor") { anchored = true; }
                if name.trim().eq_ignore_ascii_case("rel") && relation.is_none() {
                    let value = value.trim();
                    if !value.starts_with('"') && value.chars().any(|character| character.is_ascii_whitespace()) {
                        return Err(SdkError::Internal("unquoted Link relation list".into()));
                    }
                    let value = if value.starts_with('"') {
                        value.strip_prefix('"').and_then(|value| value.strip_suffix('"'))
                            .ok_or_else(|| SdkError::Internal("invalid Link relation".into()))?
                    } else { value };
                    if value.is_empty() || value.contains(['"', '\\']) { return Err(SdkError::Internal("invalid Link relation".into())); }
                    if value.split_ascii_whitespace().any(|token| {
                        let registered = token.as_bytes().first().is_some_and(u8::is_ascii_alphabetic) &&
                            token.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-'));
                        !registered && Url::parse(token).is_err()
                    }) { return Err(SdkError::Internal("invalid Link relation token".into())); }
                    relation = Some(value);
                }
            }
            if !anchored && matches!(target, "http://www.w3.org/ns/ldp#Container" | "http://www.w3.org/ns/ldp#BasicContainer") &&
                relation.is_some_and(|value| value.split_ascii_whitespace().any(|token| token.eq_ignore_ascii_case("type"))) {
                container = true;
            }
        }
    }
    Ok(container)
}

#[cfg(test)]
mod link_type_tests {
    use super::*;

    #[test]
    fn only_current_resource_type_links_are_container_proof() {
        for (link, expected) in [
            ("<http://www.w3.org/ns/ldp#Container>; rel=type", true),
            ("<http://www.w3.org/ns/ldp#BasicContainer>; rel=\"alternate TYPE\"", true),
            ("<http://www.w3.org/ns/ldp#Container>; rel=describedby", false),
            ("<http://www.w3.org/ns/ldp#Container>; rel=type; anchor=\"/other\"", false),
            ("<http://www.w3.org/ns/ldp#Container>; rel=alternate; rel=type", false),
            ("<http://www.w3.org/ns/ldp#Container>; title=\"; rel=type\"; rel=alternate", false),
            ("<http://other.test/a,b;c>; rel=alternate, <http://www.w3.org/ns/ldp#Container>; rel=type", true),
        ] {
            let mut headers = HeaderMap::new();
            headers.insert(LINK, HeaderValue::from_str(link).unwrap());
            assert_eq!(ldp_container_type(&headers).unwrap(), expected, "{link}");
        }
        let mut headers = HeaderMap::new();
        headers.insert(LINK, HeaderValue::from_static("<http://www.w3.org/ns/ldp#Container>; rel=\"type"));
        assert!(ldp_container_type(&headers).is_err());
        for malformed in [
            "<http://www.w3.org/ns/ldp#Container>; rel=type alternate",
            "<http://www.w3.org/ns/ldp#Container>; rel=\"type = bogus\"",
        ] {
            headers.insert(LINK, HeaderValue::from_static(malformed));
            assert!(ldp_container_type(&headers).is_err());
        }
    }
}

#[cfg(test)]
mod nfs_pagination_tests {
    use super::*;
    use agentfs::nfs::AgentNFS;
    use agentfs::nfsserve::vfs::NFSFileSystem;
    use crate::fixture::FixturePod;

    #[tokio::test]
    async fn deleted_page_cookie_does_not_hide_remaining_entries() {
        let pod = FixturePod::start(vec![
            ("a.txt".into(), "a".into()), ("b.txt".into(), "b".into()), ("c.txt".into(), "c".into()),
        ]).unwrap();
        let filesystem: Arc<tokio::sync::Mutex<dyn FileSystem>> = Arc::new(tokio::sync::Mutex::new(
            PodHttpFileSystem::new(&pod.pod_root, None, 0, 0, None).unwrap(),
        ));
        let nfs = AgentNFS::new(filesystem.clone());
        let mut cookie = 0;
        for index in 0..3 {
            let page = nfs.readdir(nfs.root_dir(), cookie, 1).await.unwrap();
            assert_eq!(page.entries.len(), 1, "remaining entries must not be hidden by a deleted cookie");
            assert_eq!(page.end, index == 2);
            cookie = page.entries[0].fileid;
            let name = std::str::from_utf8(&page.entries[0].name).unwrap();
            filesystem.lock().await.unlink(ROOT_INO, name).await.unwrap();
        }
        assert!(nfs.readdir(nfs.root_dir(), cookie, 1).await.unwrap().end);
    }
}

#[derive(Debug, Clone, Deserialize)]
struct ListEntry {
    path: String,
    #[serde(rename = "type")]
    kind: String,
    size: Option<u64>,
}

#[derive(Debug, Clone, Deserialize)]
struct ListResponse {
    entries: Vec<ListEntry>,
    #[serde(default)]
    complete: bool,
    #[serde(default, rename = "nextCursor")]
    next_cursor: Option<String>,
}

/// Shared HTTP transport for the filesystem and its open handles.
pub struct PodClient {
    client: Client,
    base: Url,
    token: Option<String>,
    capability: Option<String>,
}

impl PodClient {
    pub fn new(base: &str, token: Option<String>) -> anyhow::Result<Self> {
        let normalized = if base.ends_with('/') { base.to_string() } else { format!("{base}/") };
        Ok(Self {
            client: Client::builder().connect_timeout(std::time::Duration::from_secs(10))
                .redirect(reqwest::redirect::Policy::none())
                .timeout(std::time::Duration::from_secs(60)).build()?,
            base: Url::parse(&normalized)?,
            token,
            capability: std::env::var("XPOD_AGENTFS_CAPABILITY").ok().filter(|value| !value.is_empty()),
        })
    }

    fn encode_relative(relative: &str) -> String {
        if relative.is_empty() {
            return String::new();
        }
        relative
            .split('/')
            .map(|segment| utf8_percent_encode(segment, PATH_SEGMENT_ENCODE_SET).to_string())
            .collect::<Vec<_>>()
            .join("/")
    }

    fn resource_url(&self, relative: &str) -> SdkResult<Url> {
        let encoded = Self::encode_relative(relative);
        Url::parse(&format!("{}{}", self.base.as_str(), encoded))
            .map_err(|error| SdkError::Internal(error.to_string()))
    }

    fn list_url(&self, prefix: &str) -> SdkResult<Url> {
        // The sidecar lives at the origin root, not under the Pod container path.
        // Sidecar lives at the origin root. Through the loopback proxy the
        // capability is carried as a header (which the proxy also accepts), so
        // the path itself has no capability prefix.
        let mut url = self
            .base
            .join("/-/agent-directory/list")
            .map_err(|error| SdkError::Internal(error.to_string()))?;
        url.query_pairs_mut().append_pair("root", self.base.as_str());
        if !prefix.is_empty() {
            url.query_pairs_mut().append_pair("pathPrefix", prefix);
        }
        Ok(url)
    }

    async fn send(
        &self,
        method: Method,
        url: Url,
        extra: HeaderMap,
        body: Option<Vec<u8>>,
    ) -> SdkResult<reqwest::Response> {
        let mut request = self.request(method, url, extra);
        if let Some(bytes) = body { request = request.body(bytes); }
        request.send().await.map_err(|error| SdkError::Internal(format!("Pod HTTP request failed: {error}")))
    }

    fn request(&self, method: Method, url: Url, extra: HeaderMap) -> reqwest::RequestBuilder {
        let mut request = self.client.request(method, url).headers(extra);
        if let Some(token) = &self.token {
            request = request.header(AUTHORIZATION, format!("Bearer {token}"));
        }
        if let Some(capability) = &self.capability {
            request = request.header("x-xpod-agentfs-capability", capability);
        }
        request
    }

    pub async fn copy_to(&self, path: &str, baseline: &str, output: &mut std::fs::File) -> SdkResult<()> {
        use std::io::Write;
        let mut headers = HeaderMap::new();
        headers.insert(IF_MATCH, HeaderValue::from_str(baseline).map_err(|error| SdkError::Internal(error.to_string()))?);
        let mut response = self.send(Method::GET, self.resource_url(path)?, headers, None).await?;
        if response.status() != StatusCode::OK || response.headers().get(ETAG).and_then(|v| v.to_str().ok()) != Some(baseline) {
            return Err(SdkError::Internal("lower content changed during copy-up".into()));
        }
        while let Some(chunk) = response.chunk().await.map_err(|error| SdkError::Internal(error.to_string()))? {
            output.write_all(&chunk).map_err(|error| SdkError::Internal(error.to_string()))?;
        }
        output.sync_all().map_err(|error| SdkError::Internal(error.to_string()))
    }

    pub async fn put_file(&self, path: &str, file_path: &std::path::Path, baseline: Option<&str>, content_type: &str, is_dir: bool) -> Result<Option<String>, CommitFailure> {
        use tokio::io::AsyncReadExt;
        let file = tokio::fs::File::open(file_path).await.map_err(|error| CommitFailure::Rejected(error.to_string()))?;
        let size = file.metadata().await.map_err(|error| CommitFailure::Rejected(error.to_string()))?.len();
        let stream = futures_util::stream::try_unfold(file, |mut file| async move {
            let mut chunk = vec![0; 64 * 1024];
            let size = file.read(&mut chunk).await?;
            if size == 0 { return Ok::<_, std::io::Error>(None); }
            chunk.truncate(size);
            Ok(Some((chunk, file)))
        });
        let mut headers = HeaderMap::new();
        headers.insert(CONTENT_TYPE, HeaderValue::from_str(content_type).map_err(|error| CommitFailure::Rejected(error.to_string()))?);
        headers.insert(CONTENT_LENGTH, HeaderValue::from_str(&size.to_string()).unwrap());
        match baseline {
            Some(version) => { headers.insert(IF_MATCH, HeaderValue::from_str(version).map_err(|error| CommitFailure::Rejected(error.to_string()))?); },
            None => { headers.insert(IF_NONE_MATCH, HeaderValue::from_static("*")); },
        }
        if is_dir { headers.insert(LINK, HeaderValue::from_static("<http://www.w3.org/ns/ldp#BasicContainer>; rel=\"type\"")); }
        let remote_path = if is_dir { format!("{path}/") } else { path.into() };
        let url = self.resource_url(&remote_path).map_err(|error| CommitFailure::Rejected(error.to_string()))?;
        let response = self.request(Method::PUT, url, headers)
            .body(reqwest::Body::wrap_stream(stream)).send().await
            .map_err(|error| CommitFailure::OutcomeUnknown(format!("Pod HTTP request failed: {error}")))?;
        Self::check_commit_response(&response, "PUT", path)?;
        Ok(response.headers().get(ETAG).and_then(|value| value.to_str().ok()).map(str::to_string))
    }

    fn check_commit_response(response: &reqwest::Response, method: &str, path: &str) -> Result<(), CommitFailure> {
        let status = response.status();
        if status.is_success() { return Ok(()); }
        let message = format!("{method} {path} failed: {status}");
        if matches!(status.as_u16(), 409 | 412) { return Err(CommitFailure::Conflict(message)); }
        if matches!(status.as_u16(), 400 | 401 | 403 | 404 | 409 | 412 | 415 | 422 | 428 | 429) {
            Err(CommitFailure::Rejected(message))
        } else { Err(CommitFailure::OutcomeUnknown(message)) }
    }

    pub async fn delete_for_commit(&self, path: &str, baseline: &str) -> Result<(), CommitFailure> {
        let mut headers = HeaderMap::new();
        headers.insert(IF_MATCH, HeaderValue::from_str(baseline).map_err(|error| CommitFailure::Rejected(error.to_string()))?);
        let url = self.resource_url(path).map_err(|error| CommitFailure::Rejected(error.to_string()))?;
        let response = self.send(Method::DELETE, url, headers, None).await
            .map_err(|error| CommitFailure::OutcomeUnknown(error.to_string()))?;
        Self::check_commit_response(&response, "DELETE", path)
    }

    /// Read-only recovery proof: compare bytes under the exact observed ETag.
    /// A newer HEAD alone never proves that our earlier mutation was applied.
    pub async fn matches_file(&self, path: &str, version: &str, local: &std::path::Path, content_type: &str) -> SdkResult<bool> {
        let mut headers = HeaderMap::new();
        headers.insert(IF_MATCH, HeaderValue::from_str(version).map_err(|error| SdkError::Internal(error.to_string()))?);
        headers.insert(ACCEPT, HeaderValue::from_str(content_type).map_err(|error| SdkError::Internal(error.to_string()))?);
        let mut response = self.send(Method::GET, self.resource_url(path)?, headers, None).await?;
        if response.status() != StatusCode::OK || response.headers().get(ETAG).and_then(|value| value.to_str().ok()) != Some(version) {
            return Err(SdkError::Internal("remote version changed during recovery read".into()));
        }
        let remote_type = response.headers().get(CONTENT_TYPE).and_then(|value| value.to_str().ok())
            .ok_or_else(|| SdkError::Internal("recovery read has no media type".into()))?;
        if remote_type != content_type { return Ok(false); }
        if ldp_container_type(response.headers())? { return Ok(false); }
        let mut local = std::fs::File::open(local).map_err(|error| SdkError::Internal(error.to_string()))?;
        let mut buffer = vec![0; 64 * 1024];
        while let Some(chunk) = response.chunk().await.map_err(|error| SdkError::Internal(error.to_string()))? {
            for bytes in chunk.chunks(buffer.len()) {
                match std::io::Read::read_exact(&mut local, &mut buffer[..bytes.len()]) {
                    Ok(()) => {},
                    Err(error) if error.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(false),
                    Err(error) => return Err(SdkError::Internal(error.to_string())),
                }
                if buffer[..bytes.len()] != *bytes { return Ok(false); }
            }
        }
        std::io::Read::read(&mut local, &mut buffer[..1]).map(|size| size == 0)
            .map_err(|error| SdkError::Internal(error.to_string()))
    }

    pub async fn matches_container(&self, path: &str, version: &str) -> SdkResult<bool> {
        let mut headers = HeaderMap::new();
        headers.insert(IF_MATCH, HeaderValue::from_str(version).map_err(|error| SdkError::Internal(error.to_string()))?);
        let response = self.send(Method::HEAD, self.resource_url(path)?, headers, None).await?;
        if response.status() != StatusCode::OK || response.headers().get(ETAG).and_then(|value| value.to_str().ok()) != Some(version) {
            return Err(SdkError::Internal("remote version changed during container recovery".into()));
        }
        ldp_container_type(response.headers())
    }

    pub async fn head(&self, relative: &str) -> SdkResult<Option<HeadInfo>> {
        let url = self.resource_url(relative)?;
        let response = self.send(Method::HEAD, url, HeaderMap::new(), None).await?;
        if response.status() == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        if !response.status().is_success() {
            return Err(SdkError::Internal(format!("HEAD {relative} failed: {}", response.status())));
        }
        let headers = response.headers().clone();
        let size = headers
            .get(CONTENT_LENGTH)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.parse::<u64>().ok())
            .unwrap_or(0);
        let version = headers.get(ETAG).and_then(|value| value.to_str().ok()).map(str::to_string);
        let last_modified = headers
            .get(LAST_MODIFIED)
            .and_then(|value| value.to_str().ok())
            .and_then(parse_http_date);
        let is_dir = relative.ends_with('/') || ldp_container_type(&headers)?;
        Ok(Some(HeadInfo { size, version, is_dir, last_modified }))
    }

    pub async fn list(&self, prefix: &str, cursor: Option<&str>) -> SdkResult<ListResponse> {
        let mut url = self.list_url(prefix)?;
        if let Some(cursor) = cursor {
            url.query_pairs_mut().append_pair("cursor", cursor);
        }
        let response = self.send(Method::GET, url, HeaderMap::new(), None).await?;
        if response.status() == StatusCode::UNAUTHORIZED || response.status() == StatusCode::FORBIDDEN {
            return Err(SdkError::Internal(format!("Pod directory listing denied: {}", response.status())));
        }
        if !response.status().is_success() {
            return Err(SdkError::Internal(format!("Pod directory listing failed: {}", response.status())));
        }
        response
            .json()
            .await
            .map_err(|error| SdkError::Internal(format!("Pod directory listing was not JSON: {error}")))
    }

    /// Follows `nextCursor` to completion. A response that claims truncation
    /// without a cursor, or that keeps truncating beyond the page cap, is an
    /// error rather than a silently partial listing.
    pub async fn list_all(&self, prefix: &str) -> SdkResult<Vec<ListEntry>> {
        let mut entries = Vec::new();
        let mut cursor: Option<String> = None;
        let mut pages = 0;
        loop {
            let page = self.list(prefix, cursor.as_deref()).await?;
            entries.extend(page.entries);
            match page.next_cursor {
                Some(next) if !next.is_empty() => {
                    cursor = Some(next);
                    pages += 1;
                    if pages > 100 {
                        return Err(SdkError::Internal("Pod directory listing exceeded the page cap".to_string()));
                    }
                }
                _ => {
                    if !page.complete {
                        return Err(SdkError::Internal(
                            "Pod directory listing was incomplete without a continuation cursor".to_string(),
                        ));
                    }
                    return Ok(entries);
                }
            }
        }
    }

    pub async fn get_full(&self, path: &str) -> SdkResult<Vec<u8>> {
        let url = self.resource_url(path)?;
        let response = self.send(Method::GET, url, HeaderMap::new(), None).await?;
        if response.status() == StatusCode::NOT_FOUND {
            return Err(SdkError::Fs(FsError::NotFound));
        }
        if !response.status().is_success() {
            return Err(SdkError::Internal(format!("GET {path} failed: {}", response.status())));
        }
        let bytes = response
            .bytes()
            .await
            .map_err(|error| SdkError::Internal(format!("reading {path} body failed: {error}")))?;
        Ok(bytes.to_vec())
    }

    /// Returns `(bytes, rangeIgnored)`. `rangeIgnored` is true when the server
    /// answered 200 and the slice was produced locally.
    pub async fn get_range(&self, path: &str, offset: u64, size: u64) -> SdkResult<(Vec<u8>, bool)> {
        let url = self.resource_url(path)?;
        let request_range = |end: u64| {
            let mut headers = HeaderMap::new();
            headers.insert(RANGE, HeaderValue::from_str(&format!("bytes={offset}-{end}")).unwrap());
            headers.insert(ACCEPT, HeaderValue::from_static("application/octet-stream"));
            headers
        };
        let response = self
            .send(Method::GET, url.clone(), request_range(offset + size.saturating_sub(1)), None)
            .await?;
        // A strict server answers 416 when the requested end crosses EOF. Only
        // an offset at/after the resource total is a normal EOF; otherwise clamp
        // to the real size and retry.
        let response = if response.status() == StatusCode::RANGE_NOT_SATISFIABLE {
            let total_from_header = response
                .headers()
                .get(CONTENT_RANGE)
                .and_then(|value| value.to_str().ok())
                .and_then(|value| value.strip_prefix("bytes */"))
                .and_then(|value| value.parse::<u64>().ok());
            let total = match total_from_header {
                Some(total) => Some(total),
                None => self.head(path).await?.map(|info| info.size),
            };
            let Some(total) = total else {
                return Err(SdkError::Internal(format!("416 for {path} without a usable total size")));
            };
            if offset >= total {
                return Ok((Vec::new(), false));
            }
            self.send(Method::GET, url, request_range(total.saturating_sub(1)), None).await?
        } else {
            response
        };
        if response.status() == StatusCode::NOT_FOUND {
            return Err(SdkError::Fs(FsError::NotFound));
        }
        if response.status() == StatusCode::RANGE_NOT_SATISFIABLE {
            // A read entirely past EOF is a normal short read, not an error.
            return Ok((Vec::new(), false));
        }
        if !response.status().is_success() {
            return Err(SdkError::Internal(format!("range GET {path} failed: {}", response.status())));
        }
        let partial = response.status() == StatusCode::PARTIAL_CONTENT;
        let content_range = response
            .headers()
            .get(CONTENT_RANGE)
            .and_then(|value| value.to_str().ok())
            .map(str::to_string);
        let bytes = response
            .bytes()
            .await
            .map_err(|error| SdkError::Internal(format!("reading range of {path} failed: {error}")))?;
        if partial || content_range.is_some() {
            if let Some(content_range) = &content_range {
                let start = content_range
                    .strip_prefix("bytes ")
                    .and_then(|value| value.split('-').next())
                    .and_then(|value| value.parse::<u64>().ok());
                if start != Some(offset) {
                    return Err(SdkError::Internal(format!(
                        "range response for {path} started at {start:?}, expected {offset}"
                    )));
                }
            }
            return Ok((bytes.to_vec(), false));
        }
        let start = offset as usize;
        let end = (offset + size) as usize;
        let slice = bytes.get(start..end.min(bytes.len())).unwrap_or_default().to_vec();
        Ok((slice, true))
    }

    pub async fn put(
        &self,
        path: &str,
        data: Vec<u8>,
        create: bool,
        base_version: Option<&str>,
        content_type: &str,
    ) -> SdkResult<Option<String>> {
        let mut headers = HeaderMap::new();
        headers.insert(
            CONTENT_TYPE,
            HeaderValue::from_str(content_type).map_err(|error| SdkError::Internal(error.to_string()))?,
        );
        if create {
            headers.insert(IF_NONE_MATCH, HeaderValue::from_static("*"));
        } else {
            let version = base_version.ok_or_else(|| {
                SdkError::Internal(format!("refusing unconditional overwrite of {path}: no ETag available"))
            })?;
            headers.insert(
                IF_MATCH,
                HeaderValue::from_str(version).map_err(|error| SdkError::Internal(error.to_string()))?,
            );
        }
        headers.insert(CONTENT_LENGTH, HeaderValue::from_str(&data.len().to_string()).unwrap());
        let url = self.resource_url(path)?;
        let response = self.send(Method::PUT, url, headers, Some(data)).await?;
        if response.status() == StatusCode::PRECONDITION_FAILED {
            return Err(SdkError::Internal(format!("version conflict writing {path}")));
        }
        if !response.status().is_success() {
            return Err(SdkError::Internal(format!("PUT {path} failed: {}", response.status())));
        }
        // Do NOT fall back to a HEAD here: another writer may have changed the
        // resource between the PUT and the HEAD, and binding that version to the
        // buffer we just wrote would be wrong. A missing ETag leaves the version
        // unknown, which forces a fresh handle before any further conditional
        // write instead of risking an unconditional overwrite.
        Ok(response.headers().get(ETAG).and_then(|value| value.to_str().ok()).map(str::to_string))
    }

    pub async fn delete(&self, path: &str, version: Option<&str>) -> SdkResult<()> {
        // A delete without a version baseline would be unconditional; refuse it.
        let version = version.ok_or_else(|| {
            SdkError::Internal(format!("refusing unconditional delete of {path}: no ETag baseline"))
        })?;
        let mut headers = HeaderMap::new();
        headers.insert(
            IF_MATCH,
            HeaderValue::from_str(version).map_err(|error| SdkError::Internal(error.to_string()))?,
        );
        let url = self.resource_url(path)?;
        let response = self.send(Method::DELETE, url, headers, None).await?;
        if response.status() == StatusCode::PRECONDITION_FAILED {
            return Err(SdkError::Internal(format!("version conflict deleting {path}")));
        }
        if response.status() == StatusCode::NOT_FOUND {
            return Err(SdkError::Fs(FsError::NotFound));
        }
        if !response.status().is_success() {
            return Err(SdkError::Internal(format!("DELETE {path} failed: {}", response.status())));
        }
        Ok(())
    }
}

#[derive(Debug, Clone)]
struct MetaState {
    version: Option<String>,
    size: u64,
    is_dir: bool,
    mtime_sec: i64,
    mtime_nsec: u32,
}

#[derive(Debug, Default)]
struct Inner {
    by_ino: HashMap<i64, String>,
    by_path: HashMap<String, i64>,
    dir_inos: HashSet<i64>,
    meta_by_path: HashMap<String, MetaState>,
    next: i64,
}

fn now_unix_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_secs() as i64)
        .unwrap_or(0)
}

pub struct PodHttpFileSystem {
    shared: Arc<PodClient>,
    uid: u32,
    gid: u32,
    inner: Mutex<Inner>,
    overlay: Option<Arc<SessionOverlay>>,
}

impl PodHttpFileSystem {
    pub fn new(
        base: &str,
        token: Option<String>,
        uid: u32,
        gid: u32,
        overlay: Option<Arc<SessionOverlay>>,
    ) -> anyhow::Result<Self> {
        let mut inner = Inner { next: 2, ..Default::default() };
        inner.by_ino.insert(ROOT_INO, String::new());
        inner.by_path.insert(String::new(), ROOT_INO);
        inner.dir_inos.insert(ROOT_INO);
        Ok(Self {
            shared: Arc::new(PodClient::new(base, token)?),
            uid,
            gid,
            inner: Mutex::new(inner),
            overlay,
        })
    }

    async fn ino_for(&self, relative: &str) -> i64 {
        let mut inner = self.inner.lock().await;
        if let Some(existing) = inner.by_path.get(relative) {
            return *existing;
        }
        let ino = inner.next;
        inner.next += 1;
        inner.by_ino.insert(ino, relative.to_string());
        inner.by_path.insert(relative.to_string(), ino);
        ino
    }

    async fn path_for(&self, ino: i64) -> SdkResult<String> {
        if ino == ROOT_INO {
            return Ok(String::new());
        }
        self.inner
            .lock()
            .await
            .by_ino
            .get(&ino)
            .cloned()
            .ok_or(SdkError::Fs(FsError::NotFound))
    }

    async fn is_dir_ino(&self, ino: i64) -> bool {
        self.inner.lock().await.dir_inos.contains(&ino)
    }

    async fn forget_ino(&self, ino: i64) {
        let mut inner = self.inner.lock().await;
        inner.dir_inos.remove(&ino);
        if let Some(path) = inner.by_ino.remove(&ino) {
            inner.by_path.remove(&path);
            inner.meta_by_path.remove(&path);
        }
    }

    async fn touch_dir_meta(&self, dir_path: &str) {
        let mut inner = self.inner.lock().await;
        let now = now_unix_secs();
        match inner.meta_by_path.get_mut(dir_path) {
            Some(existing) => {
                if now > existing.mtime_sec {
                    existing.mtime_sec = now;
                    existing.mtime_nsec = 0;
                } else {
                    existing.mtime_nsec = existing.mtime_nsec.saturating_add(1);
                }
            }
            None => {
                inner.meta_by_path.insert(
                    dir_path.to_string(),
                    MetaState {
                        version: None,
                        size: 0,
                        is_dir: true,
                        mtime_sec: now,
                        mtime_nsec: 0,
                    },
                );
            }
        }
    }

    async fn clear_path_meta(&self, path: &str) {
        self.inner.lock().await.meta_by_path.remove(path);
    }

    /// Build stable `Stats` for `(ino, path, info)`:
    /// - Keeps `mtime`/`ctime` constant across repeated `GETATTR`/`LOOKUP`/
    ///   `READDIRPLUS` calls when `ETag`/size/kind are unchanged (preventing
    ///   NFSv3 `cookieverf` churn).
    /// - Advances `mtime`/`ctime` monotonically whenever `ETag`, `size`, or
    ///   `is_dir` changes so NFS clients immediately invalidate stale caches.
    async fn stats_for(&self, ino: i64, path: &str, info: &HeadInfo) -> Stats {
        let mut inner = self.inner.lock().await;
        if info.is_dir {
            inner.dir_inos.insert(ino);
        } else {
            inner.dir_inos.remove(&ino);
        }
        let (mtime_sec, mtime_nsec) = match inner.meta_by_path.get_mut(path) {
            Some(prev) => {
                let version_changed = match (&prev.version, &info.version) {
                    (Some(old), Some(new)) => old != new,
                    _ => false,
                };
                let changed = version_changed || prev.is_dir != info.is_dir || (!info.is_dir && prev.size != info.size);
                if changed {
                    let candidate = info.last_modified.unwrap_or_else(now_unix_secs);
                    let (sec, nsec) = if candidate > prev.mtime_sec {
                        (candidate, 0)
                    } else {
                        (prev.mtime_sec, prev.mtime_nsec.saturating_add(1))
                    };
                    prev.mtime_sec = sec;
                    prev.mtime_nsec = nsec;
                    prev.size = info.size;
                    prev.is_dir = info.is_dir;
                    if info.version.is_some() {
                        prev.version = info.version.clone();
                    }
                    (sec, nsec)
                } else {
                    if prev.version.is_none() && info.version.is_some() {
                        prev.version = info.version.clone();
                    }
                    if let Some(lm) = info.last_modified {
                        if lm > prev.mtime_sec {
                            prev.mtime_sec = lm;
                            prev.mtime_nsec = 0;
                        }
                    }
                    (prev.mtime_sec, prev.mtime_nsec)
                }
            }
            None => {
                let sec = info.last_modified.unwrap_or_else(now_unix_secs);
                inner.meta_by_path.insert(
                    path.to_string(),
                    MetaState {
                        version: info.version.clone(),
                        size: info.size,
                        is_dir: info.is_dir,
                        mtime_sec: sec,
                        mtime_nsec: 0,
                    },
                );
                (sec, 0)
            }
        };
        Stats {
            ino,
            mode: if info.is_dir { DEFAULT_DIR_MODE } else { DEFAULT_FILE_MODE },
            nlink: if info.is_dir { 2 } else { 1 },
            uid: self.uid,
            gid: self.gid,
            size: if info.is_dir { 4096 } else { info.size as i64 },
            atime: mtime_sec,
            mtime: mtime_sec,
            ctime: mtime_sec,
            atime_nsec: mtime_nsec,
            mtime_nsec,
            ctime_nsec: mtime_nsec,
            rdev: 0,
        }
    }

    async fn resolve_list_entry_info(&self, child: &str, entry: &ListEntry) -> SdkResult<HeadInfo> {
        let is_dir = entry.kind == "container";
        if is_dir {
            return Ok(HeadInfo { size: 0, version: None, is_dir: true, last_modified: None });
        }
        if let Some(size) = entry.size {
            return Ok(HeadInfo { size, version: None, is_dir: false, last_modified: None });
        }
        // Live Xpod `/-/agent-directory/list` may omit `size` when container
        // metadata has no `contentLength`. Fall back to metadata-only `HEAD`
        // (zero body GET) so NFS `LOOKUP`/`READDIRPLUS` never reports size 0
        // for a non-empty file.
        if let Some(head) = self.shared.head(child).await? {
            return Ok(head);
        }
        Ok(HeadInfo { size: 0, version: None, is_dir: false, last_modified: None })
    }

    fn child_path(parent: &str, name: &str) -> SdkResult<String> {
        if name.is_empty() || name.contains('/') || name == "." || name == ".." {
            return Err(SdkError::Fs(FsError::InvalidPath));
        }
        if parent.is_empty() {
            Ok(name.to_string())
        } else if parent.ends_with('/') {
            Ok(format!("{parent}{name}"))
        } else {
            Ok(format!("{parent}/{name}"))
        }
    }

    fn immediate_children(prefix: &str, entries: &[ListEntry]) -> Vec<(String, ListEntry)> {
        let mut seen: HashMap<String, ListEntry> = HashMap::new();
        for entry in entries {
            let remainder = entry.path.strip_prefix(prefix).unwrap_or(&entry.path);
            let segments: Vec<&str> = remainder.split('/').filter(|segment| !segment.is_empty()).collect();
            if segments.len() != 1 {
                continue;
            }
            seen.insert(segments[0].to_string(), entry.clone());
        }
        let mut result: Vec<(String, ListEntry)> = seen.into_iter().collect();
        result.sort_by(|left, right| left.0.cmp(&right.0));
        result
    }

    async fn list_prefix(&self, path: &str) -> SdkResult<(String, Vec<ListEntry>)> {
        let prefix = if path.is_empty() { String::new() } else { format!("{path}/") };
        let entries = self.shared.list_all(&prefix).await?;
        Ok((prefix, entries))
    }
}

#[async_trait]
impl FileSystem for PodHttpFileSystem {
    async fn lookup(&self, parent_ino: i64, name: &str) -> SdkResult<Option<Stats>> {
        if name == "." {
            return self.getattr(parent_ino).await;
        }
        if name == ".." {
            let parent = self.path_for(parent_ino).await?;
            let grand = match parent.trim_end_matches('/').rsplit_once('/') {
                Some((head, _)) => head.to_string(),
                None => String::new(),
            };
            let ino = self.ino_for(&grand).await;
            return self.getattr(ino).await;
        }
        let parent = self.path_for(parent_ino).await?;
        let child = Self::child_path(&parent, name)?;
        if let Some(overlay) = &self.overlay {
            if overlay.is_deleted(&child).map_err(|error| SdkError::Internal(error.to_string()))? { return Ok(None); }
            if let Some((size, _, is_dir)) = overlay.stat(&child).map_err(|error| SdkError::Internal(error.to_string()))? {
                let ino = self.ino_for(&child).await;
                let info = HeadInfo { size, version: None, is_dir, last_modified: None };
                return Ok(Some(self.stats_for(ino, &child, &info).await));
            }
        }
        let (prefix, entries) = self.list_prefix(&parent).await?;
        let found = Self::immediate_children(&prefix, &entries).into_iter().find(|(candidate, _)| candidate == name);
        if found.is_none() { return Ok(None); }
        let (_, entry) = found.unwrap();
        let info = self.resolve_list_entry_info(&child, &entry).await?;
        let ino = self.ino_for(&child).await;
        Ok(Some(self.stats_for(ino, &child, &info).await))
    }

    async fn getattr(&self, ino: i64) -> SdkResult<Option<Stats>> {
        let path = self.path_for(ino).await?;
        if path.is_empty() {
            let root_info = HeadInfo { size: 0, version: None, is_dir: true, last_modified: None };
            return Ok(Some(self.stats_for(ROOT_INO, "", &root_info).await));
        }
        if let Some(overlay) = &self.overlay {
            if let Some((size, _content_type, is_dir)) = overlay.stat(&path).map_err(|error| SdkError::Internal(error.to_string()))? {
                let info = HeadInfo { size, version: None, is_dir, last_modified: None };
                return Ok(Some(self.stats_for(ino, &path, &info).await));
            }
            if overlay.is_deleted(&path).map_err(|error| SdkError::Internal(error.to_string()))? {
                return Ok(None);
            }
        }
        let container_path = format!("{path}/");
        let head = if self.is_dir_ino(ino).await {
            match self.shared.head(&container_path).await? {
                Some(info) => Some(info),
                None => self.shared.head(&path).await?,
            }
        } else {
            match self.shared.head(&path).await? {
                Some(info) => Some(info),
                None => self.shared.head(&container_path).await?,
            }
        };
        match head {
            Some(info) => Ok(Some(self.stats_for(ino, &path, &info).await)),
            None => Ok(None),
        }
    }

    async fn readlink(&self, _ino: i64) -> SdkResult<Option<String>> {
        Ok(None)
    }

    async fn readdir(&self, ino: i64) -> SdkResult<Option<Vec<String>>> {
        let path = self.path_for(ino).await?;
        let (prefix, entries) = self.list_prefix(&path).await?;
        let mut names: Vec<String> = Self::immediate_children(&prefix, &entries).into_iter().map(|(name, _)| name).collect();
        if let Some(overlay) = &self.overlay {
            for (pending_path, deleted) in overlay.entry_paths().map_err(|error| SdkError::Internal(error.to_string()))? {
                let Some(remainder) = pending_path.strip_prefix(&prefix) else { continue; };
                let segments: Vec<&str> = remainder.split('/').filter(|segment| !segment.is_empty()).collect();
                if segments.len() != 1 {
                    continue;
                }
                let name = segments[0].to_string();
                names.retain(|candidate| candidate != &name);
                if !deleted {
                    names.push(name);
                }
            }
            names.sort();
        }
        Ok(Some(names))
    }

    async fn readdir_plus(&self, ino: i64) -> SdkResult<Option<Vec<DirEntry>>> {
        let path = self.path_for(ino).await?;
        let (prefix, entries) = self.list_prefix(&path).await?;
        let mut merged = Self::immediate_children(&prefix, &entries);
        if let Some(overlay) = &self.overlay {
            for (pending_path, deleted) in overlay.entry_paths().map_err(|error| SdkError::Internal(error.to_string()))? {
                let Some(remainder) = pending_path.strip_prefix(&prefix) else { continue; };
                let segments: Vec<&str> = remainder.split('/').filter(|segment| !segment.is_empty()).collect();
                if segments.len() != 1 {
                    continue;
                }
                let name = segments[0].to_string();
                merged.retain(|(candidate, _)| candidate != &name);
                if !deleted {
                    let (size, _, is_dir) = overlay.stat(&pending_path).map_err(|error| SdkError::Internal(error.to_string()))?.ok_or(SdkError::Fs(FsError::NotFound))?;
                    merged.push((name, ListEntry { path: pending_path.clone(), kind: if is_dir { "container" } else { "file" }.into(), size: Some(size) }));
                }
            }
            merged.sort_by(|left, right| left.0.cmp(&right.0));
        }
        let mut result = Vec::new();
        for (name, entry) in merged {
            let child = Self::child_path(&path, &name)?;
            let child_ino = self.ino_for(&child).await;
            let info = self.resolve_list_entry_info(&child, &entry).await?;
            result.push(DirEntry { name, stats: self.stats_for(child_ino, &child, &info).await });
        }
        Ok(Some(result))
    }

    async fn chmod(&self, _ino: i64, _mode: u32) -> SdkResult<()> {
        Ok(())
    }

    async fn chown(&self, _ino: i64, _uid: Option<u32>, _gid: Option<u32>) -> SdkResult<()> {
        Ok(())
    }

    async fn utimens(&self, _ino: i64, _atime: TimeChange, _mtime: TimeChange) -> SdkResult<()> {
        Ok(())
    }

    async fn open(&self, ino: i64, flags: i32) -> SdkResult<BoxedFile> {
        let path = self.path_for(ino).await?;
        let writable = flags & (libc::O_WRONLY | libc::O_RDWR) != 0;
        let version = match &self.overlay {
            Some(overlay) => match overlay.first_baseline(&path).map_err(|error| SdkError::Internal(error.to_string()))? {
                Some(base) => base,
                None => self.shared.head(&path).await?.and_then(|info| info.version),
            },
            None => self.shared.head(&path).await?.and_then(|info| info.version),
        };
        Ok(Arc::new(PodFile::new(
            self.shared.clone(),
            self.overlay.clone(),
            path,
            version,
            writable,
            "application/octet-stream".to_string(),
        )) as BoxedFile)
    }

    async fn mkdir(&self, parent_ino: i64, name: &str, _mode: u32, _uid: u32, _gid: u32) -> SdkResult<Stats> {
        let parent = self.path_for(parent_ino).await?;
        let child = Self::child_path(&parent, name)?;
        if let Some(overlay) = &self.overlay {
            if self.lookup(parent_ino, name).await?.is_some() { return Err(SdkError::Fs(FsError::AlreadyExists)); }
            overlay.mkdir(&child).map_err(|error| SdkError::Internal(error.to_string()))?;
            let ino = self.ino_for(&child).await;
            self.touch_dir_meta(&parent).await;
            let info = HeadInfo { size: 0, version: None, is_dir: true, last_modified: None };
            return Ok(self.stats_for(ino, &child, &info).await);
        }
        let container_path = format!("{child}/");
        let url = self.shared.resource_url(&container_path)?;
        let mut headers = HeaderMap::new();
        headers.insert(CONTENT_TYPE, HeaderValue::from_static("text/turtle"));
        headers.insert(IF_NONE_MATCH, HeaderValue::from_static("*"));
        headers.insert(LINK, HeaderValue::from_static("<http://www.w3.org/ns/ldp#BasicContainer>; rel=\"type\""));
        let response = self.shared.send(Method::PUT, url, headers, Some(Vec::new())).await?;
        if response.status() == StatusCode::PRECONDITION_FAILED {
            return Err(SdkError::Fs(FsError::AlreadyExists));
        }
        if !response.status().is_success() {
            return Err(SdkError::Internal(format!("mkdir {child} failed: {}", response.status())));
        }
        let ino = self.ino_for(&child).await;
        self.touch_dir_meta(&parent).await;
        let info = HeadInfo { size: 0, version: None, is_dir: true, last_modified: None };
        Ok(self.stats_for(ino, &child, &info).await)
    }

    async fn create_file(
        &self,
        parent_ino: i64,
        name: &str,
        _mode: u32,
        _uid: u32,
        _gid: u32,
    ) -> SdkResult<(Stats, BoxedFile)> {
        let parent = self.path_for(parent_ino).await?;
        let child = Self::child_path(&parent, name)?;
        let observed = self.shared.head(&child).await?;
        let base = if let Some(overlay) = &self.overlay {
            let deleted = overlay.is_deleted(&child).map_err(|error| SdkError::Internal(error.to_string()))?;
            if !deleted && (observed.is_some() || overlay.stat(&child).map_err(|error| SdkError::Internal(error.to_string()))?.is_some()) {
                return Err(SdkError::Fs(FsError::AlreadyExists));
            }
            None
        } else { observed.and_then(|info| info.version) };
        let base = if let Some(overlay) = &self.overlay {
            overlay.put(&child, Vec::new(), "application/octet-stream", base.clone()).map_err(|error| SdkError::Internal(error.to_string()))?;
            base
        } else {
            self.shared.put(&child,Vec::new(), true, None, "application/octet-stream").await?
        };
        let ino = self.ino_for(&child).await;
        self.touch_dir_meta(&parent).await;
        let info = HeadInfo { size: 0, version: base.clone(), is_dir: false, last_modified: None };
        let stats = self.stats_for(ino, &child, &info).await;
        let file = Arc::new(PodFile::new(
            self.shared.clone(),
            self.overlay.clone(),
            child,
            base.clone(),
            true,
            "application/octet-stream".to_string(),
        )) as BoxedFile;
        Ok((stats, file))
    }

    async fn mknod(&self, parent_ino: i64, name: &str, _mode: u32, _rdev: u64, uid: u32, gid: u32) -> SdkResult<Stats> {
        let (stats, _file) = self.create_file(parent_ino, name, DEFAULT_FILE_MODE, uid, gid).await?;
        Ok(stats)
    }

    async fn symlink(&self, _parent_ino: i64, _name: &str, _target: &str, _uid: u32, _gid: u32) -> SdkResult<Stats> {
        Err(SdkError::Fs(FsError::InvalidPath))
    }

    async fn unlink(&self, parent_ino: i64, name: &str) -> SdkResult<()> {
        let parent = self.path_for(parent_ino).await?;
        let child = Self::child_path(&parent, name)?;
        let version = self.shared.head(&child).await?.and_then(|info| info.version);
        if let Some(overlay) = &self.overlay {
            overlay.delete(&child, version).map_err(|error| SdkError::Internal(error.to_string()))?;
            self.clear_path_meta(&child).await;
            self.touch_dir_meta(&parent).await;
            return Ok(());
        }
        self.shared.delete(&child, version.as_deref()).await?;
        self.clear_path_meta(&child).await;
        self.touch_dir_meta(&parent).await;
        Ok(())
    }

    async fn rmdir(&self, parent_ino: i64, name: &str) -> SdkResult<()> {
        let parent = self.path_for(parent_ino).await?;
        let child = Self::child_path(&parent, name)?;
        let ino = self.ino_for(&child).await;
        if !self.readdir(ino).await?.unwrap_or_default().is_empty() {
            return Err(SdkError::Fs(FsError::NotEmpty));
        }
        let container = format!("{child}/");
        let version = self.shared.head(&container).await?.and_then(|info| info.version);
        if let Some(overlay) = &self.overlay {
            overlay.delete_directory(&child, version).map_err(|error| SdkError::Internal(error.to_string()))?;
            self.clear_path_meta(&child).await;
            self.touch_dir_meta(&parent).await;
            return Ok(());
        }
        self.shared.delete(&container, version.as_deref()).await?;
        self.clear_path_meta(&child).await;
        self.touch_dir_meta(&parent).await;
        Ok(())
    }

    async fn link(&self, _ino: i64, _newparent_ino: i64, _newname: &str) -> SdkResult<Stats> {
        Err(SdkError::Fs(FsError::InvalidPath))
    }

    async fn rename(
        &self,
        oldparent_ino: i64,
        oldname: &str,
        newparent_ino: i64,
        newname: &str,
    ) -> SdkResult<()> {
        let old_parent = self.path_for(oldparent_ino).await?;
        let new_parent = self.path_for(newparent_ino).await?;
        let source = Self::child_path(&old_parent, oldname)?;
        let target = Self::child_path(&new_parent, newname)?;
        let from_info = self.shared.head(&source).await?;
        let to_info = self.shared.head(&target).await?;
        if from_info.as_ref().is_some_and(|info| info.is_dir) || to_info.as_ref().is_some_and(|info| info.is_dir) {
            return Err(SdkError::Fs(FsError::InvalidPath));
        }
        let from_base = from_info.and_then(|info| info.version);
        let to_base = to_info.and_then(|info| info.version);
        if let Some(overlay) = &self.overlay {
            // Ensure the source exists in the overlay view before renaming.
            if overlay.stat(&source).map_err(|error| SdkError::Internal(error.to_string()))?.is_none() {
                let file = PodFile::new(self.shared.clone(), self.overlay.clone(), source.clone(), from_base.clone(), true, "application/octet-stream".into());
                file.edit_overlay(None, &[], None).await?;
            }
            overlay.rename(&source, &target, from_base, to_base).map_err(|error| SdkError::Internal(error.to_string()))?;
            self.clear_path_meta(&source).await;
            self.clear_path_meta(&target).await;
            self.touch_dir_meta(&old_parent).await;
            if new_parent != old_parent {
                self.touch_dir_meta(&new_parent).await;
            }
            return Ok(());
        }
        let info = self.shared.head(&source).await?.ok_or(SdkError::Fs(FsError::NotFound))?;
        let content = self.shared.get_full(&source).await?;
        match self.shared.head(&target).await? {
            Some(existing) => {
                self.shared
                    .put(&target, content, false, existing.version.as_deref(), "application/octet-stream")
                    .await?;
            }
            None => {
                self.shared.put(&target, content, true, None, "application/octet-stream").await?;
            }
        }
        self.shared.delete(&source, info.version.as_deref()).await?;
        self.clear_path_meta(&source).await;
        self.clear_path_meta(&target).await;
        self.touch_dir_meta(&old_parent).await;
        if new_parent != old_parent {
            self.touch_dir_meta(&new_parent).await;
        }
        Ok(())
    }

    async fn statfs(&self) -> SdkResult<FilesystemStats> {
        Ok(FilesystemStats { inodes: 1, bytes_used: 0 })
    }

    async fn forget(&self, ino: i64, _nlookup: u64) {
        self.forget_ino(ino).await;
    }
}

/// Open file handle backed by the session overlay. The overlay (not this
/// handle) is the authority, so an NFS layer that reopens per write still sees
/// the dirty content. `fsync` only guarantees local durability; the Pod is
/// written only by an explicit commit.
pub struct PodFile {
    shared: Arc<PodClient>,
    overlay: Option<Arc<SessionOverlay>>,
    path: String,
    content_type: String,
    writable: bool,
    version: Mutex<Option<String>>,
}

impl PodFile {
    fn new(
        shared: Arc<PodClient>,
        overlay: Option<Arc<SessionOverlay>>,
        path: String,
        version: Option<String>,
        writable: bool,
        content_type: String,
    ) -> Self {
        Self { shared, overlay, path, content_type, writable, version: Mutex::new(version) }
    }

    async fn load_full(&self) -> SdkResult<Vec<u8>> {
        if let Some(overlay) = &self.overlay {
            if let Some((data, _)) = overlay.get(&self.path).map_err(|error| SdkError::Internal(error.to_string()))? {
                return Ok(data);
            }
        }
        self.shared.get_full(&self.path).await
    }

    async fn edit_overlay(&self, offset: Option<u64>, data: &[u8], truncate: Option<u64>) -> SdkResult<()> {
        let overlay = self.overlay.as_ref().unwrap();
        let observed = overlay.first_baseline(&self.path).map_err(|error| SdkError::Internal(error.to_string()))?;
        let baseline = self.base_version().await?;
        let mut seed = None;
        if observed.is_none() {
            let version = baseline.as_ref().ok_or_else(|| SdkError::Internal("copy-up requires an observed ETag".into()))?;
            if truncate != Some(0) {
                let suffix = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
                let location = overlay.dir().join(format!("seed-{}-{suffix}", std::process::id()));
                let mut file = std::fs::OpenOptions::new().create_new(true).write(true).open(&location)
                    .map_err(|error| SdkError::Internal(error.to_string()))?;
                let copied = self.shared.copy_to(&self.path, version, &mut file).await;
                if let Err(error) = copied { let _ = std::fs::remove_file(&location); return Err(error); }
                seed = Some(location);
            }
        }
        let result = overlay.edit(&self.path, seed.as_deref(), baseline, &self.content_type, offset, data, truncate)
            .map_err(|error| SdkError::Internal(error.to_string()));
        if let Some(seed) = seed { let _ = std::fs::remove_file(seed); }
        result
    }

    async fn base_version(&self) -> SdkResult<Option<String>> {
        if let Some(overlay) = &self.overlay {
            if let Some(base) = overlay.first_baseline(&self.path).map_err(|error| SdkError::Internal(error.to_string()))? {
                return Ok(base);
            }
        }
        Ok(self.version.lock().await.clone())
    }

}

#[async_trait]
impl File for PodFile {
    async fn pread(&self, offset: u64, size: u64) -> SdkResult<Vec<u8>> {
        if let Some(overlay) = &self.overlay {
            if let Some(data) = overlay.read_range(&self.path, offset, size).map_err(|error| SdkError::Internal(error.to_string()))? {
                return Ok(data);
            }
        }
        let (data, _ignored) = self.shared.get_range(&self.path, offset, size).await?;
        Ok(data)
    }

    async fn pwrite(&self, offset: u64, data: &[u8]) -> SdkResult<()> {
        if !self.writable {
            return Err(SdkError::Fs(FsError::InvalidPath));
        }
        if self.overlay.is_some() { return self.edit_overlay(Some(offset), data, None).await; }
        let mut buffer = self.load_full().await?;
        let required = offset as usize + data.len();
        if buffer.len() < required {
            buffer.resize(required, 0);
        }
        buffer[offset as usize..required].copy_from_slice(data);
        let version = self.version.lock().await.clone();
        let new_version = self.shared.put(&self.path, buffer, false, version.as_deref(), &self.content_type).await?;
        *self.version.lock().await = new_version;
        Ok(())
    }

    async fn truncate(&self, size: u64) -> SdkResult<()> {
        if !self.writable {
            return Err(SdkError::Fs(FsError::InvalidPath));
        }
        if self.overlay.is_some() { return self.edit_overlay(None, &[], Some(size)).await; }
        let mut buffer = self.load_full().await?;
        buffer.resize(size as usize, 0);
        let version = self.version.lock().await.clone();
        let new_version = self.shared.put(&self.path, buffer, false, version.as_deref(), &self.content_type).await?;
        *self.version.lock().await = new_version;
        Ok(())
    }

    async fn fsync(&self) -> SdkResult<()> {
        if let Some(overlay) = &self.overlay {
            overlay.fsync().map_err(|error| SdkError::Internal(error.to_string()))?;
        }
        Ok(())
    }

    async fn fstat(&self) -> SdkResult<Stats> {
        if let Some(overlay) = &self.overlay {
            if let Some((size, _, is_dir)) = overlay.stat(&self.path).map_err(|error| SdkError::Internal(error.to_string()))? {
                return Ok(Stats {
                    ino: ROOT_INO + 1,
                    mode: if is_dir { DEFAULT_DIR_MODE } else { DEFAULT_FILE_MODE },
                    nlink: 1,
                    uid: 0,
                    gid: 0,
                    size: size as i64,
                    atime: 0,
                    mtime: 0,
                    ctime: 0,
                    atime_nsec: 0,
                    mtime_nsec: 0,
                    ctime_nsec: 0,
                    rdev: 0,
                });
            }
        }
        let info = self.shared.head(&self.path).await?.ok_or(SdkError::Fs(FsError::NotFound))?;
        Ok(Stats {
            ino: ROOT_INO + 1,
            mode: if info.is_dir { DEFAULT_DIR_MODE } else { DEFAULT_FILE_MODE },
            nlink: 1,
            uid: 0,
            gid: 0,
            size: info.size as i64,
            atime: 0,
            mtime: 0,
            ctime: 0,
            atime_nsec: 0,
            mtime_nsec: 0,
            ctime_nsec: 0,
            rdev: 0,
        })
    }
}

const _: u32 = S_IFREG | S_IFDIR;

#[cfg(test)]
mod macos_nfs_fix_tests {
    use super::*;
    use crate::fixture::FixturePod;
    use agentfs::nfs::AgentNFS;
    use agentfs::nfsserve::tcp::{NFSTcp, NFSTcpListener};
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::TcpListener as StdTcpListener;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpStream;

    #[test]
    fn encode_relative_preserves_rfc3986_unreserved_chars() {
        assert_eq!(PodClient::encode_relative("seed.txt"), "seed.txt");
        assert_eq!(PodClient::encode_relative("conflict-409-412"), "conflict-409-412");
        assert_eq!(
            PodClient::encode_relative("a_b~1/sub.dir/hello world.txt"),
            "a_b~1/sub.dir/hello%20world.txt"
        );
    }

    #[test]
    fn parse_http_date_parses_imf_fixdate() {
        assert_eq!(parse_http_date("Thu, 01 Jan 1970 00:00:00 GMT"), Some(0));
        assert_eq!(parse_http_date("Wed, 21 Oct 2015 07:28:00 GMT"), Some(1_445_412_480));
        assert_eq!(parse_http_date("Wed, 21 Oct 2015 -1:28:00 GMT"), None);
        assert_eq!(parse_http_date("Wed, 21 Oct 2015 07:-1:00 GMT"), None);
        assert_eq!(parse_http_date("Wed, 21 Oct 2015 07:28:-5 GMT"), None);
        assert_eq!(parse_http_date("invalid"), None);
    }

    /// Minimal HTTP fixture simulating live Xpod quirks:
    /// - `/-/agent-directory/list` omits `size` for files (just like live Xpod when
    ///   container metadata has no `contentLength`).
    /// - Container `HEAD /pod/probe` returns 404 while `HEAD /pod/probe/` returns 200
    ///   with LDP BasicContainer `Link` header.
    struct LiveQuirkPod {
        pod_root: String,
        body_gets: Arc<AtomicUsize>,
        stop: Arc<std::sync::atomic::AtomicBool>,
        handle: Option<std::thread::JoinHandle<()>>,
    }

    impl LiveQuirkPod {
        fn start() -> Self {
            let listener = StdTcpListener::bind("127.0.0.1:0").unwrap();
            listener.set_nonblocking(true).unwrap();
            let addr = listener.local_addr().unwrap();
            let body_gets = Arc::new(AtomicUsize::new(0));
            let body_gets_bg = body_gets.clone();
            let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let stop_bg = stop.clone();
            let handle = std::thread::spawn(move || {
                while !stop_bg.load(Ordering::Relaxed) {
                    let Ok((mut stream, _)) = listener.accept() else {
                        std::thread::sleep(std::time::Duration::from_millis(5));
                        continue;
                    };
                    let _ = stream.set_nonblocking(false);
                    let mut reader = BufReader::new(stream.try_clone().unwrap());
                    let mut req_line = String::new();
                    if reader.read_line(&mut req_line).unwrap_or(0) == 0 {
                        continue;
                    }
                    let mut hdr = String::new();
                    loop {
                        hdr.clear();
                        if reader.read_line(&mut hdr).unwrap_or(0) == 0 || hdr == "\r\n" {
                            break;
                        }
                    }
                    let parts: Vec<&str> = req_line.split_whitespace().collect();
                    if parts.len() < 2 {
                        continue;
                    }
                    let (method, target) = (parts[0], parts[1]);
                    let (path, _query) = target.split_once('?').unwrap_or((target, ""));
                    let resp = match (method, path) {
                        ("GET", "/-/agent-directory/list") => {
                            let body = r#"{"entries":[{"path":"seed.txt","type":"file"},{"path":"probe/","type":"container"}],"complete":true}"#;
                            format!(
                                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                body.len(),
                                body
                            )
                        }
                        ("HEAD", "/pod/seed.txt") => {
                            "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 14\r\nETag: \"v1\"\r\nLast-Modified: Wed, 21 Oct 2015 07:28:00 GMT\r\nConnection: close\r\n\r\n".to_string()
                        }
                        ("GET", "/pod/seed.txt") => {
                            body_gets_bg.fetch_add(1, Ordering::SeqCst);
                            let body = "hello-from-pod";
                            format!(
                                "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nETag: \"v1\"\r\nConnection: close\r\n\r\n{}",
                                body.len(),
                                body
                            )
                        }
                        ("HEAD", "/pod/probe/") => {
                            "HTTP/1.1 200 OK\r\nContent-Type: text/turtle\r\nContent-Length: 0\r\nETag: \"d1\"\r\nLink: <http://www.w3.org/ns/ldp#BasicContainer>; rel=\"type\"\r\nConnection: close\r\n\r\n".to_string()
                        }
                        ("HEAD", "/pod/probe") => {
                            "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_string()
                        }
                        _ => {
                            "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_string()
                        }
                    };
                    let _ = stream.write_all(resp.as_bytes());
                }
            });
            Self {
                pod_root: format!("http://{addr}/pod/"),
                body_gets,
                stop,
                handle: Some(handle),
            }
        }
    }

    impl Drop for LiveQuirkPod {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::Relaxed);
            if let Some(handle) = self.handle.take() {
                let _ = handle.join();
            }
        }
    }

    #[tokio::test]
    async fn container_getattr_uses_trailing_slash_and_missing_list_size_uses_head() {
        let pod = LiveQuirkPod::start();
        let fs = PodHttpFileSystem::new(&pod.pod_root, None, 501, 20, None).unwrap();

        // readdir_plus resolves file size via HEAD without fetching body.
        let entries = fs.readdir_plus(ROOT_INO).await.unwrap().unwrap();
        let seed = entries.iter().find(|e| e.name == "seed.txt").unwrap();
        let probe = entries.iter().find(|e| e.name == "probe").unwrap();
        assert_eq!(seed.stats.size, 14);
        assert_eq!(seed.stats.mtime, 1_445_412_480);
        assert_eq!(probe.stats.mode & S_IFDIR, S_IFDIR);
        assert_eq!(pod.body_gets.load(Ordering::SeqCst), 0);

        // getattr on subdirectory sends HEAD /pod/probe/ (not /pod/probe -> 404).
        let probe_attr = fs.getattr(probe.stats.ino).await.unwrap().expect("container getattr must succeed");
        assert_eq!(probe_attr.mode & S_IFDIR, S_IFDIR);

        // lookup on seed.txt also resolves real size via HEAD without body GET.
        let seed_lookup = fs.lookup(ROOT_INO, "seed.txt").await.unwrap().unwrap();
        assert_eq!(seed_lookup.size, 14);
        assert_eq!(pod.body_gets.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn stats_mtime_is_stable_when_unchanged_and_advances_on_remote_mutation() {
        let pod = FixturePod::start(vec![("alpha.txt".into(), "v1\n".into())]).unwrap();
        let fs = PodHttpFileSystem::new(&pod.pod_root, Some("selftest-token".into()), 501, 20, None).unwrap();

        let first = fs.lookup(ROOT_INO, "alpha.txt").await.unwrap().unwrap();
        let ino = first.ino;
        let attr1 = fs.getattr(ino).await.unwrap().unwrap();
        let attr2 = fs.getattr(ino).await.unwrap().unwrap();
        assert_eq!((attr1.mtime, attr1.mtime_nsec), (attr2.mtime, attr2.mtime_nsec));

        // Remote mutation changes ETag/size -> mtime/mtime_nsec must advance.
        pod.mutate("alpha.txt", "v2-updated\n");
        let attr3 = fs.getattr(ino).await.unwrap().unwrap();
        assert!(
            (attr3.mtime, attr3.mtime_nsec) > (attr2.mtime, attr2.mtime_nsec),
            "expected mtime to advance after remote mutation: before=({}, {}), after=({}, {})",
            attr2.mtime, attr2.mtime_nsec, attr3.mtime, attr3.mtime_nsec
        );
        assert_eq!(attr3.size, 11);
    }

    fn push_u32(buf: &mut Vec<u8>, v: u32) {
        buf.extend_from_slice(&v.to_be_bytes());
    }
    fn push_u64(buf: &mut Vec<u8>, v: u64) {
        buf.extend_from_slice(&v.to_be_bytes());
    }
    fn push_opaque(buf: &mut Vec<u8>, data: &[u8]) {
        push_u32(buf, data.len() as u32);
        buf.extend_from_slice(data);
        let pad = (4 - (data.len() % 4)) % 4;
        buf.resize(buf.len() + pad, 0);
    }
    fn read_u32(cursor: &mut std::io::Cursor<&[u8]>) -> u32 {
        let mut b = [0u8; 4];
        Read::read_exact(cursor, &mut b).unwrap();
        u32::from_be_bytes(b)
    }
    fn read_u64(cursor: &mut std::io::Cursor<&[u8]>) -> u64 {
        let mut b = [0u8; 8];
        Read::read_exact(cursor, &mut b).unwrap();
        u64::from_be_bytes(b)
    }
    fn read_opaque(cursor: &mut std::io::Cursor<&[u8]>) -> Vec<u8> {
        let len = read_u32(cursor) as usize;
        let mut data = vec![0u8; len];
        Read::read_exact(cursor, &mut data).unwrap();
        let pad = (4 - (len % 4)) % 4;
        let mut skip = [0u8; 4];
        Read::read_exact(cursor, &mut skip[..pad]).unwrap();
        data
    }

    async fn rpc_call(
        stream: &mut TcpStream,
        xid: u32,
        prog: u32,
        vers: u32,
        proc_num: u32,
        uid: u32,
        gid: u32,
        args: &[u8],
    ) -> Vec<u8> {
        let mut msg = Vec::new();
        push_u32(&mut msg, xid);
        push_u32(&mut msg, 0); // CALL
        push_u32(&mut msg, 2); // RPC version 2
        push_u32(&mut msg, prog);
        push_u32(&mut msg, vers);
        push_u32(&mut msg, proc_num);
        // AUTH_UNIX credential
        let mut cred = Vec::new();
        push_u32(&mut cred, 0); // stamp
        push_opaque(&mut cred, b"localhost");
        push_u32(&mut cred, uid);
        push_u32(&mut cred, gid);
        push_u32(&mut cred, 0); // aux gids
        push_u32(&mut msg, 1); // AUTH_UNIX
        push_opaque(&mut msg, &cred);
        // AUTH_NONE verifier
        push_u32(&mut msg, 0);
        push_u32(&mut msg, 0);
        msg.extend_from_slice(args);

        let header = (0x8000_0000u32 | (msg.len() as u32)).to_be_bytes();
        stream.write_all(&header).await.unwrap();
        stream.write_all(&msg).await.unwrap();

        let mut reply = Vec::new();
        loop {
            let mut frag_hdr = [0u8; 4];
            stream.read_exact(&mut frag_hdr).await.unwrap();
            let raw = u32::from_be_bytes(frag_hdr);
            let last = (raw & 0x8000_0000) != 0;
            let len = (raw & 0x7FFF_FFFF) as usize;
            let mut frag = vec![0u8; len];
            stream.read_exact(&mut frag).await.unwrap();
            reply.extend_from_slice(&frag);
            if last {
                break;
            }
        }
        // Strip RPC reply header (xid, mtype=1, rstat=0, verf flavor+len, accept_stat=0)
        let mut cur = std::io::Cursor::new(reply.as_slice());
        assert_eq!(read_u32(&mut cur), xid);
        assert_eq!(read_u32(&mut cur), 1); // REPLY
        assert_eq!(read_u32(&mut cur), 0); // MSG_ACCEPTED
        let _verf_flavor = read_u32(&mut cur);
        let _verf_body = read_opaque(&mut cur);
        assert_eq!(read_u32(&mut cur), 0); // SUCCESS
        let pos = cur.position() as usize;
        reply[pos..].to_vec()
    }

    #[tokio::test]
    async fn nfsv3_tcp_loopback_roundtrip_and_readdir_pagination() {
        let pod = FixturePod::start(vec![
            ("alpha.txt".into(), "ALPHA_CONTENT\n".into()),
            ("beta.txt".into(), "BETA_CONTENT\n".into()),
            ("gamma.txt".into(), "GAMMA_CONTENT\n".into()),
            ("seed.txt".into(), "hello from pod\n".into()),
        ])
        .unwrap();
        let uid = 501;
        let gid = 20;
        let fs: Arc<Mutex<dyn FileSystem + Send>> = Arc::new(Mutex::new(
            PodHttpFileSystem::new(&pod.pod_root, Some("selftest-token".into()), uid, gid, None).unwrap(),
        ));

        // Verify IPv6 loopback bind syntax `[::1]:0` works (tcp.rs rsplit_once patch).
        let ipv6_probe = NFSTcpListener::bind("[::1]:0", AgentNFS::new(fs.clone())).await;
        assert!(ipv6_probe.is_ok(), "IPv6 bind should parse [::1]:port: {:?}", ipv6_probe.err());
        drop(ipv6_probe);

        let mut listener = NFSTcpListener::bind("127.0.0.1:0", AgentNFS::new(fs)).await.unwrap();
        let port = listener.get_listen_port();
        let (mount_tx, mut mount_rx) = tokio::sync::mpsc::channel::<bool>(8);
        listener.set_mount_listener(mount_tx);
        let server = tokio::spawn(async move {
            let _ = listener.handle_forever().await;
        });

        let mut stream = TcpStream::connect(format!("127.0.0.1:{port}")).await.unwrap();

        // 1. MOUNTPROC3_MNT (prog 100005, vers 3, proc 1)
        let mut mnt_args = Vec::new();
        push_opaque(&mut mnt_args, b"/");
        let mnt_res = rpc_call(&mut stream, 1, 100005, 3, 1, uid, gid, &mnt_args).await;
        let mut cur = std::io::Cursor::new(mnt_res.as_slice());
        assert_eq!(read_u32(&mut cur), 0); // MNT3_OK
        let root_fh = read_opaque(&mut cur);
        assert_eq!(root_fh.len(), 16);
        assert_eq!(mount_rx.recv().await, Some(true));

        // 2. NFSPROC3_FSINFO (prog 100003, vers 3, proc 19) -> verify macOS-safe rtpref/rtmult/wtmult
        let mut fsinfo_args = Vec::new();
        push_opaque(&mut fsinfo_args, &root_fh);
        let fsinfo_res = rpc_call(&mut stream, 2, 100003, 3, 19, uid, gid, &fsinfo_args).await;
        let mut cur = std::io::Cursor::new(fsinfo_res.as_slice());
        assert_eq!(read_u32(&mut cur), 0); // NFS3_OK
        let has_attr = read_u32(&mut cur);
        assert_eq!(has_attr, 1);
        // fattr3 is 84 bytes (21 u32/u64 words): check ftype (NF3DIR=2) and fsid (1)
        let ftype = read_u32(&mut cur);
        assert_eq!(ftype, 2); // NF3DIR
        let _mode = read_u32(&mut cur);
        let _nlink = read_u32(&mut cur);
        let _uid = read_u32(&mut cur);
        let _gid = read_u32(&mut cur);
        let _size = read_u64(&mut cur);
        let _used = read_u64(&mut cur);
        let _rdev1 = read_u32(&mut cur);
        let _rdev2 = read_u32(&mut cur);
        let fsid = read_u64(&mut cur);
        assert_eq!(fsid, 1, "fsid must be non-zero for macOS NFS");
        let _fileid = read_u64(&mut cur);
        for _ in 0..6 { let _ = read_u32(&mut cur); } // atime, mtime, ctime
        let _rtmax = read_u32(&mut cur);
        let rtpref = read_u32(&mut cur);
        let rtmult = read_u32(&mut cur);
        let _wtmax = read_u32(&mut cur);
        let _wtpref = read_u32(&mut cur);
        let wtmult = read_u32(&mut cur);
        assert_eq!(rtpref, 128 * 1024);
        assert_eq!(rtmult, 4096);
        assert_eq!(wtmult, 4096);

        // 3. NFSPROC3_LOOKUP (proc 3) for "seed.txt"
        let mut lookup_args = Vec::new();
        push_opaque(&mut lookup_args, &root_fh);
        push_opaque(&mut lookup_args, b"seed.txt");
        let lookup_res = rpc_call(&mut stream, 3, 100003, 3, 3, uid, gid, &lookup_args).await;
        let mut cur = std::io::Cursor::new(lookup_res.as_slice());
        assert_eq!(read_u32(&mut cur), 0); // NFS3_OK
        let seed_fh = read_opaque(&mut cur);
        assert_eq!(seed_fh.len(), 16);

        // 4. NFSPROC3_ACCESS (proc 4)
        let mut access_args = Vec::new();
        push_opaque(&mut access_args, &seed_fh);
        push_u32(&mut access_args, 0x01); // ACCESS3_READ
        let access_res = rpc_call(&mut stream, 4, 100003, 3, 4, uid, gid, &access_args).await;
        let mut cur = std::io::Cursor::new(access_res.as_slice());
        assert_eq!(read_u32(&mut cur), 0);
        if read_u32(&mut cur) == 1 {
            cur.set_position(cur.position() + 84);
        }
        assert_eq!(read_u32(&mut cur) & 0x01, 0x01);

        // 5. NFSPROC3_READ (proc 6)
        let mut read_args = Vec::new();
        push_opaque(&mut read_args, &seed_fh);
        push_u64(&mut read_args, 0);
        push_u32(&mut read_args, 4096);
        let read_res = rpc_call(&mut stream, 5, 100003, 3, 6, uid, gid, &read_args).await;
        let mut cur = std::io::Cursor::new(read_res.as_slice());
        assert_eq!(read_u32(&mut cur), 0);
        if read_u32(&mut cur) == 1 {
            cur.set_position(cur.position() + 84);
        }
        let count = read_u32(&mut cur);
        let eof = read_u32(&mut cur);
        let data = read_opaque(&mut cur);
        assert_eq!(count, 15);
        assert_eq!(eof, 1);
        assert_eq!(data, b"hello from pod\n");

        // 6. NFSPROC3_READDIR (proc 16) with non-zero cookie pagination
        // Use small dircount=290 so only 1-2 entries fit per page, forcing multiple pages!
        let mut cookie = 0u64;
        let mut verf = [0u8; 8];
        let mut collected = Vec::new();
        let mut pages = 0;
        loop {
            pages += 1;
            assert!(pages <= 10, "READDIR pagination looped infinitely; collected={collected:?}");
            let mut rdir_args = Vec::new();
            push_opaque(&mut rdir_args, &root_fh);
            push_u64(&mut rdir_args, cookie);
            rdir_args.extend_from_slice(&verf);
            push_u32(&mut rdir_args, 290); // forces multi-page pagination
            let rdir_res = rpc_call(&mut stream, 10 + pages, 100003, 3, 16, uid, gid, &rdir_args).await;
            let mut cur = std::io::Cursor::new(rdir_res.as_slice());
            assert_eq!(read_u32(&mut cur), 0);
            if read_u32(&mut cur) == 1 {
                cur.set_position(cur.position() + 84);
            }
            Read::read_exact(&mut cur, &mut verf).unwrap();
            while read_u32(&mut cur) == 1 {
                let _fileid = read_u64(&mut cur);
                let name = String::from_utf8(read_opaque(&mut cur)).unwrap();
                cookie = read_u64(&mut cur);
                collected.push(name);
            }
            let eof = read_u32(&mut cur);
            if eof == 1 {
                break;
            }
        }
        assert!(pages >= 2, "expected multi-page READDIR, got {pages} page(s)");
        collected.sort();
        assert_eq!(collected, vec!["alpha.txt", "beta.txt", "gamma.txt", "seed.txt"]);

        // 7. Tiny dircount (< 128) must not panic via usize underflow.
        let mut tiny_args = Vec::new();
        push_opaque(&mut tiny_args, &root_fh);
        push_u64(&mut tiny_args, 0);
        tiny_args.extend_from_slice(&[0u8; 8]);
        push_u32(&mut tiny_args, 64);
        let tiny_res = rpc_call(&mut stream, 99, 100003, 3, 16, uid, gid, &tiny_args).await;
        let mut cur = std::io::Cursor::new(tiny_res.as_slice());
        assert_eq!(read_u32(&mut cur), 0);

        // 8. MOUNTPROC3_UMNT (prog 100005, vers 3, proc 3) notifies mount_rx
        let mut umnt_args = Vec::new();
        push_opaque(&mut umnt_args, b"/");
        let _ = rpc_call(&mut stream, 100, 100005, 3, 3, uid, gid, &umnt_args).await;
        assert_eq!(mount_rx.recv().await, Some(false));

        server.abort();
    }
}
