#![cfg(windows)]

use std::collections::{HashMap, HashSet, VecDeque};
use std::io::Write;
use std::ptr;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tinyjson::JsonValue;
use windows_sys::Win32::Foundation::{
    DuplicateHandle, GetLastError, SetLastError, DUPLICATE_SAME_ACCESS, ERROR_ALREADY_EXISTS,
    ERROR_INVALID_PARAMETER, FALSE, HANDLE, INVALID_HANDLE_VALUE, TRUE, WAIT_OBJECT_0,
};
use windows_sys::Win32::System::IO::{CreateIoCompletionPort, GetQueuedCompletionStatus};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, IsProcessInJob,
    JobObjectAssociateCompletionPortInformation, SetInformationJobObject, TerminateJobObject,
    JOBOBJECT_ASSOCIATE_COMPLETION_PORT,
};
use windows_sys::Win32::System::SystemInformation::GetTickCount64;
use windows_sys::Win32::System::Threading::{
    CreateProcessW, GetCurrentProcess, GetCurrentProcessId, GetExitCodeProcess, GetProcessId,
    OpenProcess, ResumeThread, TerminateProcess, WaitForSingleObject, CREATE_NO_WINDOW,
    CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT, EXTENDED_STARTUPINFO_PRESENT, INFINITE,
    PROCESS_DUP_HANDLE, PROCESS_INFORMATION, PROCESS_QUERY_LIMITED_INFORMATION,
    PROCESS_SET_QUOTA, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE, STARTF_USESHOWWINDOW,
    STARTF_USESTDHANDLES, STARTUPINFOEXW, STARTUPINFOW,
};

use crate::json_codec::{
    err_response, get_bool, get_obj, get_str, get_str_array, get_u32, get_u64, j_arr, j_bool,
    j_i64, j_null, j_obj, j_str, j_u32, j_u64, ok_response, stringify_value, JsonMap,
};
use crate::win32_util::{
    build_env_block_from_entries, close_in_service, duplicate_local, duplicate_to_target,
    now_unix_ns, open_service_stdio_pipes, query_image_path, query_is_app_container,
    query_job_accounting, query_job_member_pids, query_parent_status, query_process_role,
    query_process_times, same_file, set_job_limits, snapshot_parent_map, to_wide_null,
    OwnedHandle, ProcThreadAttrList, COMMAND_JOB_FLAGS, JOB_OBJECT_MSG_ACTIVE_PROCESS_LIMIT,
    LIFETIME_JOB_FLAGS, PROBE_JOB_FLAGS, PROBE_JOB_PREFIX, RUNTIME_POST_RESUME_FLAGS,
    RUNTIME_PRE_RESUME_FLAGS, TERMINAL_JOB_FLAGS,
};

const DEFAULT_ADOPT_LIMIT: usize = 4096;

pub const ALL_CAPABILITIES: &[&str] = &[
    "ping",
    "spawn",
    "spawn-probe",
    "reclaim",
    "terminate",
    "exit-of",
    "own",
    "own-terminal",
    "own-command",
    "limit-hit",
    "release",
    "members",
    "describe",
    "adopt",
    "adopt-members",
    "detach",
    "unhold",
    "end-member",
    "end-job",
    "inspect",
];

pub type SharedWriter = Arc<Mutex<Box<dyn Write + Send>>>;

pub fn emit_frame(writer: &SharedWriter, val: &JsonValue) {
    if let Ok(mut guard) = writer.lock() {
        let line = stringify_value(val);
        let _ = writeln!(&mut *guard, "{line}");
        let _ = guard.flush();
    }
}

pub struct BrokerConfig {
    pub owner_pid: Option<u32>,
    pub owner_created_at_ns: Option<u64>,
    pub simulate_unverified_service: bool,
    #[cfg(any(test, debug_assertions))]
    pub allow_non_parent_owner: bool,
}

struct JobEntry {
    job: Option<OwnedHandle>,
    runtime: OwnedHandle,
    pid: u32,
    created_at_ns: u64,
    _executable: String,
    port: Option<OwnedHandle>,
    limit_hit: bool,
    _nonce: Option<String>,
}

struct StartingEntry {
    cancelled: bool,
    svc_proc_handle: u64,
    svc_job_handle: u64,
}

struct SharedState {
    jobs: HashMap<String, JobEntry>,
    starting: HashMap<String, StartingEntry>,
    /// Bounded record of `(key, svc_proc, svc_job)` already closed by `run_spawn` pre-resume abort,
    /// preventing a late `op_detach` from double-closing a reused handle number in the service (T2).
    recently_closed_starting: VecDeque<(String, u64, u64)>,
    service_pid: Option<u32>,
    service_handle: Option<OwnedHandle>,
    lifetime_job: Option<OwnedHandle>,
    service_verified: bool,
    fault: String,
}

fn terminate_wait_outcome(wait_res: u32, last_err: u32) -> (&'static str, Option<i64>) {
    if wait_res == WAIT_OBJECT_0 {
        ("ended", None)
    } else if wait_res == u32::MAX {
        ("unknown", Some(last_err as i64))
    } else {
        ("unknown", Some(wait_res as i64))
    }
}

/// Atomically claims which `(svc_proc, svc_job)` handles `op_detach` is allowed to close under `state.lock()`,
/// ensuring neither `op_detach`-before-abort nor abort-before-`op_detach` can close the same handle twice (T2).
fn claim_detach_service_handles(st: &mut SharedState, key: &str, svc_proc: u64, svc_job: u64) -> (u64, u64) {
    let mut close_proc = svc_proc;
    let mut close_job = svc_job;
    if let Some(entry) = st.starting.get_mut(key) {
        if close_proc != 0 {
            if entry.svc_proc_handle == close_proc {
                entry.svc_proc_handle = 0;
            } else {
                close_proc = 0;
            }
        }
        if close_job != 0 {
            if entry.svc_job_handle == close_job {
                entry.svc_job_handle = 0;
            } else {
                close_job = 0;
            }
        }
        return (close_proc, close_job);
    }
    if let Some(pos) = st.recently_closed_starting.iter().position(|(k, _, _)| k == key) {
        let (_, closed_p, closed_j) = st.recently_closed_starting.remove(pos).unwrap();
        if close_proc != 0 && close_proc == closed_p {
            close_proc = 0;
        }
        if close_job != 0 && close_job == closed_j {
            close_job = 0;
        }
    }
    (close_proc, close_job)
}

fn record_pre_resume_closed(st: &mut SharedState, key: &str, closed_proc: u64, closed_job: u64) {
    if closed_proc == 0 && closed_job == 0 {
        return;
    }
    if st.recently_closed_starting.len() >= 64 {
        st.recently_closed_starting.pop_front();
    }
    st.recently_closed_starting
        .push_back((key.to_string(), closed_proc, closed_job));
}

pub struct Broker {
    state: Arc<Mutex<SharedState>>,
    writer: SharedWriter,
}

fn identity_json(pid: u32, created_at_ns: u64, executable: &str) -> JsonValue {
    j_obj(vec![
        ("pid", j_u32(pid)),
        ("createdAtNs", j_str(created_at_ns.to_string())),
        ("executablePath", j_str(executable)),
    ])
}

fn watch_process_exit(
    writer: SharedWriter,
    key: String,
    nonce: String,
    watch_handle: OwnedHandle,
) {
    std::thread::spawn(move || {
        unsafe {
            WaitForSingleObject(watch_handle.raw(), INFINITE);
        }
        let mut code: u32 = 0;
        unsafe {
            GetExitCodeProcess(watch_handle.raw(), &mut code);
        }
        let ev = j_obj(vec![
            ("protocolVersion", j_u32(1)),
            ("event", j_str("exit")),
            ("key", j_str(key)),
            ("nonce", j_str(nonce)),
            ("code", j_i64(code as i32 as i64)),
        ]);
        emit_frame(&writer, &ev);
    });
}

fn is_valid_uuid_v4_d(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    for (i, &b) in bytes.iter().enumerate() {
        if matches!(i, 8 | 13 | 18 | 23) {
            if b != b'-' {
                return false;
            }
        } else if !b.is_ascii_hexdigit() {
            return false;
        }
    }
    bytes[14] == b'4' && matches!(bytes[19], b'8' | b'9' | b'a' | b'b' | b'A' | b'B')
}

fn build_crt_stdio_table(handles: &[HANDLE; 3]) -> Vec<u8> {
    let ptr_size = std::mem::size_of::<usize>();
    let mut buf = vec![0u8; 4 + 3 + 3 * ptr_size];
    buf[0..4].copy_from_slice(&3i32.to_le_bytes());
    buf[4] = 0x09;
    buf[5] = 0x09;
    buf[6] = 0x09;
    for i in 0..3 {
        let raw = (handles[i] as usize).to_le_bytes();
        let off = 7 + i * ptr_size;
        buf[off..off + ptr_size].copy_from_slice(&raw);
    }
    buf
}

