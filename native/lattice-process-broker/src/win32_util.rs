#![cfg(windows)]

use std::collections::HashMap;
use std::ffi::OsStr;
use std::os::windows::ffi::OsStrExt;
use std::ptr;

use windows_sys::Win32::Foundation::{
    CloseHandle, DuplicateHandle, GetLastError, LocalFree, DUPLICATE_CLOSE_SOURCE,
    DUPLICATE_SAME_ACCESS, ERROR_INSUFFICIENT_BUFFER, ERROR_IO_PENDING, ERROR_MORE_DATA,
    ERROR_PIPE_BUSY, ERROR_PIPE_CONNECTED, FALSE, FILETIME, GENERIC_READ, GENERIC_WRITE, HANDLE,
    HLOCAL, INVALID_HANDLE_VALUE, TRUE, WAIT_OBJECT_0,
};
use windows_sys::Win32::Security::Authorization::{
    ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
};
use windows_sys::Win32::Security::{
    GetTokenInformation, TokenIsAppContainer, TokenUser, PSECURITY_DESCRIPTOR,
    SECURITY_ATTRIBUTES, TOKEN_QUERY, TOKEN_USER,
};
use windows_sys::Win32::Storage::FileSystem::{
    CreateFileW, FileIdInfo, GetFileInformationByHandleEx, ReadFile, WriteFile,
    FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_FIRST_PIPE_INSTANCE, FILE_FLAG_OVERLAPPED, FILE_ID_INFO,
    FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE,
    FILE_WRITE_ATTRIBUTES, OPEN_EXISTING, PIPE_ACCESS_INBOUND,
};
use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
use windows_sys::Win32::System::IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED};
use windows_sys::Win32::System::JobObjects::{
    JobObjectBasicAccountingInformation, JobObjectBasicProcessIdList,
    JobObjectExtendedLimitInformation, QueryInformationJobObject, SetInformationJobObject,
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_ACTIVE_PROCESS, JOB_OBJECT_LIMIT_BREAKAWAY_OK,
    JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK,
};
use windows_sys::Win32::System::Pipes::{
    ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, GetNamedPipeClientProcessId,
    GetNamedPipeServerProcessId, WaitNamedPipeW, PIPE_READMODE_BYTE, PIPE_REJECT_REMOTE_CLIENTS,
    PIPE_TYPE_BYTE, PIPE_WAIT,
};
use windows_sys::Win32::System::SystemInformation::GetSystemTimeAsFileTime;
use windows_sys::Win32::System::Threading::{
    CreateEventW, DeleteProcThreadAttributeList, GetCurrentProcess, GetProcessTimes,
    InitializeProcThreadAttributeList, OpenProcess, OpenProcessToken, QueryFullProcessImageNameW,
    UpdateProcThreadAttribute, WaitForSingleObject, LPPROC_THREAD_ATTRIBUTE_LIST,
    PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
};

pub const PROC_THREAD_ATTRIBUTE_HANDLE_LIST: usize = 0x0002_0002;
pub const PROC_THREAD_ATTRIBUTE_JOB_LIST: usize = 0x0002_000D;

pub const LIFETIME_JOB_FLAGS: u32 = JOB_OBJECT_LIMIT_BREAKAWAY_OK
    | JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK
    | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION
    | JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;

pub const RUNTIME_PRE_RESUME_FLAGS: u32 =
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_BREAKAWAY_OK;
pub const RUNTIME_POST_RESUME_FLAGS: u32 = JOB_OBJECT_LIMIT_BREAKAWAY_OK;
pub const TERMINAL_JOB_FLAGS: u32 =
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_BREAKAWAY_OK;
pub const COMMAND_JOB_FLAGS: u32 = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    | JOB_OBJECT_LIMIT_BREAKAWAY_OK
    | JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
pub const PROBE_JOB_FLAGS: u32 =
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_ACTIVE_PROCESS;

pub const PROBE_JOB_PREFIX: &str = "Global\\LatticeAspect.OpenCodeProbe.";
// Win32 winnt.h: JOB_OBJECT_MSG_ACTIVE_PROCESS_LIMIT = 3
pub const JOB_OBJECT_MSG_ACTIVE_PROCESS_LIMIT: u32 = 3;

// 100-nanosecond intervals between 1601-01-01 and 1970-01-01.
const WINDOWS_TO_UNIX_EPOCH_100NS: u64 = 116_444_736_000_000_000;

pub struct OwnedHandle(HANDLE);

unsafe impl Send for OwnedHandle {}
unsafe impl Sync for OwnedHandle {}

