//! The application's only network access: checking and downloading the linked vocabularies
//! (remote JSON-LD contexts and JSON Schemas) that open documents name.
//!
//! Requests start only from URLs a document's analysis reported, only from the host, with a
//! time limit, a size limit and the operating system's trust store. Redirects and a JSON-LD
//! alternate can lead to other public hosts, never from `https` to `http` or into the local
//! network. Nothing is written until the owner asks for a download;
//! [`json_glass_core::cache`] then stores it in the vault.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, ToSocketAddrs};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use json_glass_core::cache::{self, CacheEntry, Download, MAX_DOCUMENT_BYTES};
use serde::Serialize;
use ureq::Agent;
use ureq::tls::{RootCerts, TlsConfig};
use url::{Host, Url};

/// Longest a check may take, connections and redirects included.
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
    Body { download: Download, alternate: Option<Url> },
}

/// What one request of a redirect chain led to.
enum Hop {
    Reply(Reply),
    Redirect(Url),
}

/// Returns the shared HTTP client.
fn agent() -> &'static Agent {
    static AGENT: OnceLock<Agent> = OnceLock::new();
    AGENT.get_or_init(|| {
        let tls = TlsConfig::builder().root_certs(RootCerts::PlatformVerifier).build();
        Agent::config_builder()
            // Redirects are followed in `request`, which checks each address first.
            .max_redirects(0)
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
/// (as schema.org does for its home page), the alternate is requested once instead. Redirects
/// and the alternate are followed only where [`check_hop`] allows, within one time limit.
///
/// # Errors
///
/// Returns a [`FetchError`] when the server cannot be reached or does not send a document.
pub fn fetch_from_network(url: &str, cached: Option<&CacheEntry>) -> Result<Fetched, FetchError> {
    let start = Url::parse(url)
        .ok()
        .filter(is_http)
        .ok_or_else(|| refused(format!("{url} is not an http or https URL")))?;
    let deadline = Instant::now() + TIMEOUT;
    match request(&start, &start, cached, deadline)? {
        Reply::NotModified => Ok(Fetched::NotModified),
        Reply::Body { download, alternate } => {
            let follow =
                alternate.filter(|_| serde_json::from_str::<serde_json::Value>(&download.text).is_err());
            match follow {
                None => Ok(Fetched::Body(download)),
                Some(link) => match request(&start, &link, None, deadline)? {
                    Reply::Body { download, .. } => Ok(Fetched::Body(download)),
                    Reply::NotModified => Err(refused(format!("{link} answered 304 to a plain request"))),
                },
            }
        }
    }
}

/// Requests `target` and follows its redirects, at most [`MAX_REDIRECTS`] of them.
///
/// `start` is the URL the document links, which decides where the chain may lead.
fn request(
    start: &Url,
    target: &Url,
    cached: Option<&CacheEntry>,
    deadline: Instant,
) -> Result<Reply, FetchError> {
    let mut url = target.clone();
    for _ in 0..=MAX_REDIRECTS {
        if url != *start {
            check_hop(start, &url)?;
        }
        match request_once(&url, cached, deadline)? {
            Hop::Reply(reply) => return Ok(reply),
            Hop::Redirect(next) => url = next,
        }
    }
    Err(refused(format!("{} redirected more than {MAX_REDIRECTS} times", host_of(target.as_str()))))
}

/// Performs one GET request and reads at most [`MAX_DOCUMENT_BYTES`] of the answer.
fn request_once(url: &Url, cached: Option<&CacheEntry>, deadline: Instant) -> Result<Hop, FetchError> {
    let host = host_of(url.as_str());
    let left = deadline.saturating_duration_since(Instant::now());
    if left.is_zero() {
        return Err(FetchError {
            message: format!("could not connect to {host}: timed out"),
            connection: true,
        });
    }
    let mut builder = agent().get(url.as_str()).header("Accept", ACCEPT);
    if let Some(entry) = cached {
        if let Some(etag) = &entry.etag {
            builder = builder.header("If-None-Match", etag);
        }
        if let Some(modified) = &entry.last_modified {
            builder = builder.header("If-Modified-Since", modified);
        }
    }
    let mut response = builder
        .config()
        .timeout_global(Some(left))
        .build()
        .call()
        .map_err(|error| connection_error(url.as_str(), &error))?;
    let status = response.status();
    if status.as_u16() == 304 && cached.is_some() {
        return Ok(Hop::Reply(Reply::NotModified));
    }
    let header = |name: &str| response.headers().get(name).and_then(|v| v.to_str().ok()).map(str::to_owned);
    if matches!(status.as_u16(), 301 | 302 | 303 | 307 | 308) {
        let next = header("location").and_then(|location| url.join(&location).ok());
        return next
            .map(Hop::Redirect)
            .ok_or_else(|| refused(format!("{host} redirected without a usable address")));
    }
    if !status.is_success() {
        let reason = status.canonical_reason().unwrap_or("");
        return Err(refused(
            format!("{host} answered HTTP {} {reason}", status.as_u16()).trim_end().to_owned(),
        ));
    }
    let etag = header("etag");
    let last_modified = header("last-modified");
    let links = response.headers().get_all("link").iter().filter_map(|v| v.to_str().ok());
    let alternate = json_ld_alternate(&links.collect::<Vec<_>>().join(", "), url);
    let limit = u64::try_from(MAX_DOCUMENT_BYTES).unwrap_or(u64::MAX) + 1;
    let text = response
        .body_mut()
        .with_config()
        .limit(limit)
        .read_to_string()
        .map_err(|error| refused(format!("reading the answer from {host} failed: {error}")))?;
    Ok(Hop::Reply(Reply::Body { download: Download { text, etag, last_modified }, alternate }))
}

/// Describes a request that got no HTTP answer.
fn connection_error(url: &str, error: &ureq::Error) -> FetchError {
    FetchError { message: format!("could not connect to {}: {error}", host_of(url)), connection: true }
}

/// Describes a check that failed for another reason than the connection.
fn refused(message: String) -> FetchError {
    FetchError { message, connection: false }
}

/// Returns the host (and port) part of `url`, for messages.
pub fn host_of(url: &str) -> &str {
    let rest = url.split_once("://").map_or(url, |(_, rest)| rest);
    rest.split(['/', '?', '#']).next().unwrap_or(rest)
}

/// Returns `true` for `http` and `https` URLs.
fn is_http(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https")
}

/// Decides whether a check of `start` may go on to `next`, a server-chosen address.
///
/// Other public hosts are allowed, because permanent identifiers such as `w3id.org` and
/// `purl.org` work by redirecting to them. Leaving `https` is refused, and so is reaching this
/// computer or the local network from a vocabulary that is not itself served there.
///
/// # Errors
///
/// Returns the reason as a [`FetchError`].
fn check_hop(start: &Url, next: &Url) -> Result<(), FetchError> {
    let from = host_of(start.as_str());
    if !is_http(next) {
        return Err(refused(format!("{from} led to {next}, which is not an http or https URL")));
    }
    if start.scheme() == "https" && next.scheme() != "https" {
        return Err(refused(format!("{from} led to {next}, which is not encrypted")));
    }
    if next.host() != start.host() && is_local(next) && !is_local(start) {
        return Err(refused(format!("{from} led to {next}, which is on this computer or the local network")));
    }
    Ok(())
}

/// Returns `true` when the host of `url` is, or resolves to, an address that is not public.
///
/// A name that does not resolve counts as public; the request then fails on its own.
fn is_local(url: &Url) -> bool {
    match url.host() {
        Some(Host::Ipv4(ip)) => is_local_v4(ip),
        Some(Host::Ipv6(ip)) => is_local_v6(ip),
        Some(Host::Domain(name)) => {
            let port = url.port_or_known_default().unwrap_or(443);
            (name, port).to_socket_addrs().is_ok_and(|mut found| {
                found.any(|address| match address.ip() {
                    IpAddr::V4(ip) => is_local_v4(ip),
                    IpAddr::V6(ip) => is_local_v6(ip),
                })
            })
        }
        None => true,
    }
}

/// Returns `true` for IPv4 addresses of this computer or a private network.
fn is_local_v4(ip: Ipv4Addr) -> bool {
    let [a, b, ..] = ip.octets();
    let shared = a == 100 && (64..128).contains(&b);
    a == 0 || shared || ip.is_loopback() || ip.is_private() || ip.is_link_local() || ip.is_broadcast()
}

/// Returns `true` for IPv6 addresses of this computer or a private network.
fn is_local_v6(ip: Ipv6Addr) -> bool {
    if let Some(mapped) = ip.to_ipv4_mapped() {
        return is_local_v4(mapped);
    }
    ip.is_loopback() || ip.is_unspecified() || ip.is_unique_local() || ip.is_unicast_link_local()
}

/// Finds the JSON-LD alternate in a `Link` header (JSON-LD 1.1 §9.1) and resolves it
/// against `base`.
pub fn json_ld_alternate(header: &str, base: &Url) -> Option<Url> {
    let (target, _) = parse_links(header).into_iter().find(|(_, params)| {
        // RFC 8288 §3.3: only the first `rel` counts; it holds space-separated relation types.
        let param = |name: &str| params.iter().find(|(key, _)| key == name).map(|(_, value)| value.as_str());
        let relations = param("rel").unwrap_or_default();
        relations.split_ascii_whitespace().any(|r| r.eq_ignore_ascii_case("alternate"))
            && param("type").is_some_and(|media| media.trim().eq_ignore_ascii_case("application/ld+json"))
    })?;
    base.join(&target).ok()
}

/// One link of a `Link` header: its target and its parameters, with lower-case names.
type Link = (String, Vec<(String, String)>);

/// Parses a `Link` header (RFC 8288 §3). Commas and semicolons separate only outside `<…>`
/// and quoted strings. Parsing stops at the first malformed link.
fn parse_links(header: &str) -> Vec<Link> {
    let mut links = Vec::new();
    let mut rest = header;
    // Each pass consumes at least the `<` it found.
    while let Some((target, after)) =
        rest.trim_start_matches([' ', '\t', ',']).strip_prefix('<').and_then(|r| r.split_once('>'))
    {
        let mut params = Vec::new();
        rest = after.trim_start();
        while let Some(after) = rest.strip_prefix(';') {
            let end = after.find(['=', ';', ',']).unwrap_or(after.len());
            let name = after[..end].trim().to_ascii_lowercase();
            rest = &after[end..];
            let mut value = String::new();
            if let Some(after) = rest.strip_prefix('=') {
                (value, rest) = parse_value(after.trim_start());
            }
            params.push((name, value));
            rest = rest.trim_start();
        }
        links.push((target.trim().to_owned(), params));
    }
    links
}

/// Reads a parameter value, a token or a quoted string, and returns it with what follows.
fn parse_value(text: &str) -> (String, &str) {
    let Some(quoted) = text.strip_prefix('"') else {
        let end = text.find([';', ',']).unwrap_or(text.len());
        return (text[..end].trim().to_owned(), &text[end..]);
    };
    let mut value = String::new();
    let mut chars = quoted.char_indices();
    while let Some((at, c)) = chars.next() {
        match c {
            '"' => return (value, &quoted[at + 1..]),
            '\\' => value.extend(chars.next().map(|(_, escaped)| escaped)),
            _ => value.push(c),
        }
    }
    (value, "")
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

    fn redirect(to: &str) -> String {
        format!("HTTP/1.1 302 Found\r\nLocation: {to}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
    }

    #[test]
    fn redirects_are_followed_up_to_the_limit() {
        let (base, requests) = serve(vec![redirect("../v2/ctx"), ok("{}", "")]);
        let cached = entry("{\"old\":1}", "\"v1\"");
        let fetched = fetch_from_network(&format!("{base}/ns/v1/ctx"), Some(&cached)).unwrap();
        assert!(matches!(fetched, Fetched::Body(download) if download.text == "{}"));
        requests.recv().unwrap();
        let second = requests.recv().unwrap();
        assert!(second.starts_with("GET /ns/v2/ctx "), "{second}");
        assert!(second.to_ascii_lowercase().contains("if-none-match: \"v1\""), "{second}");

        let (base, _requests) = serve(vec![redirect("/again"); 6]);
        let error = fetch_from_network(&base, None).unwrap_err();
        assert!(error.message.ends_with("redirected more than 5 times"), "{}", error.message);
    }

    #[test]
    fn server_chosen_addresses_cannot_reach_the_local_network_or_drop_encryption() {
        let hop = |start: &str, next: &str| check_hop(&url(start), &url(next)).map_err(|e| e.message);
        assert_eq!(hop("https://192.0.2.1/ctx", "https://198.51.100.7/ctx"), Ok(()));
        assert_eq!(hop("http://192.0.2.1/ctx", "https://192.0.2.1/ctx"), Ok(()));
        for local in [
            "127.0.0.1",
            "2130706433",
            "localhost",
            "10.0.0.1",
            "192.168.1.1",
            "169.254.169.254",
            "100.64.0.1",
            "0.0.0.0",
            "[::1]",
            "[fd00::1]",
            "[fe80::1]",
            "[::ffff:10.0.0.1]",
        ] {
            let error = hop("https://192.0.2.1/ctx", &format!("https://{local}/")).unwrap_err();
            assert!(error.contains("local network"), "{local}: {error}");
        }
        assert_eq!(hop("http://127.0.0.1:1/", "http://127.0.0.1:2/"), Ok(()));
        assert_eq!(hop("http://127.0.0.1/", "http://192.168.1.1/"), Ok(()));
        assert!(hop("https://192.0.2.1/", "http://192.0.2.1/").unwrap_err().contains("not encrypted"));
        assert!(hop("https://192.0.2.1/", "ftp://192.0.2.1/").unwrap_err().contains("not an http"));
    }

    fn url(text: &str) -> Url {
        Url::parse(text).unwrap()
    }

    #[test]
    fn link_headers_and_hosts_are_parsed() {
        let found = |link: &str, base: &str| json_ld_alternate(link, &url(base)).map(String::from);
        let json_ld = r#"rel="alternate"; type="application/ld+json""#;
        let resolved = |target: &str, base: &str| found(&format!("<{target}>; {json_ld}"), base).unwrap();
        assert_eq!(
            resolved("https://schema.org/docs/jsonldcontext.jsonld", "https://schema.org/"),
            "https://schema.org/docs/jsonldcontext.jsonld"
        );
        assert_eq!(resolved("ctx.jsonld", "https://a.example/ns/v1"), "https://a.example/ns/ctx.jsonld");
        assert_eq!(resolved("../c.jsonld", "https://a.example/ns/v1/"), "https://a.example/ns/c.jsonld");
        assert_eq!(resolved("//cdn.example/c", "https://a.example/ns/v1"), "https://cdn.example/c");
        assert_eq!(resolved("?f=ld", "https://a.example/ns/v1"), "https://a.example/ns/v1?f=ld");
        assert_eq!(resolved("/c,v1;x.jsonld", "https://a.example/"), "https://a.example/c,v1;x.jsonld");
        assert_eq!(
            found(
                &format!(r#"<s.css>; rel=preload; title="a, \"<b>; c", <c>; {json_ld}"#),
                "https://a.example/"
            )
            .as_deref(),
            Some("https://a.example/c")
        );
        assert_eq!(
            found("<c>; Type=Application/LD+JSON; REL=\"canonical Alternate\"", "https://a.example/")
                .as_deref(),
            Some("https://a.example/c")
        );
        for other in [
            r#"<x>; rel="next""#,
            r#"<x>; rel=alternate-next; type="application/ld+json""#,
            r#"<x>; rel="alternate"; type="application/ld+json-seq""#,
            r#"<x>; rel="alternate"; title="type=application/ld+json""#,
            r#"<x>; rel="next"; rel="alternate"; type="application/ld+json""#,
            r#"<x>; rel="alternate"; type="application/ld+json"#.trim_end_matches("+json"),
            "<x",
            "",
        ] {
            assert_eq!(found(other, "https://a.example/"), None, "{other}");
        }
        assert_eq!(host_of("https://a.example:8443/x?y"), "a.example:8443");
    }
}