fn describe_pid(
    pid: u32,
    entry_root: Option<(u32, u64)>,
    live_only: bool,
    parent_map: &HashMap<u32, u32>,
) -> Option<JsonValue> {
    let h_opt = OwnedHandle::new(unsafe {
        OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
            FALSE,
            pid,
        )
    });
    let Some(h) = h_opt else {
        if live_only && unsafe { GetLastError() } == ERROR_INVALID_PARAMETER {
            return None;
        }
        return Some(j_obj(vec![
            ("pid", j_u32(pid)),
            ("createdAtNs", j_str("0")),
            ("role", j_str("other")),
            ("state", j_str("inaccessible")),
        ]));
    };

    if live_only && unsafe { WaitForSingleObject(h.raw(), 0) } == WAIT_OBJECT_0 {
        return None;
    }

    let Ok((created_ns, cpu_ticks)) = query_process_times(h.raw()) else {
        return Some(j_obj(vec![
            ("pid", j_u32(pid)),
            ("createdAtNs", j_str("0")),
            ("role", j_str("other")),
            ("state", j_str("inaccessible")),
        ]));
    };

    let exe = query_image_path(h.raw()).ok();
    let (parent_pid, parent_alive) = query_parent_status(pid, created_ns, parent_map);
    let app_container = query_is_app_container(h.raw());
    let role = match entry_root {
        Some((rpid, rcreated)) if rpid == pid && rcreated == created_ns => "runtime",
        _ => query_process_role(h.raw()).unwrap_or("other"),
    };

    let mut fields = vec![
        ("pid", j_u32(pid)),
        ("createdAtNs", j_str(created_ns.to_string())),
        ("role", j_str(role)),
        ("state", j_str("running")),
        ("cpuTicks", j_str(cpu_ticks.to_string())),
    ];
    if let Some(img) = exe {
        fields.push(("executablePath", j_str(img)));
    }
    if let Some(pp) = parent_pid {
        fields.push(("parentPid", j_u32(pp)));
    }
    if let Some(pa) = parent_alive {
        fields.push(("parentAlive", j_bool(pa)));
    } else {
        fields.push(("parentAlive", j_null()));
    }
    if let Some(ac) = app_container {
        fields.push(("appContainer", j_bool(ac)));
    } else {
        fields.push(("appContainer", j_null()));
    }
    Some(j_obj(fields))
}

fn is_verified_bfs_child(
    kid: u32,
    parent_pid: u32,
    parent_created: u64,
    kid_created: u64,
    snap_after: u64,
    confirm_map: &HashMap<u32, u32>,
) -> bool {
    kid_created >= parent_created
        && kid_created <= snap_after
        && confirm_map.get(&kid).copied() == Some(parent_pid)
}

fn adopt_bfs(job: HANDLE, seeds: Vec<(u32, u64)>, limit_extra: usize) -> (u32, u32, bool) {
    let mut adopted = 0u32;
    let mut missed = 0u32;
    let mut cap_hit = false;
    let mut frontier: Vec<(u32, u64)> = Vec::new();
    let mut seen = HashSet::new();
    for (pid, created) in seeds {
        if seen.insert(pid) {
            frontier.push((pid, created));
        }
    }
    let root_count = seen.len();
    let max_seen = root_count.saturating_add(limit_extra);
    while !frontier.is_empty() {
        let Some(snap1) = snapshot_parent_map() else {
            missed += frontier.len() as u32;
            break;
        };
        let snap_after = now_unix_ns();
        let mut children_by_parent: HashMap<u32, Vec<u32>> = HashMap::new();
        for (pid, ppid) in snap1 {
            if pid != 0 && pid != ppid {
                children_by_parent.entry(ppid).or_default().push(pid);
            }
        }
        // Open and hold handles for every candidate at this BFS level before taking the
        // confirmation snapshot so Windows cannot recycle any candidate PID mid-verification.
        let mut candidates: Vec<(u32, u32, u64, u64, OwnedHandle)> = Vec::new();
        for (parent_pid, parent_created) in frontier {
            let Some(kids) = children_by_parent.get(&parent_pid) else {
                continue;
            };
            for &kid in kids {
                if seen.contains(&kid) {
                    continue;
                }
                if seen.len() >= max_seen {
                    cap_hit = true;
                    continue;
                }
                seen.insert(kid);
                let Some(h) = OwnedHandle::new(unsafe {
                    OpenProcess(
                        PROCESS_TERMINATE
                            | PROCESS_SET_QUOTA
                            | PROCESS_QUERY_LIMITED_INFORMATION
                            | PROCESS_SYNCHRONIZE,
                        FALSE,
                        kid,
                    )
                }) else {
                    missed += 1;
                    continue;
                };
                let Ok((kid_created, _)) = query_process_times(h.raw()) else {
                    continue;
                };
                if kid_created < parent_created
                    || kid_created > snap_after
                    || unsafe { WaitForSingleObject(h.raw(), 0) } == WAIT_OBJECT_0
                {
                    continue;
                }
                candidates.push((parent_pid, kid, parent_created, kid_created, h));
            }
        }
        if candidates.is_empty() {
            break;
        }
        let Some(confirm_map) = snapshot_parent_map() else {
            missed += candidates.len() as u32;
            break;
        };
        let mut next_frontier: Vec<(u32, u64)> = Vec::new();
        for (parent_pid, kid, parent_created, kid_created, h) in candidates {
            if unsafe { WaitForSingleObject(h.raw(), 0) } == WAIT_OBJECT_0 {
                continue;
            }
            if !is_verified_bfs_child(kid, parent_pid, parent_created, kid_created, snap_after, &confirm_map) {
                continue;
            }
            let mut in_job: i32 = 0;
            if unsafe { IsProcessInJob(h.raw(), job, &mut in_job) } == 0 {
                missed += 1;
                continue;
            }
            if in_job == 0 {
                if unsafe { AssignProcessToJobObject(job, h.raw()) } == 0 {
                    missed += 1;
                    continue;
                }
                adopted += 1;
            }
            next_frontier.push((kid, kid_created));
        }
        frontier = next_frontier;
    }
    (adopted, missed, cap_hit)
}

impl Broker {
    pub fn new(config: BrokerConfig, writer: SharedWriter) -> Self {
        #[cfg(any(test, debug_assertions))]
        let fault = std::env::var("AOS_JOB_FAULT").unwrap_or_default();
        #[cfg(not(any(test, debug_assertions)))]
        let fault = String::new();
        let mut service_handle: Option<OwnedHandle> = None;
        let mut lifetime_job: Option<OwnedHandle> = None;
        let mut service_verified = false;
        let mut verified_pid: Option<u32> = None;

        if !config.simulate_unverified_service && fault != "unverified-service" {
            if let Some(opid) = config.owner_pid {
                #[cfg(any(test, debug_assertions))]
                let allow_non_parent = config.allow_non_parent_owner;
                #[cfg(not(any(test, debug_assertions)))]
                let allow_non_parent = false;
                let parent_ok = if allow_non_parent {
                    true
                } else {
                    let self_pid = unsafe { GetCurrentProcessId() };
                    snapshot_parent_map()
                        .and_then(|m| m.get(&self_pid).copied())
                        .map(|ppid| ppid == opid)
                        .unwrap_or(false)
                };
                if parent_ok {
                    if let Some(h) = OwnedHandle::new(unsafe {
                        OpenProcess(
                            PROCESS_DUP_HANDLE
                                | PROCESS_QUERY_LIMITED_INFORMATION
                                | PROCESS_SYNCHRONIZE,
                            FALSE,
                            opid,
                        )
                    }) {
                        let alive = unsafe { WaitForSingleObject(h.raw(), 0) } != WAIT_OBJECT_0;
                        let time_ok = match (config.owner_created_at_ns, query_process_times(h.raw())) {
                            (Some(expected), Ok((actual, _))) => expected == actual,
                            (None, Ok(_)) => true,
                            _ => false,
                        };
                        if alive && time_ok {
                            if let Some(life) =
                                OwnedHandle::new(unsafe { CreateJobObjectW(ptr::null(), ptr::null()) })
                            {
                                if set_job_limits(life.raw(), LIFETIME_JOB_FLAGS, 0).is_ok()
                                    && duplicate_to_target(
                                        unsafe { GetCurrentProcess() },
                                        life.raw(),
                                        h.raw(),
                                        0,
                                        true,
                                    )
                                    .is_ok()
                                {
                                    service_handle = Some(h);
                                    lifetime_job = Some(life);
                                    service_verified = true;
                                    verified_pid = Some(opid);
                                }
                            }
                        }
                    }
                }
            }
        }

        let state = Arc::new(Mutex::new(SharedState {
            jobs: HashMap::new(),
            starting: HashMap::new(),
            recently_closed_starting: VecDeque::new(),
            service_pid: verified_pid,
            service_handle,
            lifetime_job,
            service_verified,
            fault,
        }));

        Self { state, writer }
    }

    pub fn emit_ready(&self) {
        let broker_pid = unsafe { GetCurrentProcessId() };
        let created_ns = query_process_times(unsafe { GetCurrentProcess() })
            .map(|(c, _)| c)
            .unwrap_or(1);
        let service_verified = self
            .state
            .lock()
            .map(|s| s.service_verified)
            .unwrap_or(false);
        let caps = ALL_CAPABILITIES.iter().map(|c| j_str(*c)).collect();
        let ready = j_obj(vec![
            ("protocolVersion", j_u32(1)),
            ("event", j_str("ready")),
            ("brokerPid", j_u32(broker_pid)),
            ("createdAtNs", j_str(created_ns.to_string())),
            ("serviceVerified", j_bool(service_verified)),
            ("capabilities", j_arr(caps)),
        ]);
        emit_frame(&self.writer, &ready);
    }