impl OwnedHandle {
    pub fn new(handle: HANDLE) -> Option<Self> {
        if handle.is_null() || handle == INVALID_HANDLE_VALUE {
            None
        } else {
            Some(Self(handle))
        }
    }

    pub fn raw(&self) -> HANDLE {
        self.0
    }
}

impl Drop for OwnedHandle {
    fn drop(&mut self) {
        if !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE {
            unsafe {
                CloseHandle(self.0);
            }
        }
    }
}

/// Heap-pinned Win32 `PROC_THREAD_ATTRIBUTE_LIST` owning backing handle/job slices so pointers
/// passed to `UpdateProcThreadAttribute` remain valid across `CreateProcessW` and are dropped
/// strictly AFTER `DeleteProcThreadAttributeList` executes in `Drop`.
pub struct ProcThreadAttrList {
    buf: Vec<u64>,
    handle_list: Option<Box<[HANDLE]>>,
    job_handles: Option<Box<[HANDLE]>>,
    initialized: bool,
}

impl ProcThreadAttrList {
    pub fn new(attribute_count: u32) -> Result<Self, u32> {
        let mut size: usize = 0;
        unsafe {
            InitializeProcThreadAttributeList(ptr::null_mut(), attribute_count, 0, &mut size);
        }
        if size == 0 {
            return Err(unsafe { GetLastError() });
        }
        let u64_len = (size + 7) / 8;
        let mut buf = vec![0u64; u64_len];
        let ok = unsafe {
            InitializeProcThreadAttributeList(
                buf.as_mut_ptr() as LPPROC_THREAD_ATTRIBUTE_LIST,
                attribute_count,
                0,
                &mut size,
            )
        };
        if ok == 0 {
            return Err(unsafe { GetLastError() });
        }
        Ok(Self {
            buf,
            handle_list: None,
            job_handles: None,
            initialized: true,
        })
    }

    pub fn as_mut_ptr(&mut self) -> LPPROC_THREAD_ATTRIBUTE_LIST {
        self.buf.as_mut_ptr() as LPPROC_THREAD_ATTRIBUTE_LIST
    }

    pub fn set_handle_list(&mut self, handles: Vec<HANDLE>) -> Result<(), u32> {
        let boxed = handles.into_boxed_slice();
        let ptr = boxed.as_ptr() as *const std::ffi::c_void;
        let bytes = std::mem::size_of_val(&*boxed);
        self.handle_list = Some(boxed);
        let ok = unsafe {
            UpdateProcThreadAttribute(
                self.as_mut_ptr(),
                0,
                PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                ptr,
                bytes,
                ptr::null_mut(),
                ptr::null_mut(),
            )
        };
        if ok == 0 {
            return Err(unsafe { GetLastError() });
        }
        Ok(())
    }

    pub fn set_job_list(&mut self, jobs: Vec<HANDLE>) -> Result<(), u32> {
        let boxed = jobs.into_boxed_slice();
        let ptr = boxed.as_ptr() as *const std::ffi::c_void;
        let bytes = std::mem::size_of_val(&*boxed);
        self.job_handles = Some(boxed);
        let ok = unsafe {
            UpdateProcThreadAttribute(
                self.as_mut_ptr(),
                0,
                PROC_THREAD_ATTRIBUTE_JOB_LIST,
                ptr,
                bytes,
                ptr::null_mut(),
                ptr::null_mut(),
            )
        };
        if ok == 0 {
            return Err(unsafe { GetLastError() });
        }
        Ok(())
    }
}

impl Drop for ProcThreadAttrList {
    fn drop(&mut self) {
        if self.initialized {
            unsafe {
                DeleteProcThreadAttributeList(self.as_mut_ptr());
            }
        }
        self.handle_list.take();
        self.job_handles.take();
    }
}

