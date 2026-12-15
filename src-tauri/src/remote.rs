//! The application's only network access: checking and downloading the linked vocabularies
//! (remote JSON-LD contexts and JSON Schemas) that open documents name.
//!
//! Requests go only to URLs a document's analysis reported, only from the host, with a time
//! limit, a size limit and the operating system's trust store. Nothing is written until the
//! owner asks for a download; [`json_glass_core::cache`] then stores it in the vault.

use std::sync::OnceLock;
use std::time::Duration;

use json_glass_core::cache::{self, CacheEntry, Download, MAX_DOCUMENT_BYTES};
use serde::Serialize;
use ureq::tls::{RootCerts, TlsConfig};
use ureq::{Agent, ResponseExt};

/// Longest a check or download may take, connection included.
const TIMEOUT: Duration = Duration::from_secs(15);

/// Most redirects followed for one request.
const MAX_REDIRECTS: u32 = 5;

/// What JSON-LD processors and schema validators ask for.
const ACCEPT: &str = "application/ld+json, application/schema+json, application/json;q=0.9, */*;q=0.1";

/// The outcome of checking one linked vocabulary against its server.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum RemoteCheck {
    /// The local copy (cached or bundled) is the one the server has.
    Current,
    /// The server has a different version than the local copy.
    Outdated {
        /// Size of the online version, in bytes.
        size: usize,
    },
    /// There is no local copy; the server has one.
    Absent {
        /// Size of the online version, in bytes.
        size: usize,
    },
    /// The check failed. Validation goes on with the local copy, if there is one.
    Failed {
        /// What went wrong, as a sentence for the owner.
        message: String,
        /// `true` when no answer came from the server (DNS, refused connection, timeout, TLS).
        connection: bool,
    },
}

/// What a successful request produced.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Fetched {
    /// The server confirmed that the cached copy is current (HTTP 304).
    NotModified,
    /// The server sent the document.
    Body(Download),
}

/// Why a request produced no document.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FetchError {
    /// What went wrong, as a sentence for the owner.
    pub message: String,
    /// `true` when no answer came from the server.
    pub connection: bool,
}

/// One HTTP answer, before the JSON-LD alternate is followed.
enum Reply {
    NotModified,
    Body { download: Download, alternate: Option<String> },
}

/// Returns the shared HTTP client.
fn agent() -> &'static Agent {
    static AGENT: OnceLock<Agent> = OnceLock::new();
    AGENT.get_or_init(|| {
        let tls = TlsConfig::builder().root_certs(RootCerts::PlatformVerifier).build();
        Agent::config_builder()
            .timeout_global(Some(TIMEOUT))
            .max_redirects(MAX_REDIRECTS)
            .http_status_as_error(false)
            .user_agent(concat!("JSON-Glass/", env!("CARGO_PKG_VERSION")))
            .tls_config(tls)
            .build()
            .into()
    })
}

/// Requests `url`, sending the cached copy's validators when there is one.
///
/// When the server answers with something that is not JSON but links a JSON-LD alternate
/// (as schema.org does for its home page), the alternate is requested once instead.
///
/// # Errors
///
/// Returns a [`FetchError`] when the server cannot be reached or does not send a document.
pub fn fetch_from_network(url: &str, cached: Option<&CacheEntry>) -> Result<Fetched, FetchError> {
    if !cache::is_remote(url) {
        return Err(FetchError { message: format!("{url} is not an http or https URL"), connection: false });
    }
    match request(url, cached)? {
        Reply::NotModified => Ok(Fetched::NotModified),
        Reply::Body { download, alternate } => {
            let follow =
                alternate.filter(|_| serde_json::from_str::<serde_json::Value>(&download.text).is_err());
            match follow {
                None => Ok(Fetched::Body(download)),
                Some(link) => match request(&link, None)? {
                    Reply::Body { download, .. } => Ok(Fetched::Body(download)),
                    Reply::NotModified => Err(FetchError {
                        message: format!("{link} answered 304 to a plain request"),
                        connection: false,
                    }),
                },
            }
        }
    }
}