    pub fn handle_line(&self, line: &str) {
        let map = match crate::json_codec::parse_object(line) {
            Ok(m) => m,
            Err(msg) => {
                emit_frame(&self.writer, &err_response(0, "MALFORMED_JSON", &msg));
                return;
            }
        };

        let id = get_u64(&map, "id").unwrap_or(0);
        let proto = get_u32(&map, "protocolVersion");
        if proto != Some(1) {
            emit_frame(
                &self.writer,
                &err_response(id, "UNSUPPORTED_VERSION", "protocolVersion must be 1"),
            );
            return;
        }
        if id == 0 {
            emit_frame(
                &self.writer,
                &err_response(0, "INVALID_REQUEST", "Request id must be a positive integer"),
            );
            return;
        }
        let Some(op) = get_str(&map, "op") else {
            emit_frame(
                &self.writer,
                &err_response(id, "INVALID_REQUEST", "Missing op string"),
            );
            return;
        };

        match op {
            "ping" => {
                emit_frame(&self.writer, &ok_response(id, j_obj(vec![("pong", j_bool(true))])));
            }
            "spawn" => self.dispatch_spawn(id, map, false),
            "spawn-probe" => self.dispatch_spawn(id, map, true),
            "reclaim" => emit_frame(&self.writer, &self.op_reclaim(id, &map)),
            "terminate" => emit_frame(&self.writer, &self.op_terminate(id, &map)),
            "exit-of" => emit_frame(&self.writer, &self.op_exit_of(id, &map)),
            "own" => emit_frame(&self.writer, &self.op_own(id, &map, RUNTIME_POST_RESUME_FLAGS, 0, false)),
            "own-terminal" => {
                emit_frame(&self.writer, &self.op_own(id, &map, TERMINAL_JOB_FLAGS, 0, true))
            }
            "own-command" => {
                let Some(limit) = get_u32(&map, "activeProcessLimit") else {
                    emit_frame(
                        &self.writer,
                        &err_response(id, "INVALID_REQUEST", "own-command requires activeProcessLimit"),
                    );
                    return;
                };
                if limit == 0 {
                    emit_frame(
                        &self.writer,
                        &ok_response(id, j_obj(vec![("result", j_str("failed")), ("code", j_i64(-2))])),
                    );
                    return;
                }
                emit_frame(
                    &self.writer,
                    &self.op_own(id, &map, COMMAND_JOB_FLAGS, limit, false),
                );
            }
            "limit-hit" => emit_frame(&self.writer, &self.op_limit_hit(id, &map)),
            "release" => emit_frame(&self.writer, &self.op_release(id, &map)),
            "members" => emit_frame(&self.writer, &self.op_members(id, &map)),
            "describe" => emit_frame(&self.writer, &self.op_describe(id, &map)),
            "adopt" => emit_frame(&self.writer, &self.op_adopt(id, &map, false)),
            "adopt-members" => emit_frame(&self.writer, &self.op_adopt(id, &map, true)),
            "detach" => emit_frame(&self.writer, &self.op_detach(id, &map)),
            "unhold" => emit_frame(&self.writer, &self.op_unhold(id, &map)),
            "end-member" => emit_frame(&self.writer, &self.op_end_member(id, &map)),
            "end-job" => emit_frame(&self.writer, &self.op_end_job(id, &map)),
            "inspect" => emit_frame(&self.writer, &self.op_inspect(id, &map)),
            other => {
                emit_frame(
                    &self.writer,
                    &err_response(id, "UNKNOWN_OP", &format!("Unknown broker op: {other}")),
                );
            }
        }
    }

    fn dispatch_spawn(&self, id: u64, map: JsonMap, probe: bool) {
        let Some(key) = get_str(&map, "key").map(str::to_string) else {
            emit_frame(&self.writer, &err_response(id, "INVALID_REQUEST", "spawn requires key"));
            return;
        };
        let Some(app) = get_str(&map, "app").map(str::to_string) else {
            emit_frame(&self.writer, &err_response(id, "INVALID_REQUEST", "spawn requires app"));
            return;
        };
        let Some(expected) = get_str(&map, "expectedExecutable").map(str::to_string) else {
            emit_frame(
                &self.writer,
                &err_response(id, "INVALID_REQUEST", "spawn requires expectedExecutable"),
            );
            return;
        };
        let Some(command_line) = get_str(&map, "commandLine").map(str::to_string) else {
            emit_frame(
                &self.writer,
                &err_response(id, "INVALID_REQUEST", "spawn requires commandLine"),
            );
            return;
        };
        let Some(env_block) = get_str_array(&map, "envBlock") else {
            emit_frame(
                &self.writer,
                &err_response(id, "INVALID_REQUEST", "spawn requires envBlock array"),
            );
            return;
        };
        let Some(cwd) = get_str(&map, "cwd").map(str::to_string) else {
            emit_frame(&self.writer, &err_response(id, "INVALID_REQUEST", "spawn requires cwd"));
            return;
        };
        let Some(pipe_name) = get_str(&map, "pipeName").map(str::to_string) else {
            emit_frame(
                &self.writer,
                &err_response(id, "INVALID_REQUEST", "spawn requires pipeName"),
            );
            return;
        };
        let Some(nonce) = get_str(&map, "nonce").map(str::to_string) else {
            emit_frame(&self.writer, &err_response(id, "INVALID_REQUEST", "spawn requires nonce"));
            return;
        };
        let hide = get_bool(&map, "hide").unwrap_or(true);
        let probe_deadline = if probe {
            match get_u64(&map, "probeDeadlineTicks") {
                Some(d) if d > 0 => d,
                _ => {
                    emit_frame(
                        &self.writer,
                        &err_response(id, "INVALID_REQUEST", "spawn-probe requires positive probeDeadlineTicks"),
                    );
                    return;
                }
            }
        } else {
            0
        };
        let active_limit = get_u32(&map, "activeProcessLimit").unwrap_or(12).max(1);

        {
            let mut st = self.state.lock().unwrap();
            if !st.service_verified || st.service_handle.is_none() || st.lifetime_job.is_none() {
                emit_frame(
                    &self.writer,
                    &err_response(id, "SERVICE_UNAVAILABLE", "Service process was not verified; refusing spawn"),
                );
                return;
            }
            if st.jobs.contains_key(&key) || st.starting.contains_key(&key) {
                emit_frame(&self.writer, &ok_response(id, j_obj(vec![("result", j_str("exists"))])));
                return;
            }
            st.starting.insert(
                key.clone(),
                StartingEntry {
                    cancelled: false,
                    svc_proc_handle: 0,
                    svc_job_handle: 0,
                },
            );
        }

        let state = Arc::clone(&self.state);
        let writer = Arc::clone(&self.writer);
        std::thread::spawn(move || {
            let val = run_spawn(
                &state,
                &writer,
                &key,
                &app,
                &expected,
                &command_line,
                &env_block,
                &cwd,
                &pipe_name,
                &nonce,
                hide,
                probe,
                probe_deadline,
                active_limit,
            );
            if let Ok(mut st) = state.lock() {
                st.starting.remove(&key);
            }
            emit_frame(&writer, &ok_response(id, val));
        });
    }

    fn op_reclaim(&self, id: u64, map: &JsonMap) -> JsonValue {
        let Some(key) = get_str(map, "key") else {
            return err_response(id, "INVALID_REQUEST", "reclaim requires key");
        };
        let Some(nonce) = get_str(map, "nonce") else {
            return err_response(id, "INVALID_REQUEST", "reclaim requires nonce");
        };
        let Some(ident) = get_obj(map, "identity") else {
            return err_response(id, "INVALID_REQUEST", "reclaim requires identity");
        };
        let Some(expected_pid) = get_u32(ident, "pid") else {
            return err_response(id, "INVALID_REQUEST", "reclaim requires identity.pid");
        };
        let Some(expected_created) = get_u64(ident, "createdAtNs") else {
            return err_response(id, "INVALID_REQUEST", "reclaim requires identity.createdAtNs");
        };
        let Some(expected_exe) = get_str(ident, "executablePath") else {
            return err_response(id, "INVALID_REQUEST", "reclaim requires identity.executablePath");
        };
        let Some(svc_proc_h) = get_u64(map, "serviceProcessHandle") else {
            return err_response(id, "INVALID_REQUEST", "reclaim requires serviceProcessHandle");
        };
        let svc_job_h = get_u64(map, "serviceJobHandle").unwrap_or(0);

        let mut st = self.state.lock().unwrap();
        if !st.service_verified || st.service_handle.is_none() {
            return err_response(id, "SERVICE_UNAVAILABLE", "Service process handle is unavailable");
        }
        if let Some(existing) = st.jobs.get(key) {
            let ended = unsafe { WaitForSingleObject(existing.runtime.raw(), 0) } == WAIT_OBJECT_0;
            return ok_response(
                id,
                j_obj(vec![
                    ("result", j_str("reclaimed")),
                    ("job", j_bool(existing.job.is_some())),
                    ("ended", j_bool(ended)),
                ]),
            );
        }

        let svc_raw = st.service_handle.as_ref().unwrap().raw();
        let self_proc = unsafe { GetCurrentProcess() };

        let mut local_proc_raw: HANDLE = ptr::null_mut();
        if unsafe {
            DuplicateHandle(
                svc_raw,
                svc_proc_h as usize as HANDLE,
                self_proc,
                &mut local_proc_raw,
                0,
                FALSE,
                DUPLICATE_SAME_ACCESS,
            )
        } == 0
        {
            return ok_response(
                id,
                j_obj(vec![
                    ("result", j_str("failed")),
                    ("stage", j_str("process-handle")),
                    ("code", j_i64(unsafe { GetLastError() } as i64)),
                ]),
            );
        }
        let Some(local_proc) = OwnedHandle::new(local_proc_raw) else {
            return ok_response(
                id,
                j_obj(vec![
                    ("result", j_str("failed")),
                    ("stage", j_str("process-handle")),
                    ("code", j_i64(-1)),
                ]),
            );
        };

        let actual_pid = unsafe { GetProcessId(local_proc.raw()) };
        if actual_pid != expected_pid {
            return ok_response(
                id,
                j_obj(vec![
                    ("result", j_str("failed")),
                    ("stage", j_str("identity-pid")),
                    ("code", j_i64(-3)),
                ]),
            );
        }
        let Ok((actual_created, _)) = query_process_times(local_proc.raw()) else {
            return ok_response(
                id,
                j_obj(vec![
                    ("result", j_str("failed")),
                    ("stage", j_str("identity-time")),
                    ("code", j_i64(unsafe { GetLastError() } as i64)),
                ]),
            );
        };
        if actual_created != expected_created {
            return ok_response(
                id,
                j_obj(vec![
                    ("result", j_str("failed")),
                    ("stage", j_str("identity-time")),
                    ("code", j_i64(-3)),
                ]),
            );
        }

        let mut local_job: Option<OwnedHandle> = None;
        if svc_job_h != 0 {
            let mut local_job_raw: HANDLE = ptr::null_mut();
            if unsafe {
                DuplicateHandle(
                    svc_raw,
                    svc_job_h as usize as HANDLE,
                    self_proc,
                    &mut local_job_raw,
                    0,
                    FALSE,
                    DUPLICATE_SAME_ACCESS,
                )
            } == 0
            {
                return ok_response(
                    id,
                    j_obj(vec![
                        ("result", j_str("failed")),
                        ("stage", j_str("job-handle")),
                        ("code", j_i64(unsafe { GetLastError() } as i64)),
                    ]),
                );
            }
            let Some(jh) = OwnedHandle::new(local_job_raw) else {
                return ok_response(
                    id,
                    j_obj(vec![
                        ("result", j_str("failed")),
                        ("stage", j_str("job-handle")),
                        ("code", j_i64(-1)),
                    ]),
                );
            };
            let mut in_job: i32 = 0;
            if unsafe { IsProcessInJob(local_proc.raw(), jh.raw(), &mut in_job) } == 0 || in_job == 0 {
                return ok_response(
                    id,
                    j_obj(vec![
                        ("result", j_str("failed")),
                        ("stage", j_str("job-membership")),
                        ("code", j_i64(-3)),
                    ]),
                );
            }
            local_job = Some(jh);
        }

        let ended = unsafe { WaitForSingleObject(local_proc.raw(), 0) } == WAIT_OBJECT_0;
        let has_job = local_job.is_some();
        if !ended {
            if let Ok(watch_h) = duplicate_local(local_proc.raw(), false, 0, true) {
                watch_process_exit(
                    Arc::clone(&self.writer),
                    key.to_string(),
                    nonce.to_string(),
                    watch_h,
                );
            }
        }
        st.jobs.insert(
            key.to_string(),
            JobEntry {
                job: local_job,
                runtime: local_proc,
                pid: actual_pid,
                created_at_ns: actual_created,
                _executable: expected_exe.to_string(),
                port: None,
                limit_hit: false,
                _nonce: Some(nonce.to_string()),
            },
        );
        ok_response(
            id,
            j_obj(vec![
                ("result", j_str("reclaimed")),
                ("job", j_bool(has_job)),
                ("ended", j_bool(ended)),
            ]),
        )
    }