pub fn to_wide_null(s: &str) -> Vec<u16> {
    OsStr::new(s)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

pub fn build_env_block_from_entries(entries: &[String]) -> Vec<u16> {
    let mut wide = Vec::new();
    for entry in entries {
        wide.extend(OsStr::new(entry).encode_wide());
        wide.push(0);
    }
    if wide.is_empty() {
        wide.push(0);
    }
    wide.push(0);
    wide
}

pub fn filetime_to_raw_ticks(ft: FILETIME) -> u64 {
    ((ft.dwHighDateTime as u64) << 32) | (ft.dwLowDateTime as u64)
}

pub fn filetime_to_unix_ns(ft: FILETIME) -> u64 {
    filetime_to_raw_ticks(ft)
        .saturating_sub(WINDOWS_TO_UNIX_EPOCH_100NS)
        .saturating_mul(100)
}

pub fn now_unix_ns() -> u64 {
    let mut ft = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
    unsafe { GetSystemTimeAsFileTime(&mut ft) };
    filetime_to_unix_ns(ft)
}

pub fn query_process_created_raw_and_ns(process: HANDLE) -> Result<(u64, u64), u32> {
    let mut created = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
    let mut exit = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
    let mut kernel = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
    let mut user = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
    let ok = unsafe { GetProcessTimes(process, &mut created, &mut exit, &mut kernel, &mut user) };
    if ok == 0 {
        return Err(unsafe { GetLastError() });
    }
    Ok((filetime_to_raw_ticks(created), filetime_to_unix_ns(created)))
}

pub fn query_process_times(process: HANDLE) -> Result<(u64, u64), u32> {
    let mut created = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
    let mut exit = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
    let mut kernel = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
    let mut user = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
    let ok = unsafe { GetProcessTimes(process, &mut created, &mut exit, &mut kernel, &mut user) };
    if ok == 0 {
        return Err(unsafe { GetLastError() });
    }
    let cpu = filetime_to_raw_ticks(kernel).saturating_add(filetime_to_raw_ticks(user));
    Ok((filetime_to_unix_ns(created), cpu))
}

pub fn query_image_path(process: HANDLE) -> Result<String, u32> {
    let mut buf = vec![0u16; 32_768];
    let mut len = buf.len() as u32;
    let ok = unsafe { QueryFullProcessImageNameW(process, 0, buf.as_mut_ptr(), &mut len) };
    if ok == 0 {
        return Err(unsafe { GetLastError() });
    }
    Ok(String::from_utf16_lossy(&buf[..len as usize]))
}

pub fn file_id_of(path: &str) -> Option<(u64, [u8; 16])> {
    let wide = to_wide_null(path);
    let h = OwnedHandle::new(unsafe {
        CreateFileW(
            wide.as_ptr(),
            FILE_READ_ATTRIBUTES,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            ptr::null(),
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS,
            ptr::null_mut(),
        )
    })?;
    let mut info: FILE_ID_INFO = unsafe { std::mem::zeroed() };
    let ok = unsafe {
        GetFileInformationByHandleEx(
            h.raw(),
            FileIdInfo,
            &mut info as *mut _ as *mut std::ffi::c_void,
            std::mem::size_of::<FILE_ID_INFO>() as u32,
        )
    };
    if ok == 0 {
        return None;
    }
    Some((info.VolumeSerialNumber, info.FileId.Identifier))
}

pub fn same_file(a: &str, b: &str) -> bool {
    if a.eq_ignore_ascii_case(b) {
        return true;
    }
    match (file_id_of(a), file_id_of(b)) {
        (Some(x), Some(y)) => x == y,
        _ => false,
    }
}

pub fn set_job_limits(job: HANDLE, flags: u32, active_process_limit: u32) -> Result<(), u32> {
    let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
    limits.BasicLimitInformation.LimitFlags = flags;
    if active_process_limit > 0 {
        limits.BasicLimitInformation.ActiveProcessLimit = active_process_limit;
    }
    let ok = unsafe {
        SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &limits as *const _ as *const std::ffi::c_void,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        )
    };
    if ok == 0 {
        return Err(unsafe { GetLastError() });
    }
    Ok(())
}

pub fn query_job_accounting(job: HANDLE) -> Result<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, u32> {
    let mut acc: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = unsafe { std::mem::zeroed() };
    let mut ret_len = 0u32;
    let ok = unsafe {
        QueryInformationJobObject(
            job,
            JobObjectBasicAccountingInformation,
            &mut acc as *mut _ as *mut std::ffi::c_void,
            std::mem::size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
            &mut ret_len,
        )
    };
    if ok == 0 {
        return Err(unsafe { GetLastError() });
    }
    Ok(acc)
}

/// Dynamically queries all member PIDs in a job object, growing the buffer past 256 up to 8192 entries.
pub fn query_job_member_pids(job: HANDLE) -> Result<Vec<u32>, u32> {
    let mut capacity: usize = 256;
    loop {
        let header_bytes = 8usize;
        let total_bytes = header_bytes + capacity * std::mem::size_of::<usize>();
        let mut raw = vec![0u64; (total_bytes + 7) / 8];
        let mut ret_len = 0u32;
        let ok = unsafe {
            QueryInformationJobObject(
                job,
                JobObjectBasicProcessIdList,
                raw.as_mut_ptr() as *mut std::ffi::c_void,
                (raw.len() * 8) as u32,
                &mut ret_len,
            )
        };
        if ok == 0 {
            let err = unsafe { GetLastError() };
            if (err == ERROR_MORE_DATA || err == ERROR_INSUFFICIENT_BUFFER) && capacity < 8192 {
                capacity = (capacity * 2).min(8192);
                continue;
            }
            return Err(err);
        }
        let ptr = raw.as_ptr() as *const u8;
        let assigned = unsafe { *(ptr as *const u32) } as usize;
        let count = unsafe { *(ptr.add(4) as *const u32) } as usize;
        if assigned > count && capacity < 8192 {
            capacity = (assigned.max(capacity * 2)).min(8192);
            continue;
        }
        let mut pids = Vec::with_capacity(count);
        let list_base = unsafe { ptr.add(8) as *const usize };
        for i in 0..count {
            let pid = unsafe { *list_base.add(i) } as u32;
            if pid > 0 {
                pids.push(pid);
            }
        }
        return Ok(pids);
    }
}

