mod json_codec;

#[cfg(windows)]
mod broker;
#[cfg(windows)]
mod win32_util;

#[cfg(windows)]
enum BoundedLine {
    Eof,
    Ok(String),
    TooLong,
}

/// Reads a single newline-delimited frame without allowing the heap buffer to grow past `max_bytes`.
/// When a line exceeds `max_bytes`, drains the remainder up to `\n` (or EOF) and returns `BoundedLine::TooLong`.
#[cfg(windows)]
fn read_bounded_line<R: std::io::BufRead>(reader: &mut R, max_bytes: usize) -> std::io::Result<BoundedLine> {
    let mut buf: Vec<u8> = Vec::new();
    let mut too_long = false;
    loop {
        let available = reader.fill_buf()?;
        if available.is_empty() {
            if buf.is_empty() && !too_long {
                return Ok(BoundedLine::Eof);
            }
            break;
        }
        let nl_pos = available.iter().position(|&b| b == b'\n');
        let consume_len = nl_pos.map(|p| p + 1).unwrap_or(available.len());
        if !too_long {
            let chunk = &available[..nl_pos.unwrap_or(available.len())];
            if buf.len().saturating_add(chunk.len()) > max_bytes {
                too_long = true;
                buf.clear();
            } else {
                buf.extend_from_slice(chunk);
            }
        }
        reader.consume(consume_len);
        if nl_pos.is_some() {
            break;
        }
    }
    if too_long {
        return Ok(BoundedLine::TooLong);
    }
    Ok(BoundedLine::Ok(String::from_utf8_lossy(&buf).into_owned()))
}

#[cfg(windows)]
fn main() {
    use std::io::{self, BufWriter};
    use std::sync::{Arc, Mutex};

    use crate::broker::{Broker, BrokerConfig};
    use crate::json_codec::{err_response, j_bool, j_obj, j_str, j_u32, stringify_value};
    use crate::win32_util::{verify_pipe_client, verify_pipe_server};
    use std::io::Write;

    const MAX_FRAME_BYTES: usize = 4_000_000;

    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.len() >= 2 && args[0] == "--verify-pipe-server" {
        match verify_pipe_server(&args[1]) {
            Ok(peer) => {
                let obj = j_obj(vec![
                    ("ok", j_bool(true)),
                    ("pid", j_u32(peer.pid)),
                    ("createdAt", j_str(&peer.created_at_raw.to_string())),
                    ("createdAtNs", j_str(&peer.created_at_ns.to_string())),
                    ("executable", j_str(&peer.executable)),
                ]);
                println!("{}", stringify_value(&obj));
                std::process::exit(0);
            }
            Err(reason) => {
                let obj = j_obj(vec![("ok", j_bool(false)), ("reason", j_str(&reason))]);
                println!("{}", stringify_value(&obj));
                std::process::exit(1);
            }
        }
    }
    if args.len() >= 2 && args[0] == "--verify-pipe-client" {
        let nonce = std::env::var("LATTICE_CLAIM_NONCE").unwrap_or_default();
        let on_ready = || {
            let mut out = io::stdout();
            let _ = writeln!(out, "{{\"ready\":true}}");
            let _ = out.flush();
        };
        match verify_pipe_client(&args[1], &nonce, on_ready) {
            Ok(peer) => {
                let obj = j_obj(vec![
                    ("ok", j_bool(true)),
                    ("pid", j_u32(peer.pid)),
                    ("createdAt", j_str(&peer.created_at_raw.to_string())),
                    ("createdAtNs", j_str(&peer.created_at_ns.to_string())),
                    ("executable", j_str(&peer.executable)),
                ]);
                println!("{}", stringify_value(&obj));
                std::process::exit(0);
            }
            Err(reason) => {
                let obj = j_obj(vec![("ok", j_bool(false)), ("reason", j_str(&reason))]);
                println!("{}", stringify_value(&obj));
                std::process::exit(1);
            }
        }
    }
    let mut owner_pid: Option<u32> = None;
    let mut owner_created_at_ns: Option<u64> = None;
    let mut simulate_unverified_service = false;
    #[cfg(any(test, debug_assertions))]
    let mut allow_non_parent_owner = false;

    let mut i = 0usize;
    while i < args.len() {
        match args[i].as_str() {
            "--owner-pid" if i + 1 < args.len() => {
                owner_pid = args[i + 1].parse::<u32>().ok();
                i += 2;
            }
            "--owner-created-at" if i + 1 < args.len() => {
                owner_created_at_ns = args[i + 1].parse::<u64>().ok();
                i += 2;
            }
            "--simulate-unverified-service" => {
                simulate_unverified_service = true;
                i += 1;
            }
            #[cfg(any(test, debug_assertions))]
            "--allow-non-parent-owner" => {
                allow_non_parent_owner = true;
                i += 1;
            }
            _ => {
                i += 1;
            }
        }
    }

    let stdout: Box<dyn io::Write + Send> = Box::new(BufWriter::new(io::stdout()));
    let writer = Arc::new(Mutex::new(stdout));
    let broker = Broker::new(
        BrokerConfig {
            owner_pid,
            owner_created_at_ns,
            simulate_unverified_service,
            #[cfg(any(test, debug_assertions))]
            allow_non_parent_owner,
        },
        Arc::clone(&writer),
    );
    broker.emit_ready();

    let stdin = io::stdin();
    let mut handle = stdin.lock();
    loop {
        match read_bounded_line(&mut handle, MAX_FRAME_BYTES) {
            Ok(BoundedLine::Eof) => break,
            Ok(BoundedLine::TooLong) => {
                let resp = err_response(0, "INVALID_REQUEST", "Frame exceeds 4000000 bytes");
                if let Ok(mut w) = writer.lock() {
                    let _ = writeln!(&mut *w, "{}", stringify_value(&resp));
                    let _ = w.flush();
                }
            }
            Ok(BoundedLine::Ok(line)) => {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                broker.handle_line(trimmed);
            }
            Err(_) => break,
        }
    }
}