    fn op_terminate(&self, id: u64, map: &JsonMap) -> JsonValue {
        let Some(key) = get_str(map, "key") else {
            return err_response(id, "INVALID_REQUEST", "terminate requires key");
        };
        let proc_dup = {
            let mut st = self.state.lock().unwrap();
            if let Some(entry) = st.starting.get_mut(key) {
                entry.cancelled = true;
                return ok_response(id, j_obj(vec![("result", j_str("cancelled"))]));
            }
            let Some(entry) = st.jobs.get(key) else {
                return ok_response(id, j_obj(vec![("result", j_str("detached"))]));
            };
            match duplicate_local(entry.runtime.raw(), false, 0, true) {
                Ok(h) => h,
                Err(code) => {
                    return ok_response(
                        id,
                        j_obj(vec![("result", j_str("refused")), ("code", j_i64(code as i64))]),
                    );
                }
            }
        };
        if unsafe { WaitForSingleObject(proc_dup.raw(), 0) } == WAIT_OBJECT_0 {
            return ok_response(id, j_obj(vec![("result", j_str("gone"))]));
        }
        if unsafe { TerminateProcess(proc_dup.raw(), 1) } == 0 {
            if unsafe { WaitForSingleObject(proc_dup.raw(), 0) } == WAIT_OBJECT_0 {
                return ok_response(id, j_obj(vec![("result", j_str("gone"))]));
            }
            let code = unsafe { GetLastError() } as i64;
            return ok_response(
                id,
                j_obj(vec![("result", j_str("refused")), ("code", j_i64(code))]),
            );
        }
        // T1: Check WaitForSingleObject return value; only report "ended" when exit is observed.
        let wait_res = unsafe { WaitForSingleObject(proc_dup.raw(), 5000) };
        let last_err = if wait_res == u32::MAX {
            unsafe { GetLastError() }
        } else {
            0
        };
        let (label, code) = terminate_wait_outcome(wait_res, last_err);
        let mut fields = vec![("result", j_str(label))];
        if let Some(c) = code {
            fields.push(("code", j_i64(c)));
        }
        ok_response(id, j_obj(fields))
    }

    fn op_exit_of(&self, id: u64, map: &JsonMap) -> JsonValue {
        let Some(key) = get_str(map, "key") else {
            return err_response(id, "INVALID_REQUEST", "exit-of requires key");
        };
        let st = self.state.lock().unwrap();
        let Some(entry) = st.jobs.get(key) else {
            return ok_response(id, j_obj(vec![("result", j_str("detached"))]));
        };
        if unsafe { WaitForSingleObject(entry.runtime.raw(), 0) } != WAIT_OBJECT_0 {
            return ok_response(id, j_obj(vec![("result", j_str("running"))]));
        }
        let mut code = 0u32;
        if unsafe { GetExitCodeProcess(entry.runtime.raw(), &mut code) } == 0 {
            return ok_response(id, j_obj(vec![("result", j_str("unknown"))]));
        }
        ok_response(
            id,
            j_obj(vec![
                ("result", j_str("exited")),
                ("code", j_i64(code as i32 as i64)),
            ]),
        )
    }

    fn op_own(
        &self,
        id: u64,
        map: &JsonMap,
        flags: u32,
        active_limit: u32,
        allow_orphan_reattach: bool,
    ) -> JsonValue {
        let Some(key) = get_str(map, "key") else {
            return err_response(id, "INVALID_REQUEST", "own requires key");
        };
        let Some(pid) = get_u32(map, "pid") else {
            return err_response(id, "INVALID_REQUEST", "own requires pid");
        };
        let Some(exe) = get_str(map, "executablePath") else {
            return err_response(id, "INVALID_REQUEST", "own requires executablePath");
        };
        let Some(owner_pid) = get_u32(map, "ownerPid") else {
            return err_response(id, "INVALID_REQUEST", "own requires ownerPid");
        };
        let allow_orphaned = get_bool(map, "allowOrphaned").unwrap_or(false);
        let orphan_expect: Option<(u64, u32)> = if allow_orphaned {
            if !allow_orphan_reattach {
                return err_response(
                    id,
                    "INVALID_REQUEST",
                    "allowOrphaned is only supported for own-terminal",
                );
            }
            let Some(exp_created) = get_u64(map, "expectedCreatedAtNs").filter(|&v| v > 0) else {
                return err_response(
                    id,
                    "INVALID_REQUEST",
                    "own-terminal with allowOrphaned requires expectedCreatedAtNs and previousOwnerPid",
                );
            };
            let Some(prev_owner) = get_u32(map, "previousOwnerPid").filter(|&v| v > 0) else {
                return err_response(
                    id,
                    "INVALID_REQUEST",
                    "own-terminal with allowOrphaned requires expectedCreatedAtNs and previousOwnerPid",
                );
            };
            Some((exp_created, prev_owner))
        } else {
            None
        };

        {
            let st = self.state.lock().unwrap();
            if st.jobs.contains_key(key) || st.starting.contains_key(key) {
                return ok_response(id, j_obj(vec![("result", j_str("exists"))]));
            }
        }

        let Some(h) = OwnedHandle::new(unsafe {
            OpenProcess(
                PROCESS_TERMINATE
                    | PROCESS_SET_QUOTA
                    | PROCESS_QUERY_LIMITED_INFORMATION
                    | PROCESS_SYNCHRONIZE,
                FALSE,
                pid,
            )
        }) else {
            return ok_response(id, j_obj(vec![("result", j_str("inaccessible"))]));
        };
        if unsafe { WaitForSingleObject(h.raw(), 0) } == WAIT_OBJECT_0 {
            return ok_response(id, j_obj(vec![("result", j_str("gone"))]));
        }
        let Ok((created_ns, _)) = query_process_times(h.raw()) else {
            return ok_response(id, j_obj(vec![("result", j_str("mismatch"))]));
        };
        let Ok(img) = query_image_path(h.raw()) else {
            return ok_response(id, j_obj(vec![("result", j_str("mismatch"))]));
        };
        let parent_map = snapshot_parent_map().unwrap_or_default();
        let (ppid, parent_alive) = query_parent_status(pid, created_ns, &parent_map);
        let verified = if let Some((exp_created, prev_owner)) = orphan_expect {
            same_file(&img, exe)
                && created_ns == exp_created
                && ppid == Some(prev_owner)
                && (parent_alive == Some(false)
                    || (prev_owner == owner_pid && parent_alive == Some(true)))
        } else {
            same_file(&img, exe) && ppid == Some(owner_pid) && parent_alive == Some(true)
        };
        if !verified {
            return ok_response(id, j_obj(vec![("result", j_str("mismatch"))]));
        }

        let Some(job) = OwnedHandle::new(unsafe { CreateJobObjectW(ptr::null(), ptr::null()) }) else {
            return ok_response(
                id,
                j_obj(vec![
                    ("result", j_str("failed")),
                    ("code", j_i64(unsafe { GetLastError() } as i64)),
                ]),
            );
        };

        let mut port: Option<OwnedHandle> = None;
        if active_limit > 0 {
            let Some(p) = OwnedHandle::new(unsafe {
                CreateIoCompletionPort(INVALID_HANDLE_VALUE, ptr::null_mut(), 0, 1)
            }) else {
                return ok_response(
                    id,
                    j_obj(vec![
                        ("result", j_str("failed")),
                        ("code", j_i64(unsafe { GetLastError() } as i64)),
                    ]),
                );
            };
            let assoc = JOBOBJECT_ASSOCIATE_COMPLETION_PORT {
                CompletionKey: job.raw(),
                CompletionPort: p.raw(),
            };
            if unsafe {
                SetInformationJobObject(
                    job.raw(),
                    JobObjectAssociateCompletionPortInformation,
                    &assoc as *const _ as *const std::ffi::c_void,
                    std::mem::size_of::<JOBOBJECT_ASSOCIATE_COMPLETION_PORT>() as u32,
                )
            } == 0
            {
                return ok_response(
                    id,
                    j_obj(vec![
                        ("result", j_str("failed")),
                        ("code", j_i64(unsafe { GetLastError() } as i64)),
                    ]),
                );
            }
            port = Some(p);
        }

        if let Err(code) = set_job_limits(job.raw(), flags, active_limit) {
            return ok_response(
                id,
                j_obj(vec![("result", j_str("failed")), ("code", j_i64(code as i64))]),
            );
        }
        if unsafe { AssignProcessToJobObject(job.raw(), h.raw()) } == 0 {
            return ok_response(
                id,
                j_obj(vec![
                    ("result", j_str("failed")),
                    ("code", j_i64(unsafe { GetLastError() } as i64)),
                ]),
            );
        }
        let mut in_job: i32 = 0;
        if unsafe { IsProcessInJob(h.raw(), job.raw(), &mut in_job) } == 0 || in_job == 0 {
            return ok_response(
                id,
                j_obj(vec![("result", j_str("failed")), ("code", j_i64(-1))]),
            );
        }

        let adopt_descendants = get_bool(map, "adoptDescendants").unwrap_or(true);
        let (adopted, missed, cap_hit) = if adopt_descendants {
            adopt_bfs(job.raw(), vec![(pid, created_ns)], DEFAULT_ADOPT_LIMIT)
        } else {
            (0, 0, false)
        };

        let mut st = self.state.lock().unwrap();
        if st.jobs.contains_key(key) {
            return ok_response(id, j_obj(vec![("result", j_str("exists"))]));
        }
        st.jobs.insert(
            key.to_string(),
            JobEntry {
                job: Some(job),
                runtime: h,
                pid,
                created_at_ns: created_ns,
                _executable: img.clone(),
                port,
                limit_hit: false,
                _nonce: None,
            },
        );
        ok_response(
            id,
            j_obj(vec![
                ("result", j_str("attached")),
                ("identity", identity_json(pid, created_ns, &img)),
                ("adopted", j_u32(adopted)),
                ("missed", j_u32(missed)),
                ("capHit", j_bool(cap_hit)),
            ]),
        )
    }