pub fn snapshot_parent_map() -> Option<HashMap<u32, u32>> {
    let snap = OwnedHandle::new(unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) })?;
    let mut entry: PROCESSENTRY32W = unsafe { std::mem::zeroed() };
    entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
    let mut map = HashMap::new();
    let mut ok = unsafe { Process32FirstW(snap.raw(), &mut entry) };
    while ok != 0 {
        map.insert(entry.th32ProcessID, entry.th32ParentProcessID);
        ok = unsafe { Process32NextW(snap.raw(), &mut entry) };
    }
    Some(map)
}

pub fn query_parent_status(
    pid: u32,
    child_created_ns: u64,
    parent_map: &HashMap<u32, u32>,
) -> (Option<u32>, Option<bool>) {
    let Some(&ppid) = parent_map.get(&pid) else {
        return (None, None);
    };
    if ppid == 0 {
        return (Some(0), Some(false));
    }
    let Some(ph) = OwnedHandle::new(unsafe {
        OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
            FALSE,
            ppid,
        )
    }) else {
        let err = unsafe { GetLastError() };
        return (Some(ppid), if err == 87 { Some(false) } else { None });
    };
    if unsafe { WaitForSingleObject(ph.raw(), 0) } == WAIT_OBJECT_0 {
        return (Some(ppid), Some(false));
    }
    match query_process_times(ph.raw()) {
        Ok((p_created, _)) => (Some(ppid), Some(p_created <= child_created_ns)),
        Err(_) => (Some(ppid), None),
    }
}

pub fn query_is_app_container(process: HANDLE) -> Option<bool> {
    let mut token: HANDLE = ptr::null_mut();
    if unsafe { OpenProcessToken(process, TOKEN_QUERY, &mut token) } == 0 {
        return None;
    }
    let owned_token = OwnedHandle::new(token)?;
    let mut val = 0u32;
    let mut ret = 0u32;
    let ok = unsafe {
        GetTokenInformation(
            owned_token.raw(),
            TokenIsAppContainer,
            &mut val as *mut _ as *mut std::ffi::c_void,
            std::mem::size_of::<u32>() as u32,
            &mut ret,
        )
    };
    if ok == 0 {
        None
    } else {
        Some(val != 0)
    }
}

pub fn duplicate_to_target(
    source_process: HANDLE,
    source_handle: HANDLE,
    target_process: HANDLE,
    desired_access: u32,
    same_access: bool,
) -> Result<u64, u32> {
    let mut out: HANDLE = ptr::null_mut();
    let options = if same_access { DUPLICATE_SAME_ACCESS } else { 0 };
    let ok = unsafe {
        DuplicateHandle(
            source_process,
            source_handle,
            target_process,
            &mut out,
            desired_access,
            FALSE,
            options,
        )
    };
    if ok == 0 {
        return Err(unsafe { GetLastError() });
    }
    Ok(out as usize as u64)
}

pub fn duplicate_local(handle: HANDLE, inheritable: bool, desired_access: u32, same_access: bool) -> Result<OwnedHandle, u32> {
    let self_proc = unsafe { GetCurrentProcess() };
    let mut out: HANDLE = ptr::null_mut();
    let ok = unsafe {
        DuplicateHandle(
            self_proc,
            handle,
            self_proc,
            &mut out,
            desired_access,
            if inheritable { TRUE } else { FALSE },
            if same_access { DUPLICATE_SAME_ACCESS } else { 0 },
        )
    };
    if ok == 0 {
        return Err(unsafe { GetLastError() });
    }
    OwnedHandle::new(out).ok_or(6)
}

pub fn close_in_service(service_process: HANDLE, remote_handle: u64) {
    if remote_handle == 0 || service_process.is_null() {
        return;
    }
    let mut dummy: HANDLE = ptr::null_mut();
    unsafe {
        DuplicateHandle(
            service_process,
            remote_handle as usize as HANDLE,
            ptr::null_mut(),
            &mut dummy,
            0,
            FALSE,
            DUPLICATE_CLOSE_SOURCE,
        );
    }
}