/// Performs one GET request and reads at most [`MAX_DOCUMENT_BYTES`] of the answer.
fn request(url: &str, cached: Option<&CacheEntry>) -> Result<Reply, FetchError> {
    let mut builder = agent().get(url).header("Accept", ACCEPT);
    if let Some(entry) = cached {
        if let Some(etag) = &entry.etag {
            builder = builder.header("If-None-Match", etag);
        }
        if let Some(modified) = &entry.last_modified {
            builder = builder.header("If-Modified-Since", modified);
        }
    }
    let mut response = builder.call().map_err(|error| connection_error(url, &error))?;
    let status = response.status();
    if status.as_u16() == 304 && cached.is_some() {
        return Ok(Reply::NotModified);
    }
    if !status.is_success() {
        let reason = status.canonical_reason().unwrap_or("");
        return Err(FetchError {
            message: format!("{} answered HTTP {} {reason}", host_of(url), status.as_u16())
                .trim_end()
                .to_owned(),
            connection: false,
        });
    }
    let header = |name: &str| response.headers().get(name).and_then(|v| v.to_str().ok()).map(str::to_owned);
    let etag = header("etag");
    let last_modified = header("last-modified");
    let final_url = response.get_uri().to_string();
    let alternate = header("link").and_then(|link| json_ld_alternate(&link, &final_url));
    let limit = u64::try_from(MAX_DOCUMENT_BYTES).unwrap_or(u64::MAX) + 1;
    let text =
        response.body_mut().with_config().limit(limit).read_to_string().map_err(|error| FetchError {
            message: format!("reading the answer from {} failed: {error}", host_of(url)),
            connection: false,
        })?;
    Ok(Reply::Body { download: Download { text, etag, last_modified }, alternate })
}

/// Describes a request that got no HTTP answer.
fn connection_error(url: &str, error: &ureq::Error) -> FetchError {
    FetchError { message: format!("could not connect to {}: {error}", host_of(url)), connection: true }
}

/// Returns the host (and port) part of `url`, for messages.
pub fn host_of(url: &str) -> &str {
    let rest = url.split_once("://").map_or(url, |(_, rest)| rest);
    rest.split(['/', '?', '#']).next().unwrap_or(rest)
}

/// Finds the JSON-LD alternate in a `Link` header (JSON-LD 1.1 §9.1) and resolves it
/// against `base`.
pub fn json_ld_alternate(link: &str, base: &str) -> Option<String> {
    link.split(',').find_map(|part| {
        let (target, params) = part.trim().strip_prefix('<')?.split_once('>')?;
        let params = params.to_ascii_lowercase();
        let alternate = params.contains("rel=\"alternate\"") || params.contains("rel=alternate");
        let json_ld =
            params.contains("type=\"application/ld+json\"") || params.contains("type=application/ld+json");
        (alternate && json_ld).then(|| resolve(base, target.trim()))
    })
}

/// Resolves a reference from a `Link` header against the URL it came from.
fn resolve(base: &str, target: &str) -> String {
    if cache::is_remote(target) {
        return target.to_owned();
    }
    let (scheme, rest) = base.split_once("://").unwrap_or(("https", base));
    let authority = rest.split(['/', '?', '#']).next().unwrap_or(rest);
    if target.starts_with('/') {
        return format!("{scheme}://{authority}{target}");
    }
    let path = rest.split(['?', '#']).next().unwrap_or(rest);
    let folder = path.rsplit_once('/').map_or(authority, |(folder, _)| folder);
    format!("{scheme}://{folder}/{target}")
}