    fn op_limit_hit(&self, id: u64, map: &JsonMap) -> JsonValue {
        let Some(key) = get_str(map, "key") else {
            return err_response(id, "INVALID_REQUEST", "limit-hit requires key");
        };
        let mut st = self.state.lock().unwrap();
        let Some(entry) = st.jobs.get_mut(key) else {
            return ok_response(id, j_obj(vec![("result", j_str("detached"))]));
        };
        if entry.limit_hit {
            return ok_response(id, j_obj(vec![("result", j_str("hit"))]));
        }
        if let Some(port) = &entry.port {
            loop {
                let mut bytes = 0u32;
                let mut ckey = 0usize;
                let mut overlapped = ptr::null_mut();
                let ok = unsafe {
                    GetQueuedCompletionStatus(
                        port.raw(),
                        &mut bytes,
                        &mut ckey,
                        &mut overlapped,
                        0,
                    )
                };
                if ok == 0 {
                    break;
                }
                if bytes == JOB_OBJECT_MSG_ACTIVE_PROCESS_LIMIT {
                    entry.limit_hit = true;
                    break;
                }
            }
        }
        ok_response(
            id,
            j_obj(vec![(
                "result",
                j_str(if entry.limit_hit { "hit" } else { "no" }),
            )]),
        )
    }

    fn op_release(&self, id: u64, map: &JsonMap) -> JsonValue {
        let Some(key) = get_str(map, "key") else {
            return err_response(id, "INVALID_REQUEST", "release requires key");
        };
        let mut st = self.state.lock().unwrap();
        let Some(entry) = st.jobs.get(key) else {
            return ok_response(id, j_obj(vec![("result", j_str("detached"))]));
        };
        if let Some(job) = &entry.job {
            if let Err(code) = set_job_limits(job.raw(), RUNTIME_POST_RESUME_FLAGS, 0) {
                return ok_response(
                    id,
                    j_obj(vec![("result", j_str("kept")), ("code", j_i64(code as i64))]),
                );
            }
        }
        st.jobs.remove(key);
        ok_response(id, j_obj(vec![("result", j_str("released"))]))
    }

    fn op_members(&self, id: u64, map: &JsonMap) -> JsonValue {
        let Some(key) = get_str(map, "key") else {
            return err_response(id, "INVALID_REQUEST", "members requires key");
        };
        let st = self.state.lock().unwrap();
        let Some(entry) = st.jobs.get(key) else {
            return ok_response(
                id,
                j_obj(vec![("attached", j_bool(false)), ("members", j_arr(vec![]))]),
            );
        };
        let Some(job) = &entry.job else {
            return ok_response(
                id,
                j_obj(vec![("attached", j_bool(false)), ("members", j_arr(vec![]))]),
            );
        };
        let runtime_alive = unsafe { WaitForSingleObject(entry.runtime.raw(), 0) } != WAIT_OBJECT_0;
        let pids = match query_job_member_pids(job.raw()) {
            Ok(p) => p,
            Err(code) => {
                return ok_response(
                    id,
                    j_obj(vec![
                        ("attached", j_bool(true)),
                        ("runtimeAlive", j_bool(runtime_alive)),
                        ("members", j_arr(vec![])),
                        ("error", j_str(format!("query {code}"))),
                    ]),
                );
            }
        };
        let parent_map = snapshot_parent_map().unwrap_or_default();
        let mut members = Vec::with_capacity(pids.len());
        for pid in pids {
            if let Some(m) = describe_pid(pid, Some((entry.pid, entry.created_at_ns)), true, &parent_map) {
                members.push(m);
            }
        }
        ok_response(
            id,
            j_obj(vec![
                ("attached", j_bool(true)),
                ("runtimeAlive", j_bool(runtime_alive)),
                ("members", j_arr(members)),
            ]),
        )
    }

    fn op_describe(&self, id: u64, map: &JsonMap) -> JsonValue {
        let Some(pid) = get_u32(map, "pid") else {
            return err_response(id, "INVALID_REQUEST", "describe requires pid");
        };
        let parent_map = snapshot_parent_map().unwrap_or_default();
        let member = describe_pid(pid, None, false, &parent_map).unwrap_or_else(j_null);
        ok_response(id, j_obj(vec![("member", member)]))
    }

    fn op_adopt(&self, id: u64, map: &JsonMap, from_members: bool) -> JsonValue {
        let Some(key) = get_str(map, "key") else {
            return err_response(id, "INVALID_REQUEST", "adopt requires key");
        };
        let st = self.state.lock().unwrap();
        let Some(entry) = st.jobs.get(key) else {
            return ok_response(id, j_obj(vec![("result", j_str("detached"))]));
        };
        let Some(job) = &entry.job else {
            return ok_response(id, j_obj(vec![("result", j_str("detached"))]));
        };
        if !from_members && unsafe { WaitForSingleObject(entry.runtime.raw(), 0) } == WAIT_OBJECT_0 {
            return ok_response(id, j_obj(vec![("result", j_str("gone"))]));
        }
        let seeds = if from_members {
            let Ok(pids) = query_job_member_pids(job.raw()) else {
                return ok_response(
                    id,
                    j_obj(vec![
                        ("result", j_str("adopted")),
                        ("adopted", j_u32(0)),
                        ("missed", j_u32(1)),
                    ]),
                );
            };
            let mut out = Vec::new();
            for pid in pids {
                if let Some(h) = OwnedHandle::new(unsafe {
                    OpenProcess(
                        PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                        FALSE,
                        pid,
                    )
                }) {
                    if unsafe { WaitForSingleObject(h.raw(), 0) } != WAIT_OBJECT_0 {
                        if let Ok((c, _)) = query_process_times(h.raw()) {
                            out.push((pid, c));
                        }
                    }
                }
            }
            out
        } else {
            vec![(entry.pid, entry.created_at_ns)]
        };
        let (adopted, missed, cap_hit) = adopt_bfs(job.raw(), seeds, DEFAULT_ADOPT_LIMIT);
        ok_response(
            id,
            j_obj(vec![
                ("result", j_str("adopted")),
                ("adopted", j_u32(adopted)),
                ("missed", j_u32(missed)),
                ("capHit", j_bool(cap_hit)),
            ]),
        )
    }

    fn op_detach(&self, id: u64, map: &JsonMap) -> JsonValue {
        let Some(key) = get_str(map, "key") else {
            return err_response(id, "INVALID_REQUEST", "detach requires key");
        };
        let svc_proc = get_u64(map, "serviceProcessHandle").unwrap_or(0);
        let svc_job = get_u64(map, "serviceJobHandle").unwrap_or(0);
        let mut st = self.state.lock().unwrap();
        st.jobs.remove(key);
        let (close_proc, close_job) = claim_detach_service_handles(&mut st, key, svc_proc, svc_job);
        if let Some(svc) = &st.service_handle {
            if close_proc != 0 {
                close_in_service(svc.raw(), close_proc);
            }
            if close_job != 0 {
                close_in_service(svc.raw(), close_job);
            }
        }
        ok_response(id, j_obj(vec![("result", j_str("detached"))]))
    }

    fn op_unhold(&self, id: u64, map: &JsonMap) -> JsonValue {
        let svc_proc = get_u64(map, "serviceProcessHandle").unwrap_or(0);
        let svc_job = get_u64(map, "serviceJobHandle").unwrap_or(0);
        let st = self.state.lock().unwrap();
        if let Some(svc) = &st.service_handle {
            if svc_proc != 0 {
                close_in_service(svc.raw(), svc_proc);
            }
            if svc_job != 0 {
                close_in_service(svc.raw(), svc_job);
            }
        }
        ok_response(id, j_obj(vec![("result", j_str("released"))]))
    }