pub fn open_service_stdio_pipes(
    pipe_name: &str,
    service_pid: u32,
    nonce: &str,
) -> Result<[OwnedHandle; 3], (&'static str, i64)> {
    let wide_pipe = to_wide_null(pipe_name);
    let mut out: Vec<OwnedHandle> = Vec::with_capacity(3);
    for idx in 0..3u8 {
        let mut opened: Option<OwnedHandle> = None;
        let mut last_err = 0u32;
        for _ in 0..40 {
            let h = unsafe {
                CreateFileW(
                    wide_pipe.as_ptr(),
                    GENERIC_READ | GENERIC_WRITE,
                    0,
                    ptr::null(),
                    OPEN_EXISTING,
                    0,
                    ptr::null_mut(),
                )
            };
            if let Some(oh) = OwnedHandle::new(h) {
                opened = Some(oh);
                break;
            }
            last_err = unsafe { GetLastError() };
            if last_err != ERROR_PIPE_BUSY {
                break;
            }
            unsafe {
                WaitNamedPipeW(wide_pipe.as_ptr(), 250);
            }
        }
        let raw_pipe = opened.ok_or(("pipe", last_err as i64))?;
        let mut server_pid = 0u32;
        if unsafe { GetNamedPipeServerProcessId(raw_pipe.raw(), &mut server_pid) } == 0
            || server_pid != service_pid
        {
            return Err(("pipe-owner", -2));
        }
        let tag = format!("{nonce}{idx}");
        let mut written = 0u32;
        let ok = unsafe {
            WriteFile(
                raw_pipe.raw(),
                tag.as_ptr(),
                tag.len() as u32,
                &mut written,
                ptr::null_mut(),
            )
        };
        if ok == 0 || written as usize != tag.len() {
            return Err(("pipe-tag", unsafe { GetLastError() } as i64));
        }
        let inherit = duplicate_local(
            raw_pipe.raw(),
            true,
            GENERIC_READ | FILE_WRITE_ATTRIBUTES | GENERIC_WRITE | FILE_READ_ATTRIBUTES,
            false,
        )
        .map_err(|e| ("pipe-handle", e as i64))?;
        out.push(inherit);
    }
    let mut iter = out.into_iter();
    Ok([iter.next().unwrap(), iter.next().unwrap(), iter.next().unwrap()])
}

pub struct PipePeerIdentity {
    pub pid: u32,
    pub created_at_raw: u64,
    pub created_at_ns: u64,
    pub executable: String,
}

struct OwnedSecurityDescriptor(PSECURITY_DESCRIPTOR);

impl Drop for OwnedSecurityDescriptor {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                LocalFree(self.0 as HLOCAL);
            }
        }
    }
}

fn current_user_sid_string() -> Result<String, u32> {
    let mut token: HANDLE = ptr::null_mut();
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
        return Err(unsafe { GetLastError() });
    }
    let owned_token = OwnedHandle::new(token).ok_or(6u32)?;
    let mut needed = 0u32;
    unsafe {
        GetTokenInformation(owned_token.raw(), TokenUser, ptr::null_mut(), 0, &mut needed);
    }
    if needed == 0 {
        return Err(unsafe { GetLastError() });
    }
    let mut buf = vec![0u8; needed as usize];
    if unsafe {
        GetTokenInformation(
            owned_token.raw(),
            TokenUser,
            buf.as_mut_ptr() as *mut std::ffi::c_void,
            needed,
            &mut needed,
        )
    } == 0
    {
        return Err(unsafe { GetLastError() });
    }
    let tu = unsafe { &*(buf.as_ptr() as *const TOKEN_USER) };
    let mut wide_ptr: *mut u16 = ptr::null_mut();
    if unsafe { ConvertSidToStringSidW(tu.User.Sid, &mut wide_ptr) } == 0 || wide_ptr.is_null() {
        return Err(unsafe { GetLastError() });
    }
    let mut len = 0usize;
    unsafe {
        while *wide_ptr.add(len) != 0 {
            len += 1;
        }
        let slice = std::slice::from_raw_parts(wide_ptr, len);
        let s = String::from_utf16_lossy(slice);
        LocalFree(wide_ptr as HLOCAL);
        Ok(s)
    }
}

