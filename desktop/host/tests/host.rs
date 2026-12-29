//! The host as its clients see it: the real binary, its control channel and its websocket.
//!
//! Tests without a `cfg` run on Linux and on Windows, with the commands of
//! `common::command`. Those marked `cfg(unix)` drive bash, `stty`, `cat -v` or `head` and
//! assert on what those print; `cfg(windows)` ones do the same ground with `cmd.exe` and
//! PowerShell, and cover what only Windows has (the pipe, the Job Object).

mod common;

use std::time::Duration;

use common::*;
#[cfg(unix)]
use futures_util::SinkExt;
use ghostdev_proto::{ErrorCode, Incoming, PROTOCOL};
use serde_json::{json, Value};
#[cfg(unix)]
use tokio_tungstenite::tungstenite::Message;

#[cfg(unix)]
const BASH: [&str; 4] = ["bash", "--norc", "--noprofile", "-i"];

fn code(result: Result<Value, ghostdev_proto::ErrorBody>) -> ErrorCode {
    result.expect_err("an error").code
}

/// The pids of a session's processes once one of them is `image`.
async fn pids_with(c: &mut Client, name: &str, image: &str) -> Vec<u64> {
    let end = tokio::time::Instant::now() + LIMIT;
    loop {
        let tree = c.call("tree", json!({})).await.unwrap();
        let procs = tree[name].as_array().cloned().unwrap_or_default();
        if procs.iter().any(|p| p["image"].as_str().is_some_and(|i| i.eq_ignore_ascii_case(image))) {
            return procs.iter().map(|p| p["pid"].as_u64().unwrap()).collect();
        }
        assert!(tokio::time::Instant::now() < end, "{image} never showed up in {tree}");
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
}

/// Polls until none of the processes is left.
async fn gone(pids: &[u64]) {
    eventually(|| pids.iter().all(|&pid| !alive(pid)).then_some(())).await;
}

#[cfg(unix)]
#[tokio::test]
async fn bash_session_text_keys_and_captures() {
    let host = HostProcess::start("bash").await;
    let mut c = host.client().await;
    let pane = c.create("work", &BASH).await;
    assert!(pane.starts_with('%'));
    c.screen_with(&pane, |s| s.contains('$')).await;

    // Text and Enter.
    c.call("send", json!({"name": "work", "text": "echo hi-$((40+2))", "enter": true})).await.unwrap();
    c.screen_with(&pane, |s| s.contains("hi-42")).await;

    // Keys: two backspaces eat "XY", C-a goes to the start of the line.
    c.call("send", json!({"name": "work", "text": "ho keysXY", "keys": ["BSpace", "BSpace", "C-a"]})).await.unwrap();
    c.call("send", json!({"name": "work", "text": "ec", "keys": ["Enter"]})).await.unwrap();
    c.screen_with(&pane, |s| s.lines().any(|l| l == "keys")).await;

    // Styles: dim (2) and inverse (7) are what the typing guard looks for.
    let print = r"printf 'A\033[2mdim\033[0m \033[7minv\033[0mZ\n'";
    c.call("send", json!({"name": "work", "text": print, "enter": true})).await.unwrap();
    let plain = c.screen_with(&pane, |s| s.contains("Adim invZ")).await;
    assert!(!plain.contains('\x1b'));
    let styled = c.screen(&pane, true).await;
    assert!(styled.contains("A\x1b[0;2mdim\x1b[0m \x1b[0;7minv\x1b[0mZ"), "{styled:?}");
    assert_eq!(plain.split('\n').count(), 50);

    // `type` goes by pane and presses Enter itself.
    let typed = c.call("type", json!({"pane": pane, "text": "echo typed-$((1+1))"})).await.unwrap();
    assert_eq!(typed, json!({"typed": true}));
    c.screen_with(&pane, |s| s.contains("typed-2")).await;
    assert_eq!(code(c.call("type", json!({"pane": "%999", "text": "x"})).await), ErrorCode::NotFound);

    // The environment: the request's variables are there, the server's secrets are not.
    c.call("send", json!({"name": "work", "text": "echo \"[$GD_FROM_HOST][$GHOSTDEV_BASIC_AUTH][$TERM]\"", "enter": true})).await.unwrap();
    c.screen_with(&pane, |s| s.contains("[inherited][][xterm-256color]")).await;

    let peek = c.call("peek", json!({"name": "work", "lines": 3})).await.unwrap();
    let text = peek["text"].as_str().unwrap();
    assert!(text.lines().count() <= 3 && text.ends_with("$"), "{text:?}");

    let s = c.session("work").await.unwrap();
    assert_eq!((s["windows"].clone(), s["attached"].clone(), s["cmd"].clone()), (json!(1), json!(false), json!("bash")));
    assert_eq!(s["panes"][0]["id"], pane);
    assert_eq!(s["panes"][0]["size"], "200x50");
    assert_eq!(s["cwd"], std::env::temp_dir().canonicalize().unwrap().to_str().unwrap());
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs();
    for stamp in [&s["created"], &s["activity"], &s["panes"][0]["outputAt"]] {
        assert!(stamp.as_u64().unwrap().abs_diff(now) < 60, "{stamp}");
    }
    let pid: u64 = s["panes"][0]["pid"].as_str().unwrap().parse().unwrap();
    let tree = c.call("tree", json!({})).await.unwrap();
    assert!(tree["work"].as_array().unwrap().iter().any(|p| p["pid"] == pid && p["image"] == "bash"), "{tree}");
    assert_eq!(c.call("ports", json!({"name": "work"})).await.unwrap(), json!([]));

    // What the server validates too.
    assert_eq!(code(c.call("send", json!({"name": "work", "keys": ["F1"]})).await), ErrorCode::BadRequest);
    assert_eq!(code(c.call("send", json!({"name": "work", "text": "a\u{0}b"})).await), ErrorCode::BadRequest);
    assert_eq!(code(c.call("send", json!({"name": "work", "text": "x".repeat(4097)})).await), ErrorCode::BadRequest);
    assert_eq!(code(c.call("send", json!({"name": "nobody", "text": "x"})).await), ErrorCode::NotFound);
    assert_eq!(code(c.call("send", json!({"name": "bad name", "text": "x"})).await), ErrorCode::BadName);
    assert_eq!(code(c.call("peek", json!({"name": "nobody"})).await), ErrorCode::NotFound);
    assert_eq!(code(c.call("nonsense", json!({})).await), ErrorCode::BadRequest);
    assert_eq!(code(c.call("create", json!({"name": "x"})).await), ErrorCode::BadRequest);
}

#[cfg(unix)]
#[tokio::test]
async fn paste_is_bracketed_only_when_the_program_asked() {
    let host = HostProcess::start("paste").await;
    let mut c = host.client().await;
    let on = c.create("on", &["sh", "-c", "printf '\\033[?2004hready\\n'; cat -v"]).await;
    let off = c.create("off", &["sh", "-c", "echo ready; cat -v"]).await;
    for (name, pane) in [("on", &on), ("off", &off)] {
        c.screen_with(pane, |s| s.contains("ready")).await;
        // Several lines always go in as one paste; an escape inside it is removed.
        c.call("send", json!({"name": name, "text": "one\ntwo\u{1b}[201~", "enter": true})).await.unwrap();
    }
    let screen = c.screen_with(&on, |s| s.contains("201~")).await;
    assert!(screen.contains("^[[200~one"), "{screen}");
    assert!(screen.contains("two[201~^[[201~"), "{screen}");
    let screen = c.screen_with(&off, |s| s.contains("two[201~")).await;
    assert!(!screen.contains("^["), "{screen}");

    // One line is typed, unless the caller says it is a paste.
    c.call("send", json!({"name": "on", "text": "typed", "enter": true})).await.unwrap();
    c.call("send", json!({"name": "on", "text": "pasted", "paste": true, "enter": true})).await.unwrap();
    let screen = c.screen_with(&on, |s| s.contains("pasted")).await;
    assert!(screen.lines().any(|l| l == "typed"), "{screen}");
    assert!(screen.contains("^[[200~pasted^[[201~"), "{screen}");
}

#[cfg(unix)]
#[tokio::test]
async fn resize_rename_and_kill() {
    let host = HostProcess::start("life").await;
    let mut c = host.client().await;
    let pane = c.create("first", &["sh", "-c", "sleep 300 & echo up; while read line; do stty size; done"]).await;
    c.screen_with(&pane, |s| s.contains("up")).await;
    assert_eq!(c.session("first").await.unwrap()["panes"][0]["size"], "200x50");

    // A terminal client sets the size: the model, the listing and the program all follow.
    let mut ws = c.attach("first", (100, 30)).await;
    output_until(&mut ws, "up").await;
    let s = c.session("first").await.unwrap();
    assert_eq!((s["panes"][0]["size"].clone(), s["attached"].clone()), (json!("100x30"), json!(true)));
    ws.send(Message::binary(br#"1{"columns":90,"rows":20}"#.to_vec())).await.unwrap();
    c.session_with("first", |s| s["panes"][0]["size"] == "90x20").await;
    input(&mut ws, "\r").await;
    output_until(&mut ws, "20 90").await;
    assert_eq!(c.screen(&pane, false).await.split('\n').count(), 20);

    // Rename: dots become underscores, as in the tmux driver; the pane keeps its id.
    c.create("other", &["cat"]).await;
    let renamed = c.call("rename", json!({"name": "first", "to": "se.cond"})).await.unwrap();
    assert_eq!(renamed, json!({"name": "se_cond"}));
    assert!(!c.has("first").await && c.has("se_cond").await);
    assert_eq!(c.session("se_cond").await.unwrap()["panes"][0]["id"], pane);
    assert_eq!(c.call("rename", json!({"name": "se_cond", "to": "se_cond"})).await.unwrap(), json!({"name": "se_cond"}));
    assert_eq!(code(c.call("rename", json!({"name": "se_cond", "to": "other"})).await), ErrorCode::Exists);
    assert_eq!(code(c.call("rename", json!({"name": "first", "to": "third"})).await), ErrorCode::NotFound);
    assert_eq!(code(c.call("rename", json!({"name": "se_cond", "to": "no/slash"})).await), ErrorCode::BadName);
    input(&mut ws, "\r").await; // the client stays attached through a rename
    output_until(&mut ws, "20 90").await;

    // Kill: the session, its shell and the child the shell started.
    let tree = c.call("tree", json!({})).await.unwrap();
    let pids: Vec<u64> = tree["se_cond"].as_array().unwrap().iter().map(|p| p["pid"].as_u64().unwrap()).collect();
    assert!(tree["se_cond"].as_array().unwrap().iter().any(|p| p["image"] == "sleep"), "{tree}");
    assert!(pids.len() >= 2 && pids.iter().all(|&pid| alive(pid)));
    c.call("kill", json!({"name": "se_cond"})).await.unwrap();
    assert!(!c.has("se_cond").await);
    assert!(pids.iter().all(|&pid| !alive(pid)), "{pids:?}");
    let exit = c.event("exit", |p| p["name"] == "se_cond").await;
    assert_eq!(exit["pane"], pane);
    loop {
        if let Got::Closed(code) = receive(&mut ws).await {
            assert_eq!(code, Some(4000));
            break;
        }
    }
    assert_eq!(code(c.call("kill", json!({"name": "se_cond"})).await), ErrorCode::NotFound);
    assert!(c.has("other").await);
    assert_eq!(c.call("capture", json!({"panes": [pane, "%77"]})).await.unwrap(), json!({"screens": {}}));
}

#[tokio::test]
async fn a_session_ends_when_its_command_does() {
    let host = HostProcess::start("ends").await;
    let mut c = host.client().await;
    c.create("short", &command::exits(5)).await;
    let exit = c.event("exit", |p| p["name"] == "short").await;
    assert_eq!(exit["code"], 5);
    c.event("changed", |_| true).await;
    assert!(!c.has("short").await);
    assert_eq!(c.call("list", json!({})).await.unwrap(), json!({"sessions": []}));
    // The name is free again.
    let waits = command::waits();
    c.create("short", &waits).await;
    assert_eq!(code(c.call("create", json!({"name": "short", "argv": waits, "cwd": "/"})).await), ErrorCode::Exists);
    assert_eq!(code(c.call("create", json!({"name": "nope", "argv": ["/nonexistent/program"], "cwd": "/"})).await), ErrorCode::SpawnFailed);
    assert!(!c.has("nope").await);
    c.create("probe", &command::exits(0)).await;
    c.event("exit", |p| p["name"] == "probe").await;
    assert!(c.events.iter().all(|e| e.p["name"] != "nope"), "a session that never started sent an event");
    assert_eq!(code(c.call("create", json!({"name": "-bad", "argv": waits, "cwd": "/"})).await), ErrorCode::BadName);
    assert_eq!(code(c.call("create", json!({"name": "empty", "argv": [], "cwd": "/"})).await), ErrorCode::BadRequest);
    c.call("create", json!({"name": "sized", "argv": waits, "cwd": "/", "cols": 132, "rows": 43})).await.unwrap();
    // Polled: right after the start the process still has the name of the host it came from.
    let sized =
        c.session_with("sized", |s| s["panes"][0]["cmd"].as_str().is_some_and(|cmd| cmd.eq_ignore_ascii_case(command::WAITS))).await;
    assert_eq!(sized["panes"][0]["size"], "132x43");
}

#[cfg(unix)]
#[tokio::test]
async fn clients_come_and_go_while_the_session_lives() {
    let host = HostProcess::start("reconnect").await;
    let pane = {
        let mut first = host.client().await;
        let pane = first.create("keeps", &BASH).await;
        first.call("send", json!({"name": "keeps", "text": "echo marker-$((6*7))", "enter": true})).await.unwrap();
        first.screen_with(&pane, |s| s.contains("marker-42")).await;
        pane
    }; // the control connection is gone: this is the server restarting

    let mut c = host.client().await;
    assert!(c.has("keeps").await);
    let screen = c.screen(&pane, false).await;
    assert!(screen.contains("marker-42"));

    // A terminal client attaches, types, leaves; the next one gets the same screen back.
    let mut ws = c.attach("keeps", (200, 50)).await;
    assert_eq!(receive(&mut ws).await, Got::Preferences(json!({})));
    assert_eq!(receive(&mut ws).await, Got::Title("keeps".into()));
    let Got::Output(first) = receive(&mut ws).await else { panic!("the snapshot comes first") };
    let first = String::from_utf8(first).unwrap();
    assert!(first.starts_with("\x1bc") && first.contains("marker-42"), "{first:?}");
    input(&mut ws, "echo second-$((1+1))\r").await;
    output_until(&mut ws, "second-2").await;
    drop(ws);
    c.session_with("keeps", |s| s["attached"] == false).await;

    let mut ws = c.attach("keeps", (200, 50)).await;
    let again = output_until(&mut ws, "second-2").await;
    assert!(again.starts_with("\x1bc") && again.contains("marker-42"), "{again:?}");
    // The snapshot ends with the redraw of the model: the screen the server captures.
    assert_eq!(c.screen(&pane, false).await, c.screen_with(&pane, |s| s.contains("second-2")).await);
    input(&mut ws, "exit\r").await;
    loop {
        if let Got::Closed(code) = receive(&mut ws).await {
            assert_eq!(code, Some(4000));
            break;
        }
    }
    assert_eq!(c.event("exit", |p| p["name"] == "keeps").await["code"], 0);
}

#[tokio::test]
async fn a_wrong_token_or_protocol_is_refused() {
    let host = HostProcess::start("auth").await;
    // Windows has no modes: the pipe has an access list, which a test running as the same
    // user cannot see from outside.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = |path: std::path::PathBuf| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(host.dir.clone()), 0o700);
        assert_eq!(mode(host.endpoint.clone().into()), 0o600);
        assert_eq!(mode(host.dir.join("host.json")), 0o600);
    }
    assert_eq!(host.token.len(), 64);

    let refused = |hello: Value, want: ErrorCode| {
        let endpoint = host.endpoint.clone();
        async move {
            let mut c = Client::open(&endpoint).await;
            let method = hello["m"].as_str().unwrap().to_string();
            assert_eq!(code(c.call(&method, hello["p"].clone()).await), want);
            assert!(c.next().await.is_none(), "the connection stays open after {want:?}");
        }
    };
    refused(json!({"m": "hello", "p": {"token": "0".repeat(64), "protocol": PROTOCOL}}), ErrorCode::Unauthorized).await;
    refused(json!({"m": "hello", "p": {"token": "", "protocol": PROTOCOL}}), ErrorCode::Unauthorized).await;
    refused(json!({"m": "hello", "p": {"protocol": PROTOCOL}}), ErrorCode::Unauthorized).await;
    refused(json!({"m": "hello", "p": {"token": host.token, "protocol": PROTOCOL + 1}}), ErrorCode::Incompatible).await;
    refused(json!({"m": "list", "p": {}}), ErrorCode::Unauthorized).await;

    // Garbage instead of a frame, and a frame over the limit, close the connection.
    for bytes in [&b"GET / HTTP/1.1\r\n\r\n"[..], &[0xff, 0xff, 0xff, 0x7f][..]] {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let mut raw = open_control(&host.endpoint).await.unwrap();
        raw.write_all(bytes).await.unwrap();
        let mut rest = Vec::new();
        let read = tokio::time::timeout(LIMIT, raw.read_to_end(&mut rest)).await.expect("closed");
        assert!(read.is_ok_and(|n| n == 0) || rest.is_empty(), "{rest:?}");
    }

    // The right token works, and says what the driver needs to know.
    let mut c = Client::open(&host.endpoint).await;
    let hello = c.call("hello", json!({"token": host.token, "protocol": PROTOCOL})).await.unwrap();
    assert_eq!(hello["protocol"], PROTOCOL);
    assert_eq!(hello["platform"], if cfg!(windows) { "win32" } else { std::env::consts::OS });
    assert_eq!(hello["version"], env!("CARGO_PKG_VERSION"));
    assert!(hello["wsPort"].as_u64().unwrap() > 0);
    assert_eq!(c.call("list", json!({})).await.unwrap(), json!({"sessions": []}));
    // After a frame that is not a request the connection is closed.
    c.raw(b"not json").await;
    assert!(c.next().await.is_none());

    // A second host on the same directory gives up and leaves the first alone.
    let status = tokio::task::spawn_blocking({
        let dir = host.dir.clone();
        move || HostProcess::spawn(&dir, &[]).wait().unwrap()
    })
    .await
    .unwrap();
    assert_eq!(status.code(), Some(3));
    assert!(host.client().await.call("list", json!({})).await.is_ok());

    // Several control connections at once: the server and the supervisor both hold one.
    let mut both = (host.client().await, host.client().await);
    assert!(both.0.call("list", json!({})).await.is_ok() && both.1.call("list", json!({})).await.is_ok());
    assert!(both.0.call("list", json!({})).await.is_ok());
}

#[cfg(unix)]
#[tokio::test]
async fn a_ticket_opens_one_terminal_for_its_origin() {
    let host = HostProcess::start("ticket").await;
    let mut c = host.client().await;
    let port = c.ws_port;
    let pane = c.create("gw-term", &["sh", "-c", "echo hello; cat"]).await;
    c.screen_with(&pane, |s| s.contains("hello")).await;
    let status = |result: Result<Ws, WsError>| match result {
        Err(WsError::Http(response)) => response.status().as_u16(),
        Err(e) => panic!("{e}"),
        Ok(_) => 101,
    };

    // Once.
    let ticket = c.ticket().await;
    let query = format!("arg=gw-term&t={ticket}");
    let mut ws = connect(port, &query, Some(ORIGIN)).await.expect("the first use");
    output_until(&mut ws, "hello").await;
    assert_eq!(status(connect(port, &query, Some(ORIGIN)).await), 403);

    // Only from the origin it was issued for, and a failed attempt spends it too.
    let ticket = c.ticket().await;
    let query = format!("arg=gw-term&t={ticket}");
    assert_eq!(status(connect(port, &query, Some("http://evil.example")).await), 403);
    assert_eq!(status(connect(port, &query, Some(ORIGIN)).await), 403);
    let ticket = c.ticket().await;
    assert_eq!(status(connect(port, &format!("arg=gw-term&t={ticket}"), None).await), 403);

    // Never without one, and never for a name that is not a session name.
    assert_eq!(status(connect(port, "arg=gw-term&t=0000", Some(ORIGIN)).await), 403);
    assert_eq!(status(connect(port, "arg=gw-term", Some(ORIGIN)).await), 400);
    let ticket = c.ticket().await;
    assert_eq!(status(connect(port, &format!("arg=..%2Fx&t={ticket}"), Some(ORIGIN)).await), 400);
    assert_eq!(code(c.call("ticket", json!({"origins": []})).await), ErrorCode::BadRequest);

    // A workspace session that is not running is not created by attaching.
    let mut ws = c.attach("gw-missing", (80, 24)).await;
    assert_eq!(receive(&mut ws).await, Got::Closed(Some(4004)));
    assert!(!c.has("gw-missing").await);

    // Any other name is: with the shell and the preferences the server stored.
    let defaults = json!({"shellArgv": ["sh", "-c", "echo \"loose-$GD_LOOSE\"; cat"], "shellEnv": {"GD_LOOSE": "shell"}, "preferences": {"fontSize": 15, "theme": {"background": "#000"}},
        "shells": {"alt": {"argv": ["sh", "-c", "echo alt-shell; cat"]}}});
    c.call("setDefaults", defaults.clone()).await.unwrap();
    let mut ws = c.attach("scratch", (80, 24)).await;
    assert_eq!(receive(&mut ws).await, Got::Preferences(defaults["preferences"].clone()));
    output_until(&mut ws, "loose-shell").await;
    assert_eq!(c.session("scratch").await.unwrap()["panes"][0]["size"], "80x24");
    let ticket = c.ticket().await;
    let mut ws = connect(port, &format!("arg=scratch2&t={ticket}&shell=alt"), Some(ORIGIN)).await.unwrap();
    output_until(&mut ws, "alt-shell").await;
    assert!(c.has("scratch").await && c.has("scratch2").await);
}

#[cfg(unix)]
#[tokio::test]
async fn a_terminal_client_that_stops_reading_is_dropped() {
    let host = HostProcess::start("slow").await;
    let mut c = host.client().await;
    let pane = c.create("flood", &["sh", "-c", "read x; head -c 40000000 /dev/zero | tr '\\0' 'x'; echo; echo done; cat"]).await;
    let mut ws = c.attach("flood", (80, 24)).await;
    c.session_with("flood", |s| s["attached"] == true).await;
    c.call("send", json!({"name": "flood", "keys": ["Enter"]})).await.unwrap();
    // Nothing reads `ws`: the host must let go of it and keep the session.
    c.session_with("flood", |s| s["attached"] == false).await;
    let mut received = 0usize;
    loop {
        match receive(&mut ws).await {
            Got::Output(bytes) => received += bytes.len(),
            Got::Closed(code) => {
                assert_eq!(code, Some(4008));
                break;
            }
            _ => {}
        }
    }
    c.screen_with(&pane, |s| s.contains("done")).await;
    assert!(received < 40_000_000);
    assert!(c.has("flood").await);
}

#[cfg(unix)]
#[tokio::test]
async fn launch_runs_the_stages_of_a_launch_directory() {
    let host = HostProcess::start("launch").await;
    let mut c = host.client().await;
    let dir = host.dir.join("run");
    for (file, content) in [
        ("cwd", std::env::temp_dir().to_str().unwrap()),
        ("label", "Fake Agent"),
        ("env/GD_AGENT", "from-env-file"),
        ("env/PS1", "shell$ "),
        ("argv/0", "sh"),
        ("argv/1", "-c"),
        ("argv/2", "read prompt; echo \"agent: $prompt $GD_AGENT $GHOSTDEV_SESSION\"; exit 3"),
        ("stdin", "do the thing\n"),
        ("shell/0", "sh"),
        ("shell-env/GD_SHELL", "only-the-shell"),
    ] {
        let path = dir.join(file);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, content).unwrap();
    }
    let launched =
        c.call("launch", json!({"name": "gw-agent-1", "dir": dir, "cwd": "/", "env": {"GHOSTDEV_SESSION": "gw-agent-1"}})).await.unwrap();
    let pane = launched["pane"].as_str().unwrap().to_string();
    let screen = c.screen_with(&pane, |s| s.contains("shell$")).await;
    assert!(screen.contains("agent: do the thing from-env-file gw-agent-1"), "{screen}");
    assert!(screen.contains("[ghostdev] Fake Agent exited with status 3"), "{screen}");
    assert_eq!(std::fs::read_to_string(dir.join("exit")).unwrap(), "3\n");
    assert!(c.has("gw-agent-1").await); // the shell keeps the session

    c.call("send", json!({"name": "gw-agent-1", "text": "echo \"[$GD_SHELL][$GD_AGENT]\"; pwd", "enter": true})).await.unwrap();
    let screen = c.screen_with(&pane, |s| s.contains("[only-the-shell][from-env-file]")).await;
    assert!(screen.contains(std::env::temp_dir().canonicalize().unwrap().to_str().unwrap()), "{screen}");
    c.call("send", json!({"name": "gw-agent-1", "text": "exit 9", "enter": true})).await.unwrap();
    assert_eq!(c.event("exit", |p| p["name"] == "gw-agent-1").await["code"], 9);
}

#[tokio::test]
async fn shutdown_and_idle_exit() {
    let mut host = HostProcess::start("shutdown").await;
    let mut c = host.client().await;
    let pane = c.create("stays", &command::stays_with_a_child()).await;
    c.screen_with(&pane, |s| s.contains("up")).await;
    let pids = pids_with(&mut c, "stays", command::CHILD).await;
    assert!(pids.len() >= 2 && pids.iter().all(|&pid| alive(pid)), "{pids:?}");

    // Not while sessions are alive, unless forced.
    assert_eq!(c.call("shutdown", json!({})).await.unwrap(), json!({"stopping": false, "sessions": 1}));
    assert!(c.has("stays").await);
    assert_eq!(c.call("shutdown", json!({"force": true})).await.unwrap(), json!({"stopping": true, "sessions": 1}));
    let status = eventually(|| host.child.try_wait().unwrap()).await;
    assert!(status.success());
    assert!(host.control_is_gone().await && !host.dir.join("host.json").exists());
    gone(&pids).await;
    loop {
        match c.next().await {
            Some(Incoming::Event(_)) => {}
            None => break,
            other => panic!("{other:?}"),
        }
    }

    // With nothing to do the host leaves on its own, and a client keeps it alive.
    let mut idle = HostProcess::start_with("idle", &["--idle-exit", "1"]).await;
    {
        let mut c = idle.client().await;
        tokio::time::sleep(Duration::from_millis(1800)).await;
        assert!(c.call("list", json!({})).await.is_ok());
        assert!(idle.child.try_wait().unwrap().is_none());
    }
    let status = eventually(|| idle.child.try_wait().unwrap()).await;
    assert!(status.success());
    assert!(idle.control_is_gone().await);
}

#[tokio::test]
async fn a_killed_session_takes_what_it_started_with_it() {
    let host = HostProcess::start("tree").await;
    let mut c = host.client().await;
    let pane = c.create("work", &command::stays_with_a_child()).await;
    c.screen_with(&pane, |s| s.contains("up")).await;

    // The command and the process it started are both in the tree, and both alive.
    let pids = pids_with(&mut c, "work", command::CHILD).await;
    assert!(pids.len() >= 2 && pids.iter().all(|&pid| alive(pid)), "{pids:?}");
    let s = c.session("work").await.unwrap();
    assert_eq!((s["windows"].clone(), s["attached"].clone()), (json!(1), json!(false)));
    assert_eq!(s["panes"][0]["id"], pane);
    assert!(pids.contains(&s["panes"][0]["pid"].as_str().unwrap().parse().unwrap()), "{s}");
    assert_eq!(c.call("ports", json!({"name": "work"})).await.unwrap(), json!([]));

    // A terminal client gets what the session printed, and its size becomes the session's.
    let mut ws = c.attach("work", (100, 30)).await;
    output_until(&mut ws, "up").await;
    let s = c.session("work").await.unwrap();
    assert_eq!((s["panes"][0]["size"].clone(), s["attached"].clone()), (json!("100x30"), json!(true)));

    c.call("kill", json!({"name": "work"})).await.unwrap();
    assert!(!c.has("work").await);
    gone(&pids).await;
    assert_eq!(c.event("exit", |p| p["name"] == "work").await["pane"], pane);
    loop {
        if let Got::Closed(code) = receive(&mut ws).await {
            assert_eq!(code, Some(4000));
            break;
        }
    }
    assert_eq!(code(c.call("kill", json!({"name": "work"})).await), ErrorCode::NotFound);
}

/// A Job Object is closed by the system when the host dies, however it dies, and takes
/// the sessions' processes with it. Unix has nothing like it: there a host that is killed
/// leaves its sessions' processes behind.
#[cfg(windows)]
#[tokio::test]
async fn windows_a_host_that_dies_takes_its_sessions_with_it() {
    let mut host = HostProcess::start("job").await;
    let mut c = host.client().await;
    let pane = c.create("orphan", &command::stays_with_a_child()).await;
    c.screen_with(&pane, |s| s.contains("up")).await;
    let pids = pids_with(&mut c, "orphan", command::CHILD).await;
    assert!(pids.len() >= 2 && pids.iter().all(|&pid| alive(pid)), "{pids:?}");
    host.child.kill().unwrap();
    host.child.wait().unwrap();
    gone(&pids).await;
    assert!(host.control_is_gone().await);
}

#[cfg(windows)]
#[tokio::test]
async fn windows_cmd_session_text_keys_and_environment() {
    let host = HostProcess::start("cmd").await;
    let mut c = host.client().await;
    let pane = c.create("work", &["cmd.exe", "/d", "/k", "echo ready"]).await;
    c.screen_with(&pane, |s| s.contains("ready")).await;

    // The shell expands the variables, so the answer is not what was typed: the host's own
    // variable is there, the server's secret is not (cmd.exe leaves an unknown name as it
    // is), and TERM is the one the host sets.
    let line = "echo [%GD_FROM_HOST%][%GHOSTDEV_BASIC_AUTH%][%TERM%]";
    c.call("send", json!({"name": "work", "text": line, "enter": true})).await.unwrap();
    c.screen_with(&pane, |s| s.contains("[inherited][%GHOSTDEV_BASIC_AUTH%][xterm-256color]")).await;

    // Keys: two backspaces eat "XY" before Enter.
    c.call("send", json!({"name": "work", "text": "echo keys-%OS%XY", "keys": ["BSpace", "BSpace", "Enter"]})).await.unwrap();
    c.screen_with(&pane, |s| s.contains("keys-Windows_NT")).await;

    // `type` goes by pane and presses Enter itself.
    assert_eq!(c.call("type", json!({"pane": pane, "text": "echo typed-%OS%"})).await.unwrap(), json!({"typed": true}));
    c.screen_with(&pane, |s| s.contains("typed-Windows_NT")).await;

    let s = c.session("work").await.unwrap();
    assert!(s["cmd"].as_str().unwrap().eq_ignore_ascii_case("cmd.exe"), "{s}");
    assert_eq!(s["panes"][0]["size"], "200x50");
    let peek = c.call("peek", json!({"name": "work", "lines": 3})).await.unwrap();
    assert!(peek["text"].as_str().unwrap().lines().count() <= 3, "{peek}");

    c.call("send", json!({"name": "work", "text": "exit 9", "enter": true})).await.unwrap();
    assert_eq!(c.event("exit", |p| p["name"] == "work").await["code"], 9);
}

#[cfg(windows)]
#[tokio::test]
async fn windows_launch_runs_setup_agent_and_shell() {
    let host = HostProcess::start("launch").await;
    let mut c = host.client().await;
    let dir = host.dir.join("run");
    for (file, content) in [
        ("cwd", std::env::temp_dir().to_str().unwrap()),
        ("label", "Fake Agent"),
        ("env/GD_AGENT", "from-env-file"),
        // No setup-argv: the host runs the text in PowerShell.
        ("setup", "Write-Output ('setup-' + $env:GD_AGENT)"),
        ("argv/0", "cmd.exe"),
        ("argv/1", "/d"),
        ("argv/2", "/c"),
        ("argv/3", "echo agent-%GD_AGENT%-%GHOSTDEV_SESSION%& exit 3"),
        ("shell/0", "cmd.exe"),
        ("shell/1", "/d"),
        ("shell-env/GD_SHELL", "only-the-shell"),
    ] {
        let path = dir.join(file);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, content).unwrap();
    }
    let launched =
        c.call("launch", json!({"name": "gw-agent-1", "dir": dir, "cwd": "/", "env": {"GHOSTDEV_SESSION": "gw-agent-1"}})).await.unwrap();
    let pane = launched["pane"].as_str().unwrap().to_string();
    let screen = c.screen_with(&pane, |s| s.contains("[ghostdev] Fake Agent exited with status 3")).await;
    assert!(screen.contains("[ghostdev] running the project setup command"), "{screen}");
    assert!(screen.contains("setup-from-env-file"), "{screen}");
    assert!(screen.contains("agent-from-env-file-gw-agent-1"), "{screen}");
    assert_eq!(std::fs::read_to_string(dir.join("setup-exit")).unwrap(), "0\n");
    assert_eq!(std::fs::read_to_string(dir.join("exit")).unwrap(), "3\n");
    assert!(c.has("gw-agent-1").await); // the shell keeps the session

    // The shell left behind: a third command on the same pseudo-console, with its own variable.
    c.call("send", json!({"name": "gw-agent-1", "text": "echo [%GD_SHELL%][%GD_AGENT%]", "enter": true})).await.unwrap();
    c.screen_with(&pane, |s| s.contains("[only-the-shell][from-env-file]")).await;
    c.call("send", json!({"name": "gw-agent-1", "text": "exit 9", "enter": true})).await.unwrap();
    assert_eq!(c.event("exit", |p| p["name"] == "gw-agent-1").await["code"], 9);
}

/// A name that is not a workspace session is created on attach with the default shell:
/// PowerShell 7 when it is installed, else Windows PowerShell.
#[cfg(windows)]
#[tokio::test]
async fn windows_attach_creates_a_session_with_powershell() {
    let host = HostProcess::start("shell").await;
    let mut c = host.client().await;
    let mut ws = c.attach("scratch", (120, 30)).await;
    assert_eq!(receive(&mut ws).await, Got::Preferences(json!({})));
    let s = c.session_with("scratch", |s| s["panes"][0]["size"] == "120x30").await;
    let cmd = s["cmd"].as_str().unwrap().to_ascii_lowercase();
    assert!(cmd == "pwsh.exe" || cmd == "powershell.exe", "{s}");
    // The prompt of either PowerShell starts with "PS ".
    output_until(&mut ws, "PS ").await;
    c.call("kill", json!({"name": "scratch"})).await.unwrap();
}