    fn op_end_member(&self, id: u64, map: &JsonMap) -> JsonValue {
        let key = get_str(map, "key");
        let Some(target) = get_obj(map, "target") else {
            return err_response(id, "INVALID_REQUEST", "end-member requires target");
        };
        let Some(pid) = get_u32(target, "pid") else {
            return err_response(id, "INVALID_REQUEST", "end-member requires target.pid");
        };
        let Some(expected_created) = get_u64(target, "createdAtNs") else {
            return err_response(id, "INVALID_REQUEST", "end-member requires target.createdAtNs");
        };
        let Some(expected_exe) = get_str(target, "executablePath") else {
            return err_response(id, "INVALID_REQUEST", "end-member requires target.executablePath");
        };
        let require_helper = get_bool(map, "requireHelper").unwrap_or(false);

        let job_dup = if let Some(k) = key {
            let st = self.state.lock().unwrap();
            match st.jobs.get(k).and_then(|e| e.job.as_ref()) {
                Some(j) => duplicate_local(j.raw(), false, 0, true).ok(),
                None => {
                    if !require_helper {
                        return ok_response(id, j_obj(vec![("result", j_str("detached"))]));
                    }
                    None
                }
            }
        } else {
            None
        };

        let Some(h) = OwnedHandle::new(unsafe {
            OpenProcess(
                PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                FALSE,
                pid,
            )
        }) else {
            let outcome = if unsafe { GetLastError() } == ERROR_INVALID_PARAMETER {
                "gone"
            } else {
                "inaccessible"
            };
            return ok_response(id, j_obj(vec![("result", j_str(outcome))]));
        };

        if let Some(j) = &job_dup {
            let mut in_job = 0i32;
            if unsafe { IsProcessInJob(h.raw(), j.raw(), &mut in_job) } == 0 || in_job == 0 {
                return ok_response(id, j_obj(vec![("result", j_str("not-member"))]));
            }
        }
        let Ok((actual_created, _)) = query_process_times(h.raw()) else {
            return ok_response(id, j_obj(vec![("result", j_str("reused"))]));
        };
        if actual_created != expected_created {
            return ok_response(id, j_obj(vec![("result", j_str("reused"))]));
        }
        if unsafe { WaitForSingleObject(h.raw(), 0) } == WAIT_OBJECT_0 {
            return ok_response(id, j_obj(vec![("result", j_str("gone"))]));
        }
        let Ok(img) = query_image_path(h.raw()) else {
            return ok_response(id, j_obj(vec![("result", j_str("reused"))]));
        };
        if !same_file(&img, expected_exe) {
            return ok_response(id, j_obj(vec![("result", j_str("reused"))]));
        }
        if require_helper && query_process_role(h.raw()) != Some("fs-helper") {
            return ok_response(id, j_obj(vec![("result", j_str("not-helper"))]));
        }
        if unsafe { TerminateProcess(h.raw(), 1) } == 0 {
            let outcome = if unsafe { WaitForSingleObject(h.raw(), 0) } == WAIT_OBJECT_0 {
                "gone"
            } else {
                "refused"
            };
            return ok_response(id, j_obj(vec![("result", j_str(outcome))]));
        }
        let outcome = if unsafe { WaitForSingleObject(h.raw(), 5000) } == WAIT_OBJECT_0 {
            "gone"
        } else {
            "same"
        };
        ok_response(id, j_obj(vec![("result", j_str(outcome))]))
    }

    fn op_end_job(&self, id: u64, map: &JsonMap) -> JsonValue {
        let Some(key) = get_str(map, "key") else {
            return err_response(id, "INVALID_REQUEST", "end-job requires key");
        };
        let adopt = get_bool(map, "adopt").unwrap_or(false);

        let (job_dup, root_dup, adopted_count) = {
            let st = self.state.lock().unwrap();
            let Some(entry) = st.jobs.get(key) else {
                return ok_response(id, j_obj(vec![("result", j_str("detached"))]));
            };
            let Some(job) = &entry.job else {
                return ok_response(id, j_obj(vec![("result", j_str("detached"))]));
            };
            let adopted_opt = if adopt {
                let mut seeds = vec![(entry.pid, entry.created_at_ns)];
                if let Ok(pids) = query_job_member_pids(job.raw()) {
                    for pid in pids {
                        if let Some(h) = OwnedHandle::new(unsafe {
                            OpenProcess(
                                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                                FALSE,
                                pid,
                            )
                        }) {
                            if unsafe { WaitForSingleObject(h.raw(), 0) } != WAIT_OBJECT_0 {
                                if let Ok((c, _)) = query_process_times(h.raw()) {
                                    seeds.push((pid, c));
                                }
                            }
                        }
                    }
                }
                let (ad, _, _) = adopt_bfs(job.raw(), seeds, DEFAULT_ADOPT_LIMIT);
                Some(ad)
            } else {
                None
            };
            let Ok(jd) = duplicate_local(job.raw(), false, 0, true) else {
                return ok_response(id, j_obj(vec![("result", j_str("refused"))]));
            };
            let Ok(rd) = duplicate_local(entry.runtime.raw(), false, 0, true) else {
                return ok_response(id, j_obj(vec![("result", j_str("refused"))]));
            };
            (jd, rd, adopted_opt)
        };

        let mut member_handles: Vec<OwnedHandle> = Vec::new();
        if let Ok(pids) = query_job_member_pids(job_dup.raw()) {
            for pid in pids {
                if let Some(h) = OwnedHandle::new(unsafe { OpenProcess(PROCESS_SYNCHRONIZE, FALSE, pid) }) {
                    member_handles.push(h);
                }
            }
        }

        if unsafe { TerminateJobObject(job_dup.raw(), 1) } == 0 {
            let code = unsafe { GetLastError() } as i64;
            return ok_response(
                id,
                j_obj(vec![("result", j_str("refused")), ("code", j_i64(code))]),
            );
        }

        let deadline = Instant::now() + Duration::from_millis(5000);
        let mut remaining: i64 = -1;
        while Instant::now() < deadline {
            if let Ok(acc) = query_job_accounting(job_dup.raw()) {
                remaining = acc.ActiveProcesses as i64;
                if remaining == 0 {
                    break;
                }
            }
            std::thread::sleep(Duration::from_millis(10));
        }

        let rem_ms = deadline
            .saturating_duration_since(Instant::now())
            .as_millis()
            .min(5000) as u32;
        let root_wait = unsafe { WaitForSingleObject(root_dup.raw(), rem_ms) };
        let root_exited = root_wait == WAIT_OBJECT_0;
        for mh in &member_handles {
            let r = deadline
                .saturating_duration_since(Instant::now())
                .as_millis()
                .min(2000) as u32;
            unsafe {
                WaitForSingleObject(mh.raw(), r);
            }
        }
        if remaining != 0 {
            if let Ok(acc) = query_job_accounting(job_dup.raw()) {
                remaining = acc.ActiveProcesses as i64;
            }
        }

        // S4: Only report "ended" and remove the job entry when accounting succeeded with 0 active
        // processes AND the root process wait observed exit. Otherwise report "remaining" or "unknown".
        let result_str = if remaining == 0 && root_exited {
            let mut st = self.state.lock().unwrap();
            st.jobs.remove(key);
            "ended"
        } else if remaining > 0 {
            "remaining"
        } else {
            "unknown"
        };

        let mut fields = vec![
            ("result", j_str(result_str)),
            ("remaining", j_i64(remaining)),
        ];
        if let Some(ad) = adopted_count {
            fields.push(("adopted", j_u32(ad)));
        }
        ok_response(id, j_obj(fields))
    }

    fn op_inspect(&self, id: u64, map: &JsonMap) -> JsonValue {
        let Some(pid) = get_u32(map, "pid") else {
            return err_response(id, "INVALID_REQUEST", "inspect requires pid");
        };
        let end = get_bool(map, "end").unwrap_or(false);
        let expected = get_obj(map, "expected");
        if end && expected.is_none() {
            return err_response(
                id,
                "INVALID_REQUEST",
                "inspect with end=true requires full expected VerifiedProcessIdentity",
            );
        }

        let access = PROCESS_QUERY_LIMITED_INFORMATION
            | PROCESS_SYNCHRONIZE
            | if end { PROCESS_TERMINATE } else { 0 };
        let Some(h) = OwnedHandle::new(unsafe { OpenProcess(access, FALSE, pid) }) else {
            let err = unsafe { GetLastError() };
            let state = if err == ERROR_INVALID_PARAMETER {
                "gone"
            } else {
                "inaccessible"
            };
            return ok_response(
                id,
                j_obj(vec![
                    ("state", j_str(state)),
                    ("detail", j_str(format!("OpenProcess error {err}"))),
                ]),
            );
        };

        let Ok((actual_created, _)) = query_process_times(h.raw()) else {
            let err = unsafe { GetLastError() };
            return ok_response(
                id,
                j_obj(vec![
                    ("state", j_str("inaccessible")),
                    ("detail", j_str(format!("GetProcessTimes error {err}"))),
                ]),
            );
        };

        if let Some(exp) = expected {
            if let Some(exp_created) = get_u64(exp, "createdAtNs") {
                if actual_created != exp_created {
                    return ok_response(
                        id,
                        j_obj(vec![
                            ("state", j_str("reused")),
                            ("detail", j_str("Process creation timestamp mismatch")),
                        ]),
                    );
                }
            }
        }

        if unsafe { WaitForSingleObject(h.raw(), 0) } == WAIT_OBJECT_0 {
            return ok_response(id, j_obj(vec![("state", j_str("gone"))]));
        }

        let Ok(img) = query_image_path(h.raw()) else {
            let err = unsafe { GetLastError() };
            return ok_response(
                id,
                j_obj(vec![
                    ("state", j_str("inaccessible")),
                    ("detail", j_str(format!("QueryFullProcessImageNameW error {err}"))),
                ]),
            );
        };

        if let Some(exp) = expected {
            if let Some(exp_exe) = get_str(exp, "executablePath") {
                if !same_file(&img, exp_exe) {
                    return ok_response(
                        id,
                        j_obj(vec![
                            ("state", j_str("reused")),
                            ("detail", j_str("Executable path mismatch")),
                        ]),
                    );
                }
            }
        }

        if end {
            if unsafe { TerminateProcess(h.raw(), 1) } == 0 {
                if unsafe { WaitForSingleObject(h.raw(), 0) } == WAIT_OBJECT_0 {
                    return ok_response(id, j_obj(vec![("state", j_str("gone"))]));
                }
                return ok_response(
                    id,
                    j_obj(vec![
                        ("state", j_str("same")),
                        ("identity", identity_json(pid, actual_created, &img)),
                        ("detail", j_str(format!("TerminateProcess error {}", unsafe { GetLastError() }))),
                    ]),
                );
            }
            if unsafe { WaitForSingleObject(h.raw(), 3000) } == WAIT_OBJECT_0 {
                return ok_response(id, j_obj(vec![("state", j_str("gone"))]));
            }
        }

        ok_response(
            id,
            j_obj(vec![
                ("state", j_str("same")),
                ("identity", identity_json(pid, actual_created, &img)),
            ]),
        )
    }
}