fn owner_only_pipe_sd() -> Result<OwnedSecurityDescriptor, u32> {
    let user_sid = current_user_sid_string()?;
    let sddl = format!("D:P(A;;GA;;;{user_sid})(A;;GA;;;SY)(A;;GA;;;BA)");
    let wide = to_wide_null(&sddl);
    let mut sd: PSECURITY_DESCRIPTOR = ptr::null_mut();
    let ok = unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            wide.as_ptr(),
            SDDL_REVISION_1,
            &mut sd,
            ptr::null_mut(),
        )
    };
    if ok == 0 || sd.is_null() {
        return Err(unsafe { GetLastError() });
    }
    Ok(OwnedSecurityDescriptor(sd))
}

fn query_live_peer_identity(pid: u32) -> Result<PipePeerIdentity, String> {
    if pid == 0 {
        return Err("kernel returned invalid peer pid 0".to_string());
    }
    let Some(h) = OwnedHandle::new(unsafe {
        OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
            FALSE,
            pid,
        )
    }) else {
        return Err(format!("OpenProcess({pid}) failed ({})", unsafe { GetLastError() }));
    };
    if unsafe { WaitForSingleObject(h.raw(), 0) } == WAIT_OBJECT_0 {
        return Err(format!("peer process {pid} already exited"));
    }
    let (created_at_raw, created_at_ns) = query_process_created_raw_and_ns(h.raw())
        .map_err(|e| format!("GetProcessTimes({pid}) failed ({e})"))?;
    let executable = query_image_path(h.raw())
        .map_err(|e| format!("QueryFullProcessImageNameW({pid}) failed ({e})"))?;
    Ok(PipePeerIdentity {
        pid,
        created_at_raw,
        created_at_ns,
        executable,
    })
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

pub fn verify_pipe_server(pipe_name: &str) -> Result<PipePeerIdentity, String> {
    if !pipe_name.starts_with(r"\\.\pipe\") {
        return Err("pipeName must start with \\\\.\\pipe\\".to_string());
    }
    let wide = to_wide_null(pipe_name);
    let mut opened: Option<OwnedHandle> = None;
    let mut last_err = 0u32;
    for _ in 0..20 {
        let h = unsafe {
            CreateFileW(
                wide.as_ptr(),
                GENERIC_READ | GENERIC_WRITE,
                0,
                ptr::null(),
                OPEN_EXISTING,
                0,
                ptr::null_mut(),
            )
        };
        if let Some(oh) = OwnedHandle::new(h) {
            opened = Some(oh);
            break;
        }
        last_err = unsafe { GetLastError() };
        if last_err != ERROR_PIPE_BUSY {
            break;
        }
        unsafe {
            WaitNamedPipeW(wide.as_ptr(), 150);
        }
    }
    let pipe = opened.ok_or_else(|| format!("CreateFileW failed ({last_err})"))?;
    let mut server_pid = 0u32;
    let ok = unsafe { GetNamedPipeServerProcessId(pipe.raw(), &mut server_pid) };
    drop(pipe);
    if ok == 0 || server_pid == 0 {
        return Err(format!("GetNamedPipeServerProcessId failed ({})", unsafe { GetLastError() }));
    }
    query_live_peer_identity(server_pid)
}

