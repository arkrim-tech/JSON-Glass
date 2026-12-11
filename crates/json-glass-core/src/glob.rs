//! Minimal glob matching for schema associations.

/// Upper bound on matcher steps, so a hostile pattern cannot stall validation.
const MAX_STEPS: usize = 100_000;

/// Returns `true` when `path` (vault-relative, `/` separators) matches `pattern`.
///
/// `*` matches within one path segment, `**` matches across segments, and `?` matches one
/// character other than `/`. A pattern without `/` is matched against the file name only,
/// so `*.schema.json` applies in every folder.
pub fn matches(pattern: &str, path: &str) -> bool {
    let subject = if pattern.contains('/') { path } else { path.rsplit('/').next().unwrap_or(path) };
    let pattern: Vec<char> = pattern.trim_start_matches("./").chars().collect();
    let subject: Vec<char> = subject.chars().collect();
    let mut steps = 0;
    match_from(&pattern, &subject, &mut steps)
}

/// Backtracking matcher; `steps` bounds the total work.
fn match_from(pattern: &[char], subject: &[char], steps: &mut usize) -> bool {
    *steps += 1;
    if *steps > MAX_STEPS {
        return false;
    }
    let Some((&head, rest)) = pattern.split_first() else { return subject.is_empty() };
    if head == '*' && rest.first() == Some(&'*') {
        let rest = rest[1..].strip_prefix(&['/']).unwrap_or(&rest[1..]);
        return (0..=subject.len()).any(|skip| match_from(rest, &subject[skip..], steps));
    }
    if head == '*' {
        let segment_end = subject.iter().position(|&c| c == '/').unwrap_or(subject.len());
        return (0..=segment_end).any(|skip| match_from(rest, &subject[skip..], steps));
    }
    match subject.split_first() {
        Some((&c, subject_rest)) if (head == '?' && c != '/') || head == c => {
            match_from(rest, subject_rest, steps)
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::matches;

    #[test]
    fn star_stays_inside_a_segment() {
        assert!(matches("data/*.json", "data/a.json"));
        assert!(!matches("data/*.json", "data/deep/a.json"));
        assert!(!matches("data/*.json", "other/a.json"));
    }

    #[test]
    fn double_star_crosses_segments() {
        assert!(matches("data/**/*.json", "data/deep/er/a.json"));
        assert!(matches("data/**/*.json", "data/a.json"));
        assert!(matches("**/a.json", "a.json"));
        assert!(matches("data/**", "data/x/y.json"));
    }

    #[test]
    fn bare_patterns_match_file_names_anywhere() {
        assert!(matches("*.schema.json", "deep/down/x.schema.json"));
        assert!(matches("package.json", "web/package.json"));
        assert!(!matches("package.json", "web/package.json5"));
    }

    #[test]
    fn question_mark_matches_one_character() {
        assert!(matches("data/?.json", "data/a.json"));
        assert!(!matches("data/?.json", "data/ab.json"));
        assert!(matches("exact/path.json", "exact/path.json"));
    }

    #[test]
    fn pathological_patterns_terminate() {
        let pattern = "*a".repeat(40);
        assert!(!matches(&pattern, &"a".repeat(39)));
    }
}
