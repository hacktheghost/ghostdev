//! `ghostdev://open?workspace=<id>&session=<name>`: the only deep link there is.
//! Anything that is not exactly that shape is ignored, never repaired.

/// Where a deep link points. Both empty means "just bring the window forward".
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct OpenTarget {
    pub workspace: Option<String>,
    pub session: Option<String>,
}

const MAX_LEN: usize = 512;

/// Workspace ids are 8 of `[a-z0-9]` (`newId` in server/lib/util.js).
fn is_workspace(value: &str) -> bool {
    value.len() == 8 && value.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
}

/// `SESS_RE` of server/lib/terminal.js: `^[A-Za-z0-9][A-Za-z0-9_.-]{0,40}$`.
fn is_session(value: &str) -> bool {
    let bytes = value.as_bytes();
    (1..=41).contains(&bytes.len())
        && bytes[0].is_ascii_alphanumeric()
        && bytes.iter().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
}

/// `None` for anything but a well-formed `ghostdev://open` link. Unknown parameters are
/// skipped; a known parameter that is repeated, empty or malformed rejects the link.
/// Values are never percent-decoded: nothing valid needs it.
pub fn parse(link: &str) -> Option<OpenTarget> {
    if link.len() > MAX_LEN || !link.is_ascii() {
        return None;
    }
    let (scheme, rest) = link.split_once("://")?;
    if !scheme.eq_ignore_ascii_case("ghostdev") {
        return None;
    }
    let rest = rest.split_once('#').map_or(rest, |(before, _)| before);
    let (action, query) = rest.split_once('?').unwrap_or((rest, ""));
    if action.strip_suffix('/').unwrap_or(action) != "open" {
        return None;
    }
    let mut target = OpenTarget::default();
    for pair in query.split('&').filter(|pair| !pair.is_empty()) {
        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
        let (slot, valid): (&mut Option<String>, fn(&str) -> bool) = match key {
            "workspace" => (&mut target.workspace, is_workspace),
            "session" => (&mut target.session, is_session),
            _ => continue,
        };
        if slot.is_some() || !valid(value) {
            return None;
        }
        *slot = Some(value.to_string());
    }
    Some(target)
}

/// The first deep link among command-line arguments, as the single-instance callback
/// and a cold start on Windows receive it.
pub fn from_args<S: AsRef<str>>(args: &[S]) -> Option<OpenTarget> {
    args.iter().find_map(|arg| parse(arg.as_ref()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn target(workspace: Option<&str>, session: Option<&str>) -> Option<OpenTarget> {
        Some(OpenTarget { workspace: workspace.map(String::from), session: session.map(String::from) })
    }

    #[test]
    fn accepts_the_documented_shapes() {
        assert_eq!(parse("ghostdev://open"), target(None, None));
        assert_eq!(parse("ghostdev://open/"), target(None, None));
        assert_eq!(parse("GhostDev://open?workspace=ab12cd34"), target(Some("ab12cd34"), None));
        assert_eq!(parse("ghostdev://open?session=gw-a.1_x"), target(None, Some("gw-a.1_x")));
        assert_eq!(parse("ghostdev://open/?workspace=ab12cd34&session=s1&utm=x#frag"), target(Some("ab12cd34"), Some("s1")));
    }

    #[test]
    fn rejects_everything_else() {
        for link in [
            "",
            "ghostdev:open",
            "https://open?workspace=ab12cd34",
            "ghostdev://close",
            "ghostdev://open/extra",
            "ghostdev://open?workspace=AB12CD34",
            "ghostdev://open?workspace=ab12cd3",
            "ghostdev://open?workspace=ab12cd345",
            "ghostdev://open?workspace=",
            "ghostdev://open?workspace=ab12cd34&workspace=ab12cd34",
            "ghostdev://open?session=-leading",
            "ghostdev://open?session=a%20b",
            "ghostdev://open?session=a/../b",
            "ghostdev://open?session=a b",
            "ghostdev://open?session=é",
            "ghostdev://open?session",
        ] {
            assert_eq!(parse(link), None, "{link}");
        }
        assert_eq!(parse(&format!("ghostdev://open?session={}", "a".repeat(42))), None);
        assert!(parse(&format!("ghostdev://open?session={}", "a".repeat(41))).is_some());
        assert_eq!(parse(&format!("ghostdev://open?x={}", "a".repeat(600))), None);
    }

    #[test]
    fn finds_the_link_among_arguments() {
        let args = ["C:\\Program\\ghostdev.exe", "--flag", "ghostdev://open?session=s1"];
        assert_eq!(from_args(&args), target(None, Some("s1")));
        assert_eq!(from_args(&["ghostdev.exe", "ghostdev://nope"]), None);
    }
}