pub fn verify_pipe_client<F: FnOnce()>(
    pipe_name: &str,
    expected_nonce: &str,
    on_ready: F,
) -> Result<PipePeerIdentity, String> {
    if !pipe_name.starts_with(r"\\.\pipe\lattice-claim-") {
        return Err("pipeName must start with \\\\.\\pipe\\lattice-claim-".to_string());
    }
    if expected_nonce.len() < 32 {
        return Err("challenge nonce must be at least 32 characters".to_string());
    }
    let sd = owner_only_pipe_sd().map_err(|e| format!("failed to build owner-only pipe DACL ({e})"))?;
    let sa = SECURITY_ATTRIBUTES {
        nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: sd.0,
        bInheritHandle: FALSE,
    };
    let wide = to_wide_null(pipe_name);
    let pipe = OwnedHandle::new(unsafe {
        CreateNamedPipeW(
            wide.as_ptr(),
            PIPE_ACCESS_INBOUND | FILE_FLAG_FIRST_PIPE_INSTANCE | FILE_FLAG_OVERLAPPED,
            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
            1,
            0,
            256,
            5_000,
            &sa,
        )
    })
    .ok_or_else(|| format!("CreateNamedPipeW failed ({})", unsafe { GetLastError() }))?;

    let ev = OwnedHandle::new(unsafe { CreateEventW(ptr::null(), TRUE, FALSE, ptr::null()) })
        .ok_or_else(|| format!("CreateEventW failed ({})", unsafe { GetLastError() }))?;

    let mut ov: OVERLAPPED = unsafe { std::mem::zeroed() };
    ov.hEvent = ev.raw();
    let conn_ok = unsafe { ConnectNamedPipe(pipe.raw(), &mut ov) };
    let mut connected_immediately = false;
    if conn_ok == 0 {
        let err = unsafe { GetLastError() };
        if err == ERROR_PIPE_CONNECTED {
            connected_immediately = true;
        } else if err != ERROR_IO_PENDING {
            return Err(format!("ConnectNamedPipe failed ({err})"));
        }
    } else {
        connected_immediately = true;
    }

    on_ready();

    if !connected_immediately {
        let wait_res = unsafe { WaitForSingleObject(ev.raw(), 5_000) };
        if wait_res != WAIT_OBJECT_0 {
            unsafe { CancelIoEx(pipe.raw(), &ov) };
            return Err("timed out waiting for pipe client".to_string());
        }
        let mut transferred = 0u32;
        if unsafe { GetOverlappedResult(pipe.raw(), &ov, &mut transferred, FALSE) } == 0 {
            return Err(format!("ConnectNamedPipe GetOverlappedResult failed ({})", unsafe { GetLastError() }));
        }
    }

    let mut client_pid = 0u32;
    if unsafe { GetNamedPipeClientProcessId(pipe.raw(), &mut client_pid) } == 0 || client_pid == 0 {
        let err = unsafe { GetLastError() };
        unsafe { DisconnectNamedPipe(pipe.raw()) };
        return Err(format!("GetNamedPipeClientProcessId failed ({err})"));
    }

    let mut collected = Vec::<u8>::with_capacity(128);
    let mut chunk = [0u8; 128];
    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(3_000);
    while collected.len() < 128 && !collected.contains(&b'\n') {
        let remain_ms = deadline
            .saturating_duration_since(std::time::Instant::now())
            .as_millis() as u32;
        if remain_ms == 0 {
            break;
        }
        let read_ev = OwnedHandle::new(unsafe { CreateEventW(ptr::null(), TRUE, FALSE, ptr::null()) })
            .ok_or_else(|| format!("CreateEventW failed ({})", unsafe { GetLastError() }))?;
        let mut rov: OVERLAPPED = unsafe { std::mem::zeroed() };
        rov.hEvent = read_ev.raw();
        let mut nread = 0u32;
        let to_read = (128 - collected.len()).min(chunk.len()) as u32;
        let rok = unsafe {
            ReadFile(
                pipe.raw(),
                chunk.as_mut_ptr(),
                to_read,
                &mut nread,
                &mut rov,
            )
        };
        if rok == 0 {
            let err = unsafe { GetLastError() };
            if err == ERROR_IO_PENDING {
                let wr = unsafe { WaitForSingleObject(read_ev.raw(), remain_ms) };
                if wr != WAIT_OBJECT_0 {
                    unsafe { CancelIoEx(pipe.raw(), &rov) };
                    break;
                }
                if unsafe { GetOverlappedResult(pipe.raw(), &rov, &mut nread, FALSE) } == 0 {
                    break;
                }
            } else {
                break;
            }
        }
        if nread == 0 {
            break;
        }
        collected.extend_from_slice(&chunk[..nread as usize]);
    }
    unsafe { DisconnectNamedPipe(pipe.raw()) };

    let line = String::from_utf8_lossy(&collected);
    let trimmed = line.trim();
    if !constant_time_eq(trimmed.as_bytes(), expected_nonce.as_bytes()) {
        return Err("challenge nonce mismatch".to_string());
    }
    query_live_peer_identity(client_pid)
}

const PROCESS_COMMAND_LINE_INFORMATION: u32 = 60;

#[repr(C)]
struct UnicodeString {
    length: u16,
    maximum_length: u16,
    buffer: *const u16,
}

#[link(name = "ntdll")]
extern "system" {
    fn NtQueryInformationProcess(
        process_handle: HANDLE,
        process_information_class: u32,
        process_information: *mut std::ffi::c_void,
        process_information_length: u32,
        return_length: *mut u32,
    ) -> i32;
}

#[link(name = "shell32")]
extern "system" {
    fn CommandLineToArgvW(lp_cmd_line: *const u16, p_num_args: *mut i32) -> *mut *mut u16;
}

struct LocalMemGuard(*mut std::ffi::c_void);

impl Drop for LocalMemGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                LocalFree(self.0 as HLOCAL);
            }
        }
    }
}

unsafe fn wide_eq_ascii(ptr: *const u16, expected: &str) -> bool {
    if ptr.is_null() {
        return false;
    }
    let bytes = expected.as_bytes();
    for (i, &b) in bytes.iter().enumerate() {
        if *ptr.add(i) != b as u16 {
            return false;
        }
    }
    *ptr.add(bytes.len()) == 0
}