/// Compares what the server sent with the local copy and decides what to tell the owner.
///
/// `cached` is the verified cached copy, `bundled_sha` the hash of the bundled copy. Returns
/// the download to keep for a later save when the online version differs from the local one.
pub fn judge(
    result: Result<Fetched, FetchError>,
    cached: Option<&CacheEntry>,
    bundled_sha: Option<&str>,
) -> (RemoteCheck, Option<Download>) {
    let download = match result {
        Ok(Fetched::NotModified) => return (RemoteCheck::Current, None),
        Ok(Fetched::Body(download)) => download,
        Err(error) => {
            return (RemoteCheck::Failed { message: error.message, connection: error.connection }, None);
        }
    };
    if let Err(reason) = cache::check_document(&download.text) {
        return (
            RemoteCheck::Failed {
                message: format!("the server sent something that is not a vocabulary: {reason}"),
                connection: false,
            },
            None,
        );
    }
    let online = cache::sha256_hex(&download.text);
    let local = cached.map(|entry| entry.sha256.as_str()).or(bundled_sha);
    let size = download.text.len();
    match local {
        Some(sha) if sha == online => (RemoteCheck::Current, None),
        Some(_) => (RemoteCheck::Outdated { size }, Some(download)),
        None => (RemoteCheck::Absent { size }, Some(download)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpListener;
    use std::sync::mpsc;

    /// Serves one scripted answer per connection on 127.0.0.1 and reports each request's
    /// headers. Returns the base URL and the channel of requests.
    fn serve(answers: Vec<String>) -> (String, mpsc::Receiver<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let (sender, requests) = mpsc::channel();
        std::thread::spawn(move || {
            for answer in answers {
                let (mut stream, _) = listener.accept().unwrap();
                let mut head = String::new();
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).unwrap() == 0 || line == "\r\n" {
                        break;
                    }
                    head.push_str(&line);
                }
                sender.send(head).unwrap();
                stream.write_all(answer.as_bytes()).unwrap();
            }
        });
        (base, requests)
    }

    fn ok(body: &str, extra: &str) -> String {
        format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/ld+json\r\nContent-Length: {}\r\nConnection: close\r\n{extra}\r\n{body}",
            body.len()
        )
    }

    fn entry(text: &str, etag: &str) -> CacheEntry {
        CacheEntry {
            path: "p".into(),
            sha256: cache::sha256_hex(text),
            etag: Some(etag.into()),
            last_modified: None,
            downloaded_at: "t".into(),
        }
    }

    #[test]
    fn downloads_a_document_with_its_validators() {
        let body = r#"{"@context":{"name":"http://xmlns.com/foaf/0.1/name"}}"#;
        let (base, requests) =
            serve(vec![ok(body, "ETag: \"v1\"\r\nLast-Modified: Mon, 14 Dec 2026 09:00:00 GMT\r\n")]);
        let fetched = fetch_from_network(&format!("{base}/ctx"), None).unwrap();
        let Fetched::Body(download) = fetched else { panic!("expected a body") };
        assert_eq!(download.text, body);
        assert_eq!(download.etag.as_deref(), Some("\"v1\""));
        assert_eq!(download.last_modified.as_deref(), Some("Mon, 14 Dec 2026 09:00:00 GMT"));
        let head = requests.recv().unwrap().to_ascii_lowercase();
        assert!(head.contains("accept: application/ld+json"), "{head}");
        assert!(head.contains("user-agent: json-glass/"), "{head}");
    }

    #[test]
    fn a_current_copy_is_confirmed_with_a_conditional_request() {
        let (base, requests) = serve(vec!["HTTP/1.1 304 Not Modified\r\nConnection: close\r\n\r\n".into()]);
        let cached = entry("{}", "\"v1\"");
        assert_eq!(fetch_from_network(&format!("{base}/ctx"), Some(&cached)), Ok(Fetched::NotModified));
        assert!(requests.recv().unwrap().to_ascii_lowercase().contains("if-none-match: \"v1\""));
    }

    #[test]
    fn follows_the_json_ld_alternate_of_a_web_page() {
        let page = "<html>schema</html>";
        let context = r#"{"@context":{}}"#;
        let (base, requests) = serve(vec![
            format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nLink: </docs/ctx.jsonld>; rel=\"alternate\"; type=\"application/ld+json\"\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{page}",
                page.len()
            ),
            ok(context, ""),
        ]);
        let fetched = fetch_from_network(&format!("{base}/"), None).unwrap();
        assert_eq!(
            fetched,
            Fetched::Body(Download { text: context.into(), etag: None, last_modified: None })
        );
        requests.recv().unwrap();
        assert!(requests.recv().unwrap().starts_with("GET /docs/ctx.jsonld "));
    }

    #[test]
    fn http_errors_and_unreachable_servers_are_told_apart() {
        let (base, _requests) =
            serve(vec!["HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".into()]);
        let error = fetch_from_network(&format!("{base}/gone"), None).unwrap_err();
        assert!(!error.connection);
        assert!(error.message.ends_with("answered HTTP 404 Not Found"), "{}", error.message);

        let closed = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap();
        let error = fetch_from_network(&format!("http://{closed}/ctx"), None).unwrap_err();
        assert!(error.connection);
        assert!(error.message.starts_with(&format!("could not connect to {closed}")), "{}", error.message);

        let error = fetch_from_network("file:///etc/passwd", None).unwrap_err();
        assert!(error.message.contains("not an http or https URL"));
    }

    #[test]
    fn oversized_answers_are_refused() {
        let body = format!("{{\"x\":\"{}\"}}", "a".repeat(MAX_DOCUMENT_BYTES));
        let (base, _requests) = serve(vec![ok(&body, "")]);
        let error = fetch_from_network(&format!("{base}/big"), None).unwrap_err();
        assert!(error.message.contains("reading the answer"), "{}", error.message);
    }

    #[test]
    fn judging_compares_the_online_version_with_the_local_copy() {
        let body =
            |text: &str| Ok(Fetched::Body(Download { text: text.into(), etag: None, last_modified: None }));
        let cached = entry("{\"v\":1}", "\"v1\"");
        assert_eq!(judge(Ok(Fetched::NotModified), Some(&cached), None).0, RemoteCheck::Current);
        assert_eq!(judge(body("{\"v\":1}"), Some(&cached), None), (RemoteCheck::Current, None));
        let (check, keep) = judge(body("{\"v\":2}"), Some(&cached), None);
        assert_eq!(check, RemoteCheck::Outdated { size: 7 });
        assert!(keep.is_some());
        assert_eq!(judge(body("{}"), None, None).0, RemoteCheck::Absent { size: 2 });
        let bundled = cache::sha256_hex("{}");
        assert_eq!(judge(body("{}"), None, Some(&bundled)).0, RemoteCheck::Current);
        assert_eq!(judge(body("{\"new\":1}"), None, Some(&bundled)).0, RemoteCheck::Outdated { size: 9 });
        let (check, keep) = judge(body("<html>"), Some(&cached), None);
        assert!(matches!(check, RemoteCheck::Failed { connection: false, .. }));
        assert!(keep.is_none());
        let failed = judge(
            Err(FetchError { message: "could not connect".into(), connection: true }),
            Some(&cached),
            None,
        )
        .0;
        assert_eq!(failed, RemoteCheck::Failed { message: "could not connect".into(), connection: true });
    }

    #[test]
    fn link_headers_and_hosts_are_parsed() {
        let link =
            r#"<https://schema.org/docs/jsonldcontext.jsonld>; rel="alternate"; type="application/ld+json""#;
        assert_eq!(
            json_ld_alternate(link, "https://schema.org/").as_deref(),
            Some("https://schema.org/docs/jsonldcontext.jsonld")
        );
        assert_eq!(
            json_ld_alternate(
                r#"<ctx.jsonld>; rel="alternate"; type="application/ld+json""#,
                "https://a.example/ns/v1"
            )
            .as_deref(),
            Some("https://a.example/ns/ctx.jsonld")
        );
        assert_eq!(json_ld_alternate(r#"<x>; rel="next""#, "https://a.example/"), None);
        assert_eq!(host_of("https://a.example:8443/x?y"), "a.example:8443");
    }
}