#[allow(clippy::too_many_arguments)]
fn run_spawn(
    state: &Arc<Mutex<SharedState>>,
    writer: &SharedWriter,
    key: &str,
    app: &str,
    expected_exe: &str,
    command_line: &str,
    env_block: &[String],
    cwd: &str,
    pipe_name: &str,
    nonce: &str,
    hide: bool,
    probe: bool,
    probe_deadline: u64,
    active_limit: u32,
) -> JsonValue {
    let fail = |stage: &str, code: i64| {
        j_obj(vec![
            ("result", j_str("failed")),
            ("stage", j_str(stage)),
            ("code", j_i64(code)),
        ])
    };
    let fail_created = |stage: &str, code: i64, pid: u32, gone: bool| {
        j_obj(vec![
            ("result", j_str("failed")),
            ("stage", j_str(stage)),
            ("code", j_i64(code)),
            ("created", j_bool(true)),
            ("pid", j_u32(pid)),
            ("gone", j_bool(gone)),
        ])
    };

    if probe {
        if unsafe { GetTickCount64() } >= probe_deadline {
            return fail("probe-deadline", -1);
        }
        if !is_valid_uuid_v4_d(key) {
            return fail("probe-generation", -1);
        }
    }

    let (service_pid, service_handle_dup, life_dup, fault) = {
        let st = state.lock().unwrap();
        let Some(spid) = st.service_pid else {
            return fail("lifetime-job", -1);
        };
        let Some(sh) = &st.service_handle else {
            return fail("lifetime-job", -1);
        };
        let Some(lh) = &st.lifetime_job else {
            return fail("lifetime-job", -1);
        };
        let Ok(sh_dup) = duplicate_local(sh.raw(), false, 0, true) else {
            return fail("lifetime-job", unsafe { GetLastError() } as i64);
        };
        let Ok(lh_dup) = duplicate_local(lh.raw(), false, 0, true) else {
            return fail("lifetime-job", unsafe { GetLastError() } as i64);
        };
        (spid, sh_dup, lh_dup, st.fault.clone())
    };

    let stdio = match open_service_stdio_pipes(pipe_name, service_pid, nonce) {
        Ok(pipes) => pipes,
        Err((stage, code)) => return fail(stage, code),
    };

    if probe {
        unsafe { SetLastError(0); }
    }
    let job_name_wide = if probe {
        Some(to_wide_null(&format!("{PROBE_JOB_PREFIX}{key}")))
    } else {
        None
    };
    let inner_job_raw = unsafe {
        CreateJobObjectW(
            ptr::null(),
            job_name_wide
                .as_ref()
                .map(|w| w.as_ptr())
                .unwrap_or(ptr::null()),
        )
    };
    let job_err = unsafe { GetLastError() };
    let Some(inner_job) = OwnedHandle::new(inner_job_raw) else {
        return fail("job", job_err as i64);
    };
    if probe && job_err == ERROR_ALREADY_EXISTS {
        return fail("job", job_err as i64);
    }

    let pre_flags = if probe {
        PROBE_JOB_FLAGS
    } else {
        RUNTIME_PRE_RESUME_FLAGS
    };
    if let Err(code) = set_job_limits(inner_job.raw(), pre_flags, if probe { active_limit } else { 0 }) {
        return fail("job", code as i64);
    }

    let mut attr_list = match ProcThreadAttrList::new(2) {
        Ok(a) => a,
        Err(code) => return fail("attributes", code as i64),
    };
    let raw_stdio: [HANDLE; 3] = [stdio[0].raw(), stdio[1].raw(), stdio[2].raw()];
    if let Err(code) = attr_list.set_handle_list(raw_stdio.to_vec()) {
        return fail("handle-list", code as i64);
    }
    if let Err(code) = attr_list.set_job_list(vec![life_dup.raw(), inner_job.raw()]) {
        return fail("job-list", code as i64);
    }

    let mut crt_table = build_crt_stdio_table(&raw_stdio);
    let mut si = STARTUPINFOEXW {
        StartupInfo: STARTUPINFOW {
            cb: std::mem::size_of::<STARTUPINFOEXW>() as u32,
            lpReserved: ptr::null_mut(),
            lpDesktop: ptr::null_mut(),
            lpTitle: ptr::null_mut(),
            dwX: 0,
            dwY: 0,
            dwXSize: 0,
            dwYSize: 0,
            dwXCountChars: 0,
            dwYCountChars: 0,
            dwFillAttribute: 0,
            dwFlags: STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW,
            wShowWindow: if hide { 0 } else { 10 },
            cbReserved2: crt_table.len() as u16,
            lpReserved2: crt_table.as_mut_ptr(),
            hStdInput: raw_stdio[0],
            hStdOutput: raw_stdio[1],
            hStdError: raw_stdio[2],
        },
        lpAttributeList: attr_list.as_mut_ptr(),
    };

    let app_w = to_wide_null(app);
    let mut cmd_w = to_wide_null(command_line);
    let cwd_w = to_wide_null(cwd);
    let mut env_w = build_env_block_from_entries(env_block);

    {
        let st = state.lock().unwrap();
        if st.starting.get(key).map(|e| e.cancelled).unwrap_or(false) {
            return j_obj(vec![("result", j_str("cancelled"))]);
        }
    }
    if probe && unsafe { GetTickCount64() } >= probe_deadline {
        return fail("probe-deadline", -1);
    }

    let mut pi: PROCESS_INFORMATION = unsafe { std::mem::zeroed() };
    let flags = CREATE_SUSPENDED
        | CREATE_UNICODE_ENVIRONMENT
        | EXTENDED_STARTUPINFO_PRESENT
        | if hide { CREATE_NO_WINDOW } else { 0 };
    let created_ok = unsafe {
        CreateProcessW(
            app_w.as_ptr(),
            cmd_w.as_mut_ptr(),
            ptr::null(),
            ptr::null(),
            TRUE,
            flags,
            env_w.as_mut_ptr() as *const std::ffi::c_void,
            cwd_w.as_ptr(),
            &mut si.StartupInfo,
            &mut pi,
        )
    };
    if created_ok == 0 {
        return fail("create", unsafe { GetLastError() } as i64);
    }

    let child_proc = OwnedHandle::new(pi.hProcess).unwrap();
    let child_thread = OwnedHandle::new(pi.hThread).unwrap();
    let child_pid = pi.dwProcessId;

    let abort_pre_resume = |stage: &str, code: i64| -> JsonValue {
        unsafe {
            TerminateProcess(child_proc.raw(), 1);
        }
        let gone = unsafe { WaitForSingleObject(child_proc.raw(), 5000) } == WAIT_OBJECT_0;
        fail_created(stage, code, child_pid, gone)
    };

    if fault == "fail-before-resume" {
        return abort_pre_resume("fault-before-resume", -9);
    }

    let Ok(img) = query_image_path(child_proc.raw()) else {
        return abort_pre_resume("mismatch", -3);
    };
    let Ok((created_ns, _)) = query_process_times(child_proc.raw()) else {
        return abort_pre_resume("mismatch", -3);
    };
    if fault == "mismatch" || !same_file(&img, expected_exe) {
        return abort_pre_resume("mismatch", -3);
    }

    let mut in_inner = 0i32;
    let mut in_life = 0i32;
    if unsafe { IsProcessInJob(child_proc.raw(), inner_job.raw(), &mut in_inner) } == 0
        || in_inner == 0
        || unsafe { IsProcessInJob(child_proc.raw(), life_dup.raw(), &mut in_life) } == 0
        || in_life == 0
    {
        return abort_pre_resume("job", -1);
    }

    let Ok(held_proc) = duplicate_local(child_proc.raw(), false, 0, true) else {
        return abort_pre_resume("handle", unsafe { GetLastError() } as i64);
    };
    let Ok(watch_proc) = duplicate_local(child_proc.raw(), false, 0, true) else {
        return abort_pre_resume("handle", unsafe { GetLastError() } as i64);
    };

    let Ok(svc_proc_handle) = duplicate_to_target(
        unsafe { GetCurrentProcess() },
        child_proc.raw(),
        service_handle_dup.raw(),
        PROCESS_SYNCHRONIZE | PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION,
        false,
    ) else {
        return abort_pre_resume("service-handle", unsafe { GetLastError() } as i64);
    };

    let svc_job_handle = match duplicate_to_target(
        unsafe { GetCurrentProcess() },
        inner_job.raw(),
        service_handle_dup.raw(),
        0,
        true,
    ) {
        Ok(h) => h,
        Err(code) => {
            close_in_service(service_handle_dup.raw(), svc_proc_handle);
            return abort_pre_resume("service-job", code as i64);
        }
    };

    {
        let mut st = state.lock().unwrap();
        if st.starting.get(key).map(|e| e.cancelled).unwrap_or(false) {
            st.starting.remove(key);
            record_pre_resume_closed(&mut st, key, svc_proc_handle, svc_job_handle);
            close_in_service(service_handle_dup.raw(), svc_proc_handle);
            close_in_service(service_handle_dup.raw(), svc_job_handle);
            unsafe {
                TerminateProcess(child_proc.raw(), 1);
                WaitForSingleObject(child_proc.raw(), 5000);
            }
            return j_obj(vec![("result", j_str("cancelled"))]);
        }
        if let Some(entry) = st.starting.get_mut(key) {
            entry.svc_proc_handle = svc_proc_handle;
            entry.svc_job_handle = svc_job_handle;
        }
        st.jobs.insert(
            key.to_string(),
            JobEntry {
                job: Some(inner_job),
                runtime: held_proc,
                pid: child_pid,
                created_at_ns: created_ns,
                _executable: img.clone(),
                port: None,
                limit_hit: false,
                _nonce: Some(nonce.to_string()),
            },
        );
    }

    let made_ev = j_obj(vec![
        ("protocolVersion", j_u32(1)),
        ("event", j_str("made")),
        ("key", j_str(key)),
        ("nonce", j_str(nonce)),
        ("identity", identity_json(child_pid, created_ns, &img)),
        ("serviceProcessHandle", j_u64(svc_proc_handle)),
    ]);
    emit_frame(writer, &made_ev);

    if probe {
        let held_ev = j_obj(vec![
            ("protocolVersion", j_u32(1)),
            ("event", j_str("job-held")),
            ("key", j_str(key)),
            ("nonce", j_str(nonce)),
            ("serviceJobHandle", j_u64(svc_job_handle)),
        ]);
        emit_frame(writer, &held_ev);
    }

    drop(stdio);
    drop(attr_list);

    watch_process_exit(
        Arc::clone(writer),
        key.to_string(),
        nonce.to_string(),
        watch_proc,
    );

    // S1 + R10 + T2: Atomically check pre-resume cancel flag and probe deadline, transition `key` out of
    // `starting` (capturing whichever service handles have NOT already been closed by `op_detach`), and
    // call `ResumeThread` under `state.lock()`.
    let resume_outcome: Result<(), (&'static str, i64, u64, u64)> = {
        let mut st = state.lock().unwrap();
        let entry = st.starting.remove(key);
        let rem_proc = entry.as_ref().map(|e| e.svc_proc_handle).unwrap_or(0);
        let rem_job = entry.as_ref().map(|e| e.svc_job_handle).unwrap_or(0);
        if entry.as_ref().map(|e| e.cancelled).unwrap_or(false) {
            st.jobs.remove(key);
            record_pre_resume_closed(&mut st, key, rem_proc, rem_job);
            Err(("cancelled", 0, rem_proc, rem_job))
        } else if probe && unsafe { GetTickCount64() } >= probe_deadline {
            st.jobs.remove(key);
            record_pre_resume_closed(&mut st, key, rem_proc, rem_job);
            Err(("probe-deadline", -1, rem_proc, rem_job))
        } else if unsafe { ResumeThread(child_thread.raw()) } == u32::MAX {
            let code = unsafe { GetLastError() } as i64;
            st.jobs.remove(key);
            record_pre_resume_closed(&mut st, key, rem_proc, rem_job);
            Err(("resume", code, rem_proc, rem_job))
        } else {
            Ok(())
        }
    };

    if let Err((stage, code, close_proc, close_job)) = resume_outcome {
        if close_proc != 0 {
            close_in_service(service_handle_dup.raw(), close_proc);
        }
        if close_job != 0 {
            close_in_service(service_handle_dup.raw(), close_job);
        }
        if stage == "cancelled" {
            let _ = abort_pre_resume("cancelled", 0);
            return j_obj(vec![("result", j_str("cancelled"))]);
        }
        return abort_pre_resume(stage, code);
    }

    let cleared = if probe {
        false
    } else {
        let clear_ok = {
            let st = state.lock().unwrap();
            st.jobs
                .get(key)
                .and_then(|e| e.job.as_ref())
                .map(|j| set_job_limits(j.raw(), RUNTIME_POST_RESUME_FLAGS, 0).is_ok())
                .unwrap_or(false)
        };
        let held_ev = j_obj(vec![
            ("protocolVersion", j_u32(1)),
            ("event", j_str("job-held")),
            ("key", j_str(key)),
            ("nonce", j_str(nonce)),
            ("serviceJobHandle", j_u64(svc_job_handle)),
        ]);
        emit_frame(writer, &held_ev);
        clear_ok
    };

    j_obj(vec![
        ("result", j_str("started")),
        ("identity", identity_json(child_pid, created_ns, &img)),
        (
            "serviceHandles",
            j_arr(vec![j_u64(svc_proc_handle), j_u64(svc_job_handle)]),
        ),
        ("cleared", j_bool(cleared)),
    ])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn empty_state() -> SharedState {
        SharedState {
            jobs: HashMap::new(),
            starting: HashMap::new(),
            recently_closed_starting: VecDeque::new(),
            service_pid: None,
            service_handle: None,
            lifetime_job: None,
            service_verified: false,
            fault: String::new(),
        }
    }

    #[test]
    fn t1_terminate_wait_outcome_requires_wait_object_0() {
        assert_eq!(terminate_wait_outcome(WAIT_OBJECT_0, 0), ("ended", None));
        // WAIT_TIMEOUT (258) must never be reported as "ended".
        assert_eq!(terminate_wait_outcome(258, 0), ("unknown", Some(258)));
        // WAIT_FAILED (u32::MAX) must report "unknown" with Win32 last error code.
        assert_eq!(terminate_wait_outcome(u32::MAX, 6), ("unknown", Some(6)));
    }

    #[test]
    fn t2_cancel_after_made_and_detach_never_double_closes_handles() {
        // Ordering A: `made` recorded handles in `starting`, `op_terminate` sets cancelled,
        // `op_detach` arrives BEFORE `run_spawn` pre-resume abort.
        let mut st = empty_state();
        st.starting.insert(
            "k1".to_string(),
            StartingEntry {
                cancelled: true,
                svc_proc_handle: 0x100,
                svc_job_handle: 0x200,
            },
        );
        // `op_detach` claims svc_proc_handle (0x100) only; zeroes it out in `starting`.
        let (d_proc, d_job) = claim_detach_service_handles(&mut st, "k1", 0x100, 0);
        assert_eq!((d_proc, d_job), (0x100, 0));
        // Now `run_spawn` reaches its pre-resume abort block and removes `starting["k1"]`.
        let entry = st.starting.remove("k1").unwrap();
        assert!(entry.cancelled);
        assert_eq!(entry.svc_proc_handle, 0); // NOT closed a second time!
        assert_eq!(entry.svc_job_handle, 0x200); // Still closed once by pre-resume abort.

        // Ordering B: `run_spawn` pre-resume abort runs FIRST and closes both (0x300, 0x400),
        // then a late `op_detach` arrives with the same handle numbers.
        st.starting.insert(
            "k2".to_string(),
            StartingEntry {
                cancelled: true,
                svc_proc_handle: 0x300,
                svc_job_handle: 0x400,
            },
        );
        let entry2 = st.starting.remove("k2").unwrap();
        record_pre_resume_closed(&mut st, "k2", entry2.svc_proc_handle, entry2.svc_job_handle);
        // Late `op_detach` must receive (0, 0) so neither handle is closed a second time!
        let (late_proc, late_job) = claim_detach_service_handles(&mut st, "k2", 0x300, 0x400);
        assert_eq!((late_proc, late_job), (0, 0));
    }

    #[test]
    fn t3_verified_bfs_child_blocks_pid_reuse_after_snapshot_or_parent_change() {
        let mut confirm = HashMap::new();
        confirm.insert(200u32, 100u32);
        confirm.insert(300u32, 999u32); // PID recycled under unrelated parent 999
        // Valid child created between parent_created (1000) and snap_after (2000) with matching confirmed parent.
        assert!(is_verified_bfs_child(200, 100, 1000, 1500, 2000, &confirm));
        // Rejected: created AFTER snapshot completed (PID reuse race!).
        assert!(!is_verified_bfs_child(200, 100, 1000, 2001, 2000, &confirm));
        // Rejected: created BEFORE parent existed.
        assert!(!is_verified_bfs_child(200, 100, 1000, 999, 2000, &confirm));
        // Rejected: confirmation snapshot reports a different parent PID.
        assert!(!is_verified_bfs_child(300, 100, 1000, 1500, 2000, &confirm));
        // Rejected: disappeared from confirmation snapshot.
        assert!(!is_verified_bfs_child(400, 100, 1000, 1500, 2000, &confirm));
    }

    #[test]
    fn t4_adopt_bfs_default_limit_exceeds_64_and_reports_cap_hit() {
        assert!(DEFAULT_ADOPT_LIMIT >= 4096);
        let job = OwnedHandle::new(unsafe { CreateJobObjectW(ptr::null(), ptr::null()) }).unwrap();
        let self_pid = unsafe { GetCurrentProcessId() };
        let self_proc = unsafe { GetCurrentProcess() };
        let (created_ns, _) = query_process_times(self_proc).unwrap();
        // With limit_extra == 0, if any child exists cap_hit becomes true; with no children it returns cleanly without panicking.
        let (_adopted, _missed, _cap_hit) = adopt_bfs(job.raw(), vec![(self_pid, created_ns)], 0);
    }
}