fn classify_command_line_wide(wide_nul: &[u16]) -> Option<&'static str> {
    if wide_nul.first().copied().unwrap_or(0) == 0 {
        return Some("other");
    }
    let mut argc: i32 = 0;
    let argv = unsafe { CommandLineToArgvW(wide_nul.as_ptr(), &mut argc) };
    if argv.is_null() {
        return None;
    }
    let _guard = LocalMemGuard(argv as *mut std::ffi::c_void);
    if argc >= 2 {
        let arg1 = unsafe { *argv.add(1) };
        if argc == 2 && unsafe { wide_eq_ascii(arg1, "--codex-run-as-fs-helper") } {
            return Some("fs-helper");
        }
        if unsafe { wide_eq_ascii(arg1, "--__codex-windows-mxc") } {
            return Some("mxc-launcher");
        }
    }
    Some("other")
}

/// Classifies the exact Codex helper argument vector for a process handle opened with at least
/// `PROCESS_QUERY_LIMITED_INFORMATION`. The command line itself never leaves this function.
pub fn query_process_role(process: HANDLE) -> Option<&'static str> {
    let mut buf = vec![0u64; 65_536 / 8];
    let mut ret_len: u32 = 0;
    let status = unsafe {
        NtQueryInformationProcess(
            process,
            PROCESS_COMMAND_LINE_INFORMATION,
            buf.as_mut_ptr() as *mut std::ffi::c_void,
            65_536,
            &mut ret_len,
        )
    };
    if status != 0 {
        return None;
    }
    let us = unsafe { &*(buf.as_ptr() as *const UnicodeString) };
    if us.buffer.is_null() || us.length == 0 {
        return Some("other");
    }
    if us.length % 2 != 0 {
        return None;
    }
    let buf_start = buf.as_ptr() as usize;
    let buf_end = buf_start + buf.len() * std::mem::size_of::<u64>();
    let text_start = us.buffer as usize;
    let text_len_bytes = us.length as usize;
    let Some(text_end) = text_start.checked_add(text_len_bytes) else {
        return None;
    };
    if text_start < buf_start
        || text_end > buf_end
        || text_start % std::mem::align_of::<u16>() != 0
    {
        return None;
    }
    let units = text_len_bytes / 2;
    let slice = unsafe { std::slice::from_raw_parts(us.buffer, units) };
    if slice.contains(&0) {
        return Some("other");
    }
    let mut wide = Vec::with_capacity(units + 1);
    wide.extend_from_slice(slice);
    wide.push(0);
    classify_command_line_wide(&wide)
}

#[cfg(test)]
mod tests {
    use super::{classify_command_line_wide, to_wide_null};

    #[test]
    fn classifies_exact_codex_fs_helper() {
        let w = to_wide_null(r#"C:\tools\codex.exe --codex-run-as-fs-helper"#);
        assert_eq!(classify_command_line_wide(&w), Some("fs-helper"));
    }

    #[test]
    fn classifies_quoted_path_with_spaces_as_fs_helper() {
        let w = to_wide_null(r#""C:\Program Files\Codex Bin\codex.exe" --codex-run-as-fs-helper"#);
        assert_eq!(classify_command_line_wide(&w), Some("fs-helper"));
    }

    #[test]
    fn rejects_fs_helper_with_extra_arg() {
        let w = to_wide_null(r#"C:\tools\codex.exe --codex-run-as-fs-helper --extra"#);
        assert_eq!(classify_command_line_wide(&w), Some("other"));
    }

    #[test]
    fn rejects_fs_helper_case_mismatch() {
        let w = to_wide_null(r#"C:\tools\codex.exe --CODEX-RUN-AS-FS-HELPER"#);
        assert_eq!(classify_command_line_wide(&w), Some("other"));
    }

    #[test]
    fn classifies_mxc_launcher_with_two_or_more_args() {
        let w2 = to_wide_null(r#"C:\tools\codex.exe --__codex-windows-mxc"#);
        let w3 = to_wide_null(r#"C:\tools\codex.exe --__codex-windows-mxc payload"#);
        assert_eq!(classify_command_line_wide(&w2), Some("mxc-launcher"));
        assert_eq!(classify_command_line_wide(&w3), Some("mxc-launcher"));
    }

    #[test]
    fn classifies_other_commands_and_empty() {
        assert_eq!(
            classify_command_line_wide(&to_wide_null(r#"cmd.exe /c echo hi"#)),
            Some("other")
        );
        assert_eq!(
            classify_command_line_wide(&to_wide_null(r#"C:\tools\codex.exe"#)),
            Some("other")
        );
        assert_eq!(classify_command_line_wide(&to_wide_null("")), Some("other"));
    }
}