#[cfg(not(windows))]
fn main() {
    eprintln!("lattice-process-broker is a Win32 custody broker and runs only on Windows.");
    std::process::exit(1);
}

#[cfg(all(test, windows))]
mod tests {
    use super::broker::{Broker, BrokerConfig};
    use super::json_codec::{get_bool, get_obj, get_str, get_u32, parse_object};
    use std::io::Write;
    use std::sync::{Arc, Mutex};
    use windows_sys::Win32::System::Threading::GetCurrentProcessId;

    struct VecWriter(Arc<Mutex<Vec<u8>>>);
    impl Write for VecWriter {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(buf);
            Ok(buf.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    fn drain_lines(buf: &Arc<Mutex<Vec<u8>>>) -> Vec<String> {
        let mut guard = buf.lock().unwrap();
        let text = String::from_utf8_lossy(&guard).to_string();
        guard.clear();
        text.lines()
            .map(|l| l.trim().to_string())
            .filter(|l| !l.is_empty())
            .collect()
    }

    #[test]
    fn emits_ready_and_answers_ping_and_inspect() {
        let out_buf = Arc::new(Mutex::new(Vec::<u8>::new()));
        let writer: super::broker::SharedWriter =
            Arc::new(Mutex::new(Box::new(VecWriter(Arc::clone(&out_buf)))));
        let self_pid = unsafe { GetCurrentProcessId() };
        let broker = Broker::new(
            BrokerConfig {
                owner_pid: Some(self_pid),
                owner_created_at_ns: None,
                simulate_unverified_service: false,
                allow_non_parent_owner: true,
            },
            writer,
        );
        broker.emit_ready();
        let ready_lines = drain_lines(&out_buf);
        assert_eq!(ready_lines.len(), 1);
        let ready = parse_object(&ready_lines[0]).unwrap();
        assert_eq!(get_str(&ready, "event"), Some("ready"));
        assert_eq!(get_bool(&ready, "serviceVerified"), Some(true));

        broker.handle_line(r#"{"protocolVersion":1,"id":1,"op":"ping"}"#);
        let ping_lines = drain_lines(&out_buf);
        let ping = parse_object(&ping_lines[0]).unwrap();
        assert_eq!(get_bool(&ping, "ok"), Some(true));
        let val = get_obj(&ping, "value").unwrap();
        assert_eq!(get_bool(val, "pong"), Some(true));

        broker.handle_line(&format!(
            r#"{{"protocolVersion":1,"id":2,"op":"inspect","pid":{self_pid},"end":false}}"#
        ));
        let inspect_lines = drain_lines(&out_buf);
        let insp = parse_object(&inspect_lines[0]).unwrap();
        assert_eq!(get_bool(&insp, "ok"), Some(true));
        let ival = get_obj(&insp, "value").unwrap();
        assert_eq!(get_str(ival, "state"), Some("same"));
        let ident = get_obj(ival, "identity").unwrap();
        assert_eq!(get_u32(ident, "pid"), Some(self_pid));
    }

    #[test]
    fn unverified_service_emits_false_and_refuses_spawn() {
        let out_buf = Arc::new(Mutex::new(Vec::<u8>::new()));
        let writer: super::broker::SharedWriter =
            Arc::new(Mutex::new(Box::new(VecWriter(Arc::clone(&out_buf)))));
        let broker = Broker::new(
            BrokerConfig {
                owner_pid: Some(unsafe { GetCurrentProcessId() }),
                owner_created_at_ns: None,
                simulate_unverified_service: true,
                allow_non_parent_owner: true,
            },
            writer,
        );
        broker.emit_ready();
        let ready_lines = drain_lines(&out_buf);
        let ready = parse_object(&ready_lines[0]).unwrap();
        assert_eq!(get_bool(&ready, "serviceVerified"), Some(false));

        broker.handle_line(
            r#"{"protocolVersion":1,"id":3,"op":"spawn","key":"k1","app":"C:\\Windows\\System32\\cmd.exe","expectedExecutable":"C:\\Windows\\System32\\cmd.exe","commandLine":"cmd /c echo hi","envBlock":["PATH=C:\\Windows\\System32"],"cwd":"C:\\Windows\\Temp","pipeName":"\\\\.\\pipe\\test","nonce":"0123456789abcdef0123456789abcdef","hide":true}"#,
        );
        let lines = drain_lines(&out_buf);
        let resp = parse_object(&lines[0]).unwrap();
        assert_eq!(get_bool(&resp, "ok"), Some(false));
        let err = get_obj(&resp, "error").unwrap();
        assert_eq!(get_str(err, "code"), Some("SERVICE_UNAVAILABLE"));
    }

    #[test]
    fn rejects_malformed_json_with_id_zero() {
        let out_buf = Arc::new(Mutex::new(Vec::<u8>::new()));
        let writer: super::broker::SharedWriter =
            Arc::new(Mutex::new(Box::new(VecWriter(Arc::clone(&out_buf)))));
        let broker = Broker::new(
            BrokerConfig {
                owner_pid: None,
                owner_created_at_ns: None,
                simulate_unverified_service: true,
                allow_non_parent_owner: true,
            },
            writer,
        );
        broker.handle_line("{bad-json");
        let lines = drain_lines(&out_buf);
        let resp = parse_object(&lines[0]).unwrap();
        assert_eq!(get_bool(&resp, "ok"), Some(false));
        assert_eq!(get_u32(&resp, "id"), Some(0));
        let err = get_obj(&resp, "error").unwrap();
        assert_eq!(get_str(err, "code"), Some("MALFORMED_JSON"));
    }

    #[test]
    fn rejects_deeply_nested_json_before_recursive_parse() {
        let deep = format!("{}{}", "[".repeat(64), "]".repeat(64));
        let res = parse_object(&deep);
        assert!(res.is_err());
        assert!(res.unwrap_err().contains("nesting depth"));
    }

    #[test]
    fn bounded_line_reader_rejects_oversized_frame_and_reads_next() {
        let mut input = std::io::Cursor::new(b"aaaaaaaaaa\nok\n".as_slice());
        match super::read_bounded_line(&mut input, 5).unwrap() {
            super::BoundedLine::TooLong => {}
            _ => panic!("expected TooLong"),
        }
        match super::read_bounded_line(&mut input, 5).unwrap() {
            super::BoundedLine::Ok(line) => assert_eq!(line, "ok"),
            _ => panic!("expected Ok(ok)"),
        }
    }

    #[test]
    fn verify_pipe_client_and_server_bind_kernel_pid() {
        use super::win32_util::{verify_pipe_client, verify_pipe_server};
        use std::fs::OpenOptions;
        use std::io::Write;
        use std::sync::mpsc;

        let self_pid = unsafe { GetCurrentProcessId() };
        let nonce = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        let pipe = format!(r"\\.\pipe\lattice-claim-test-{self_pid}");
        let pipe_for_server = pipe.clone();
        let (tx, rx) = mpsc::channel::<()>();

        let srv_handle = std::thread::spawn(move || {
            verify_pipe_client(&pipe_for_server, nonce, move || {
                let _ = tx.send(());
            })
        });
        rx.recv_timeout(std::time::Duration::from_secs(3)).unwrap();

        // Write valid nonce over a real Win32 named pipe connection from this process.
        let mut client = OpenOptions::new().write(true).open(&pipe).unwrap();
        writeln!(client, "{nonce}").unwrap();
        client.flush().unwrap();
        drop(client);

        let peer = srv_handle.join().unwrap().unwrap();
        assert_eq!(peer.pid, self_pid);
        assert!(peer.created_at_raw > 0);
        assert!(peer.created_at_ns > 0);
        assert!(!peer.executable.is_empty());

        // Also verify `verify_pipe_server` rejects a nonexistent pipe cleanly.
        assert!(verify_pipe_server(r"\\.\pipe\lattice-claim-does-not-exist-999999").is_err());
    }
}
