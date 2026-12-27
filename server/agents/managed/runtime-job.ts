import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import { uptime } from 'node:os';
import path from 'node:path';
import type { OwnedProcessIdentity, RuntimeTree, RuntimeTreeProcess } from '../../../shared/unified.js';
import type { ProcessObservation } from './windows-process.js';
import { WINDOWS_PROBE_JOB_PREFIX, type ProbeProcessIdentity } from './opencode-probe-evidence.js';

/**
 * Exact process ownership for one managed runtime generation (2026-10-10). Codex 0.160 runs file operations of a
 * Project Restricted turn in short-lived helpers (`codex.exe --codex-run-as-fs-helper`) inside its MXC AppContainer,
 * started through a launcher it ends after a 2 s reap timeout. Measured here: a helper can outlive that launcher, stay
 * blocked forever and keep the runtime from exiting after a completed turn (two orphans born in the same millisecond
 * during thread start; no CPU use; parents gone). Their image path is unreadable from outside the container and their
 * parents are gone, so neither a process name nor a parent chain can attribute them.
 *
 * A Windows job object attached to the runtime right after spawn (before any request is written) is inherited by every
 * process the runtime starts afterwards, including the MXC launcher and its container processes (verified with
 * `codex sandbox`), and membership survives a parent's death. Cleanup therefore names exact members of this generation's
 * job only. The job has no kill-on-close: if Agentic OS stops, its runtimes keep their normal behaviour.
 *
 * One PowerShell-hosted native broker per service holds the job handles. It returns identities and booleans only:
 * command lines are read inside the broker to recognise Codex's exact helper argument and are never returned.
 *
 * Forced ends (Herdr H1, 2026-11-06; pattern after herdr-core ad23942, Apache-2.0, design only): Stop, Quit and the
 * watchdog end a generation's whole job in one call (TerminateJobObject), so a child born while members are listed
 * cannot slip past. A normal finish never does: herdr-core itself stopped sweeping on normal ends (de6cc39) because it
 * killed dev servers an agent had started on purpose. BREAKAWAY_OK and no kill-on-close stay as they were.
 * Measured the same day: the job attaches after spawn, so a child the runtime starts before then is not a member (a Node
 * stand-in's child born in that window outlived end-job); one started afterwards is, Node's own included.
 * Kept processes (the owner, 2026-11-20): a job whose runtime ended normally with members still
 * running is no longer let go at its exit but held (holdAfterExit) until the service keeps it as a named process of its
 * conversation, still attached under its own key so the whole tree can be ended later, or lets it go as before.
 * Breakaway, measured by the real turns of 2026-11-20 (docs/research/kept-shells-proof-2026-11-20.md): Git Bash starts every
 * native program with CREATE_BREAKAWAY_FROM_JOB while its job allows breakaway, so a Claude Bash shell's ping ran in no job.
 * BREAKAWAY_OK stays; instead what a live member started outside the job is assigned to it (adopt-members, by parent chain
 * from each live member, created after it) before a normal end's exit evidence is read, at each look at a kept job, and
 * first in a forced end of a runtime's or a kept job (end-job with adopt; never a Terminal-panel shell's).
 *
 * Terminal-panel sessions (Herdr H5, 2026-11-07) use a sibling path in the same broker: own-terminal adds kill-on-close
 * to the same attach, and release lets a shell that exited by itself go without ending what it started. Runtime jobs keep
 * everything above: own's flags, end, end-job and detach are unchanged (server/terminal/manager.ts says why terminals differ).
 * A Local · Strata command (2026-11-11, local-command.ts) uses own-command: the terminal's attach with an active-process
 * limit and a completion port, which limit-hit reads to tell when a start was refused at that limit.
 *
 * Runtime starts (spawn package, 2026-11-13; runtime-starter.ts). Creating a process holds the thread that calls
 * CreateProcess for kernel work proportional to the executable's size, on every launch (measured on the owner's PC: about
 * 1 s for the installed claude.exe, 0.8 s for agy.exe, 0.6 s for grok.exe, 0.3 s for codex.exe, all of it kernel time in
 * the calling thread). spawn creates a runtime here, on a thread of its own, so the service's thread never waits for it:
 * with exactly its three stdio handles inheritable (PROC_THREAD_ATTRIBUTE_HANDLE_LIST, so it inherits nothing else this
 * broker holds), suspended, inside this broker's lifetime job and a runtime job of its own nested in it, both from creation
 * (PROC_THREAD_ATTRIBUTE_JOB_LIST), its image checked (by its file's identity), and only then resumed. Its stdio are client
 * ends of a pipe server the service holds (checked to be the service's own), opened with a tag the service checks before
 * it uses a connection. An exit is told as an event line with its start's nonce; terminate ends a started runtime through
 * the handle held since its creation, or cancels a start not yet resumed (it then never runs an instruction).
 *
 * A broker that goes (the review of 2026-11-13, keeping "Runtime jobs deliberately have none"). The lifetime job has the
 * flags of libuv's own job for a service's children (kill-on-close among them), and its handle is held by this broker and,
 * as a non-inheritable copy, by the service: it ends what is in it only when the service exits (this broker, its child in
 * libuv's job, goes with it), as a service's directly spawned runtimes end with the service, never when this broker alone
 * exits, crashes or is ended. A runtime's own job has kill-on-close only until the runtime is resumed (a broker that goes
 * mid-start leaves nothing suspended), then none, as own's. The service also holds copies of each started runtime's process
 * and job handles: when this broker goes while it lives, the service starts another, which takes them back (Reclaim) before
 * anything else is asked of it, so exits, Stop, job evidence and custody go on; one no broker could take back stays for any
 * later one. A process created and not resumed is ended on every way out of its start, and one made is told ("made")
 * before it runs, and the copy of its job here as soon as that is made ("job-held"), so a broker that goes before it
 * answers leaves both to the next. Only a start or a take-back that is not answered in time ends a broker as stuck, and
 * only while everything it holds would be taken back by the next one (replaceable: never while it holds a Terminal-panel
 * shell, a Local Strata command or a local MCP server, which end with it, nor the job of a runtime Node's spawn started);
 * one kept that way sends later starts to Node's spawn until it answers the start it left (wedged), and is ended once the
 * next one would take back all it holds. Any other request that times out fails by itself, as it always did. Requests are
 * read and parsed inside the C# (Run), never as PowerShell values, so module logging or a transcript never sees a start's
 * command line or environment; the calls that can wait answer from threads of their own, so a terminate or a start never
 * queues behind them.
 */
export type JobRole = 'runtime' | 'fs-helper' | 'mxc-launcher' | 'other';
export interface JobMember {
  pid: number; createdAt: string; executable?: string; parent?: number; parentAlive?: boolean | null;
  cpu?: string; role: JobRole; appContainer?: boolean | null; state: 'running' | 'inaccessible';
}
export interface JobSnapshot { attached: boolean; runtimeAlive?: boolean; members: JobMember[]; error?: string }
export type EndResult = 'gone' | 'same' | 'not-member' | 'reused' | 'inaccessible' | 'detached' | 'refused' | 'not-helper';
// Twice the largest sampled workload (OpenCode and git) in the two native probe jobs.
export const OPEN_CODE_PROBE_PROCESS_LIMIT = 12;

/** Opted-in probe accounting. Kernel totals include console hosts, the classified snapshot identifies them separately. */
export interface OpenCodeProbeMeasurement {
  rootPid: number; limit: number; peakActive: number; rootAtPeak: boolean; descendantsAtPeak: number; consoleHostsAtPeak: number;
  kernelPeakActive: number; total: number; finalActive: number; limitTerminated: number; samples: number; failedSamples: number; incompletePidSamples: number;
}

const SOURCE = String.raw`
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;
public static class AOSRuntimeJobs {
  const uint TERMINATE = 0x0001, SET_QUOTA = 0x0100, QUERY_LIMITED = 0x1000, SYNCHRONIZE = 0x00100000;
  [StructLayout(LayoutKind.Sequential)] struct IO_COUNTERS { public ulong a, b, c, d, e, f; }
  [StructLayout(LayoutKind.Sequential)] struct BASIC_LIMIT { public long PerProcessUserTimeLimit; public long PerJobUserTimeLimit; public uint LimitFlags; public UIntPtr MinimumWorkingSetSize; public UIntPtr MaximumWorkingSetSize; public uint ActiveProcessLimit; public UIntPtr Affinity; public uint PriorityClass; public uint SchedulingClass; }
  [StructLayout(LayoutKind.Sequential)] struct EXTENDED_LIMIT { public BASIC_LIMIT Basic; public IO_COUNTERS Io; public UIntPtr ProcessMemoryLimit; public UIntPtr JobMemoryLimit; public UIntPtr PeakProcessMemoryUsed; public UIntPtr PeakJobMemoryUsed; }
  [StructLayout(LayoutKind.Sequential)] struct BASIC_INFO { public IntPtr ExitStatus; public IntPtr Peb; public IntPtr Affinity; public IntPtr BasePriority; public IntPtr UniqueProcessId; public IntPtr InheritedFromUniqueProcessId; }
  [StructLayout(LayoutKind.Sequential)] struct JOB_ACCOUNTING {
    public long TotalUserTime, TotalKernelTime, ThisPeriodTotalUserTime, ThisPeriodTotalKernelTime;
    public uint TotalPageFaultCount, TotalProcesses, ActiveProcesses, TotalTerminatedProcesses;
  }
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetProcessTimes(IntPtr h, out long created, out long exited, out long kernel, out long user);
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern bool QueryFullProcessImageName(IntPtr h, uint flags, StringBuilder name, ref uint size);
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr attrs, string name);
  [DllImport("kernel32.dll")] static extern void SetLastError(uint error);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int cls, ref EXTENDED_LIMIT info, int len);
  [StructLayout(LayoutKind.Sequential)] struct PORT_INFO { public IntPtr Key; public IntPtr Port; }
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int cls, ref PORT_INFO info, int len);
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr CreateIoCompletionPort(IntPtr file, IntPtr existing, UIntPtr key, uint threads);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetQueuedCompletionStatus(IntPtr port, out uint bytes, out UIntPtr key, out IntPtr overlapped, uint ms);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool result);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr job, int cls, IntPtr info, int len, out int ret);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr job, int cls, out JOB_ACCOUNTING info, int len, out int ret);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool TerminateProcess(IntPtr h, uint code);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool TerminateJobObject(IntPtr job, uint code);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr h, uint ms);
  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr h, int cls, ref BASIC_INFO info, int len, out int ret);
  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr h, int cls, IntPtr info, int len, out int ret);
  [DllImport("shell32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern IntPtr CommandLineToArgvW(string cmd, out int argc);
  [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr p);
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool OpenProcessToken(IntPtr h, uint access, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool GetTokenInformation(IntPtr token, int cls, out uint value, int len, out int ret);
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct PROCESSENTRY32 { public uint dwSize; public uint cntUsage; public uint th32ProcessID; public IntPtr th32DefaultHeapID; public uint th32ModuleID; public uint cntThreads; public uint th32ParentProcessID; public int pcPriClassBase; public uint dwFlags; [MarshalAs(UnmanagedType.ByValTStr, SizeConst=260)] public string szExeFile; }
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode, EntryPoint="Process32FirstW")] static extern bool Process32First(IntPtr snap, ref PROCESSENTRY32 entry);
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode, EntryPoint="Process32NextW")] static extern bool Process32Next(IntPtr snap, ref PROCESSENTRY32 entry);

  // Nonce: the start's own (a runtime started here), told with its exit. Busy: calls using its handles now (With); Gone: let
  // go (Detach) while busy, its handles then closed by the last of those calls.
  class Entry { public IntPtr Job; public IntPtr Runtime; public uint Pid; public long Created; public string Exe; public IntPtr Port; public bool Hit; public bool Started; public string Nonce; public int Busy; public bool Gone; public ProbeMeasurement Measurement; }
  static readonly Dictionary<string, Entry> Jobs = new Dictionary<string, Entry>();
  // Jobs is read and written by the loop's thread, by the threads that start runtimes (Spawn) and by those of the calls that
  // wait (end, end-job, inspect), always under Gate. An entry's handles are used only while it is held (With): one let go
  // meanwhile is closed by the last call that held it, never under one.
  static readonly object Gate = new object();
  static string With(string key, string missing, Func<Entry, string> use) {
    Entry e; lock (Gate) { if (key == null || !Jobs.TryGetValue(key, out e)) return missing; e.Busy++; }
    try { return use(e); }
    finally { bool close; lock (Gate) { e.Busy--; close = e.Gone && e.Busy == 0; } if (close) CloseEntry(e); }
  }
  static void CloseEntry(Entry e) { if (e.Measurement != null) e.Measurement.Stop(); if (e.Job != IntPtr.Zero) CloseHandle(e.Job); if (e.Runtime != IntPtr.Zero) CloseHandle(e.Runtime); if (e.Port != IntPtr.Zero) CloseHandle(e.Port); }

  static string Q(string s) { if (s == null) return "null"; var b = new StringBuilder("\""); foreach (char c in s) { if (c == '"' || c == '\\') b.Append('\\').Append(c); else if (c < 32) b.Append("\\u").Append(((int)c).ToString("x4")); else b.Append(c); } return b.Append('"').ToString(); }
  static string Image(IntPtr h) { var sb = new StringBuilder(32768); uint n = 32768; return QueryFullProcessImageName(h, 0, sb, ref n) ? sb.ToString() : null; }
  static bool Times(IntPtr h, out long created, out long cpu) { long e, k, u; created = 0; cpu = 0; if (!GetProcessTimes(h, out created, out e, out k, out u)) return false; cpu = k + u; return true; }
  static bool Same(IntPtr h, long created, string exe) { long c, cpu; if (!Times(h, out c, out cpu)) return false; var img = Image(h); return c == created && img != null && string.Equals(img, exe, StringComparison.OrdinalIgnoreCase); }
  // The exact Codex helper argument vector; the command line itself never leaves this method.
  static string Role(IntPtr h) {
    int size = 65536; IntPtr buf = Marshal.AllocHGlobal(size);
    try {
      int ret; if (NtQueryInformationProcess(h, 60, buf, size, out ret) != 0) return null;
      int length = Marshal.ReadInt16(buf, 0) & 0xffff; IntPtr text = Marshal.ReadIntPtr(buf, IntPtr.Size);
      if (text == IntPtr.Zero || length == 0) return "other";
      string line = Marshal.PtrToStringUni(text, length / 2); int argc; IntPtr argv = CommandLineToArgvW(line, out argc);
      if (argv == IntPtr.Zero) return null;
      try {
        string first = argc > 1 ? Marshal.PtrToStringUni(Marshal.ReadIntPtr(argv, IntPtr.Size)) : null;
        if (argc == 2 && first == "--codex-run-as-fs-helper") return "fs-helper";
        if (argc >= 2 && first == "--__codex-windows-mxc") return "mxc-launcher";
        return "other";
      } finally { LocalFree(argv); }
    } finally { Marshal.FreeHGlobal(buf); }
  }
  static string AppContainer(IntPtr h) { IntPtr t; if (!OpenProcessToken(h, 0x0008, out t)) return "null"; try { uint v; int r; return GetTokenInformation(t, 29, out v, 4, out r) ? (v != 0 ? "true" : "false") : "null"; } finally { CloseHandle(t); } }
  static string Parent(IntPtr h, long created, out uint parent) {
    parent = 0; var info = new BASIC_INFO(); int r;
    if (NtQueryInformationProcess(h, 0, ref info, Marshal.SizeOf(typeof(BASIC_INFO)), out r) != 0) return "null";
    parent = (uint)info.InheritedFromUniqueProcessId.ToInt64();
    IntPtr p = OpenProcess(QUERY_LIMITED | SYNCHRONIZE, false, parent);
    if (p == IntPtr.Zero) return Marshal.GetLastWin32Error() == 87 ? "false" : "null";
    try { long pc, cpu; if (!Times(p, out pc, out cpu)) return "null"; if (WaitForSingleObject(p, 0) == 0) return "false"; return pc <= created ? "true" : "false"; } finally { CloseHandle(p); }
  }
  static string Describe(uint pid, Entry e) { return Describe(pid, e, false); }
  // liveOnly: a member that has already exited is no longer part of the job's evidence (null).
  static string Describe(uint pid, Entry e, bool liveOnly) {
    IntPtr h = OpenProcess(QUERY_LIMITED | SYNCHRONIZE, false, pid);
    if (h == IntPtr.Zero && liveOnly && Marshal.GetLastWin32Error() == 87) return null;
    if (h == IntPtr.Zero) return "{\"pid\":" + pid + ",\"createdAt\":\"0\",\"role\":\"other\",\"state\":\"inaccessible\"}";
    try {
      if (liveOnly && WaitForSingleObject(h, 0) == 0) return null;
      long created, cpu; if (!Times(h, out created, out cpu)) return "{\"pid\":" + pid + ",\"createdAt\":\"0\",\"role\":\"other\",\"state\":\"inaccessible\"}";
      string exe = Image(h); uint parent; string parentAlive = Parent(h, created, out parent);
      string role = e != null && pid == e.Pid && created == e.Created ? "runtime" : (Role(h) ?? "other");
      return "{\"pid\":" + pid + ",\"createdAt\":\"" + created + "\",\"executable\":" + Q(exe) + ",\"parent\":" + parent + ",\"parentAlive\":" + parentAlive + ",\"cpu\":\"" + cpu + "\",\"role\":\"" + role + "\",\"appContainer\":" + AppContainer(h) + ",\"state\":\"running\"}";
    } finally { CloseHandle(h); }
  }

  // A child this service has just spawned: its image must be the executable that was started and its parent must be
  // the calling service process (created before it). Then the job is attached before any request reaches the child.
  public static string Own(string key, uint pid, string exe, uint owner) { return OwnWith(key, pid, exe, owner, 0x800); }
  // A Terminal-panel session's shell (Herdr H5, 2026-11-07): the same checks and attach, with kill-on-close added, so its
  // tree ends when this broker's handle closes (Quit, or a service that stopped without Quit). Never used for runtimes.
  public static string OwnTerminal(string key, uint pid, string exe, uint owner) { return OwnWith(key, pid, exe, owner, 0x800 | 0x2000, 0); }
  // A Local Strata command's shell (2026-11-11): the terminal's attach and kill-on-close (BREAKAWAY_OK kept, as there), and at
  // most limit processes alive at once in its job (JOB_OBJECT_LIMIT_ACTIVE_PROCESS); a completion port tells LimitHit when
  // a start was refused for it.
  public static string OwnCommand(string key, uint pid, string exe, uint owner, uint limit) { return limit == 0 ? "{\"result\":\"failed\",\"code\":-2}" : OwnWith(key, pid, exe, owner, 0x800 | 0x2000 | 0x8, limit); }
  static string OwnWith(string key, uint pid, string exe, uint owner, uint flags) { return OwnWith(key, pid, exe, owner, flags, 0); }
  static string OwnWith(string key, uint pid, string exe, uint owner, uint flags, uint limit) {
    if (Fault == "slow-attach") Thread.Sleep(4000);
    lock (Gate) { if (Jobs.ContainsKey(key) || Starting.ContainsKey(key)) return "{\"result\":\"exists\"}"; }
    IntPtr h = OpenProcess(TERMINATE | SET_QUOTA | QUERY_LIMITED | SYNCHRONIZE, false, pid);
    if (h == IntPtr.Zero) return "{\"result\":\"inaccessible\"}";
    long created, cpu; string img = Image(h); uint parent;
    if (!Times(h, out created, out cpu) || img == null || !SameFile(img, exe) || Parent(h, created, out parent) != "true" || parent != owner) { CloseHandle(h); return "{\"result\":\"mismatch\"}"; }
    if (WaitForSingleObject(h, 0) == 0) { CloseHandle(h); return "{\"result\":\"gone\"}"; }
    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    if (job == IntPtr.Zero) { CloseHandle(h); return "{\"result\":\"failed\",\"code\":" + Marshal.GetLastWin32Error() + "}"; }
    var info = new EXTENDED_LIMIT(); info.Basic.LimitFlags = flags; // runtimes: BREAKAWAY_OK only (an explicit breakaway request still works; no kill-on-close)
    if (limit > 0) info.Basic.ActiveProcessLimit = limit;
    IntPtr port = IntPtr.Zero;
    if (limit > 0) {
      port = CreateIoCompletionPort(new IntPtr(-1), IntPtr.Zero, UIntPtr.Zero, 1);
      var link = new PORT_INFO { Key = job, Port = port };
      if (port == IntPtr.Zero || !SetInformationJobObject(job, 7, ref link, Marshal.SizeOf(typeof(PORT_INFO)))) { int err = Marshal.GetLastWin32Error(); if (port != IntPtr.Zero) CloseHandle(port); CloseHandle(job); CloseHandle(h); return "{\"result\":\"failed\",\"code\":" + err + "}"; }
    }
    if (!SetInformationJobObject(job, 9, ref info, Marshal.SizeOf(typeof(EXTENDED_LIMIT))) || !AssignProcessToJobObject(job, h)) { int err = Marshal.GetLastWin32Error(); if (port != IntPtr.Zero) CloseHandle(port); CloseHandle(job); CloseHandle(h); return "{\"result\":\"failed\",\"code\":" + err + "}"; }
    bool member; if (!IsProcessInJob(h, job, out member) || !member) { if (port != IntPtr.Zero) CloseHandle(port); CloseHandle(job); CloseHandle(h); return "{\"result\":\"failed\",\"code\":-1}"; }
    var entry = new Entry { Job = job, Runtime = h, Pid = pid, Created = created, Exe = img, Port = port }; lock (Gate) Jobs[key] = entry;
    int adopted, missed; Adopt(entry, out adopted, out missed);
    return "{\"result\":\"attached\",\"createdAt\":\"" + created + "\",\"executable\":" + Q(img) + ",\"adopted\":" + adopted + ",\"missed\":" + missed + "}";
  }
  static List<uint> Children(uint parent) {
    IntPtr snap = CreateToolhelp32Snapshot(0x2, 0); if (snap == IntPtr.Zero || snap == new IntPtr(-1)) return null;
    var list = new List<uint>();
    try { var p = new PROCESSENTRY32(); p.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32)); if (Process32First(snap, ref p)) do { if (p.th32ParentProcessID == parent && p.th32ProcessID != parent) list.Add(p.th32ProcessID); } while (Process32Next(snap, ref p)); }
    finally { CloseHandle(snap); }
    return list;
  }
  // Descendants the runtime started before its job was attached (Claude can start stdio MCP servers during
  // initialisation): breadth first by parent chain, each process assigned before its own children are listed, so a child
  // born meanwhile is either listed or already inherits the job. A candidate created before its parent is a reused PID and
  // is skipped. Bounded at 64 processes. A descendant whose parent already exited cannot be found this way (missed is
  // what could not be opened or assigned).
  static void Adopt(Entry e, out int adopted, out int missed) {
    adopted = 0; missed = 0; var queue = new Queue<KeyValuePair<uint, long>>(); var seen = new HashSet<uint>();
    queue.Enqueue(new KeyValuePair<uint, long>(e.Pid, e.Created)); seen.Add(e.Pid);
    while (queue.Count > 0) {
      var node = queue.Dequeue(); var kids = Children(node.Key); if (kids == null) { missed++; continue; }
      foreach (uint kid in kids) {
        if (seen.Contains(kid) || seen.Count > 64) continue; seen.Add(kid);
        IntPtr h = OpenProcess(TERMINATE | SET_QUOTA | QUERY_LIMITED | SYNCHRONIZE, false, kid);
        if (h == IntPtr.Zero) { missed++; continue; }
        try {
          long c, cpu; if (!Times(h, out c, out cpu) || c < node.Value || WaitForSingleObject(h, 0) == 0) continue;
          bool member; if (!IsProcessInJob(h, e.Job, out member)) { missed++; continue; }
          if (!member) { if (!AssignProcessToJobObject(e.Job, h)) { missed++; continue; } adopted++; }
          queue.Enqueue(new KeyValuePair<uint, long>(kid, c));
        } finally { CloseHandle(h); }
      }
    }
  }
  // What the job's live members started outside it (the kept-shells proof, real turns of 2026-11-20). A runtime's job allows
  // breakaway (BREAKAWAY_OK), and Git Bash asks for it on every native program it starts (Cygwin's spawn adds
  // CREATE_BREAKAWAY_FROM_JOB whenever its own job allows breakaway): a Claude Bash shell's ping ran in no job, so it was
  // not named at the turn's end, and Stop, archive and Quit ended its bash.exe wrappers and said the command had ended
  // while ping ran on. Here each live member's children that are not in this job, created after that member (so a reused
  // number is skipped), are assigned to it, breadth first, each before its own children are listed, at most 64. A member is
  // alive while it is listed, so its number cannot have been reused. One that cannot be assigned (in a job outside this
  // one's chain) is missed; one whose parent already exited cannot be found this way.
  static void AdoptFromMembers(Entry e, out int adopted, out int missed) {
    adopted = 0; missed = 0; var queue = new Queue<KeyValuePair<uint, long>>(); var seen = new HashSet<uint>();
    int size = 8 + IntPtr.Size * 4096; IntPtr buf = Marshal.AllocHGlobal(size);
    try {
      int ret; if (!QueryInformationJobObject(e.Job, 3, buf, size, out ret)) { missed++; return; }
      int count = Marshal.ReadInt32(buf, 4);
      for (int i = 0; i < count; i++) {
        uint pid = (uint)Marshal.ReadIntPtr(buf, 8 + i * IntPtr.Size).ToInt64();
        IntPtr h = OpenProcess(QUERY_LIMITED | SYNCHRONIZE, false, pid); if (h == IntPtr.Zero) continue;
        try { long c, cpu; if (WaitForSingleObject(h, 0) != 0 && Times(h, out c, out cpu) && seen.Add(pid)) queue.Enqueue(new KeyValuePair<uint, long>(pid, c)); } finally { CloseHandle(h); }
      }
    } finally { Marshal.FreeHGlobal(buf); }
    int roots = seen.Count;
    while (queue.Count > 0) {
      var node = queue.Dequeue(); var kids = Children(node.Key); if (kids == null) { missed++; continue; }
      foreach (uint kid in kids) {
        if (seen.Contains(kid) || seen.Count >= roots + 64) continue; seen.Add(kid);
        IntPtr h = OpenProcess(TERMINATE | SET_QUOTA | QUERY_LIMITED | SYNCHRONIZE, false, kid);
        if (h == IntPtr.Zero) { missed++; continue; }
        try {
          long c, cpu; if (!Times(h, out c, out cpu) || c < node.Value || WaitForSingleObject(h, 0) == 0) continue;
          bool member; if (!IsProcessInJob(h, e.Job, out member)) { missed++; continue; }
          if (!member) { if (!AssignProcessToJobObject(e.Job, h)) { missed++; continue; } adopted++; }
          queue.Enqueue(new KeyValuePair<uint, long>(kid, c));
        } finally { CloseHandle(h); }
      }
    }
  }
  public static string AdoptMembers(string key) {
    return With(key, "{\"result\":\"detached\"}", e => {
      if (e.Job == IntPtr.Zero) return "{\"result\":\"detached\"}";
      int adopted, missed; AdoptFromMembers(e, out adopted, out missed);
      return "{\"result\":\"adopted\",\"adopted\":" + adopted + ",\"missed\":" + missed + "}";
    });
  }
  // Once more, right before input (claude.ts): whatever the runtime started while it initialised.
  public static string AdoptNow(string key) {
    return With(key, "{\"result\":\"detached\"}", e => {
      if (e.Job == IntPtr.Zero) return "{\"result\":\"detached\"}";
      if (WaitForSingleObject(e.Runtime, 0) == 0) return "{\"result\":\"gone\"}";
      int adopted, missed; Adopt(e, out adopted, out missed);
      return "{\"result\":\"adopted\",\"adopted\":" + adopted + ",\"missed\":" + missed + "}";
    });
  }
  public static string Members(string key) {
    return With(key, "{\"attached\":false,\"members\":[]}", e => {
      if (e.Job == IntPtr.Zero) return "{\"attached\":false,\"members\":[]}";
      int size = 8 + IntPtr.Size * 4096; IntPtr buf = Marshal.AllocHGlobal(size);
      try {
        int ret; if (!QueryInformationJobObject(e.Job, 3, buf, size, out ret)) return "{\"attached\":true,\"members\":[],\"error\":\"query " + Marshal.GetLastWin32Error() + "\"}";
        int count = Marshal.ReadInt32(buf, 4); var sb = new StringBuilder();
        sb.Append("{\"attached\":true,\"runtimeAlive\":").Append(WaitForSingleObject(e.Runtime, 0) != 0 ? "true" : "false").Append(",\"members\":[");
        bool first = true;
        for (int i = 0; i < count; i++) { string d = Describe((uint)Marshal.ReadIntPtr(buf, 8 + i * IntPtr.Size).ToInt64(), e, true); if (d == null) continue; if (!first) sb.Append(','); first = false; sb.Append(d); }
        return sb.Append("]}").ToString();
      } finally { Marshal.FreeHGlobal(buf); }
    });
  }
  // requireHelper: only an exact Codex file helper may be ended this way (identity recorded from this job earlier).
  public static string End(string key, uint pid, string createdText, string exe, bool requireHelper) {
    string held = With(key, null, e => EndOne(e, pid, createdText, exe, requireHelper));
    if (held != null) return held;
    if (!requireHelper) return "{\"result\":\"detached\"}";
    return EndOne(null, pid, createdText, exe, requireHelper);
  }
  static string EndOne(Entry e, uint pid, string createdText, string exe, bool requireHelper) {
    IntPtr h = OpenProcess(TERMINATE | QUERY_LIMITED | SYNCHRONIZE, false, pid);
    if (h == IntPtr.Zero) return "{\"result\":\"" + (Marshal.GetLastWin32Error() == 87 ? "gone" : "inaccessible") + "\"}";
    try {
      if (e != null) { bool member; if (e.Job == IntPtr.Zero || !IsProcessInJob(h, e.Job, out member) || !member) return "{\"result\":\"not-member\"}"; }
      // an ended member something still holds answers its creation time and its end, never its image (Inspect, below)
      long c, cpu; if (!Times(h, out c, out cpu) || c != long.Parse(createdText)) return "{\"result\":\"reused\"}";
      if (WaitForSingleObject(h, 0) == 0) return "{\"result\":\"gone\"}";
      if (!Same(h, long.Parse(createdText), exe)) return "{\"result\":\"reused\"}";
      if (requireHelper && Role(h) != "fs-helper") return "{\"result\":\"not-helper\"}";
      if (!TerminateProcess(h, 1)) return "{\"result\":\"" + (WaitForSingleObject(h, 0) == 0 ? "gone" : "refused") + "\"}";
      return "{\"result\":\"" + (WaitForSingleObject(h, 5000) == 0 ? "gone" : "same") + "\"}";
    } finally { CloseHandle(h); }
  }
  public static string Describe(uint pid) { return Describe(pid, null); }
  // One process identity through a handle held for this call, as windows-process.ts's one-shot script did (it compiled
  // this in a fresh PowerShell per turn): creation time and image, compared with the expected identity when one is given;
  // end terminates only that exact process and waits up to 3 s for it.
  // The order (open fault 1, 2026-11-23, measured by scripts/identity-probe.ts): a process that has ended but that something
  // still holds (for up to about 0.4 s after this service saw it close, under load, most likely its console host; this
  // service itself before it has seen the exit) answers its creation time, its end and its exit code, never its image (ERROR_GEN_FAILURE,
  // 31). So the creation time is compared and the end looked at before the image is read: a number held by a process created
  // at another time is not the recorded process (reused: a live process's number is its own, so the recorded one has gone),
  // and a process that has ended is gone, whichever it is. Only a live process needs its image read, and only a live
  // process with the exact identity is ever 'same' or ended. Before, both read as inaccessible, so a provably ended kept
  // process turned unproven and held its folder.
  static string Id(uint pid, long created, string img) { return "{\"pid\":" + pid + ",\"createdAt\":\"" + created + "\",\"executable\":" + Q(img) + "}"; }
  static string Seen(string state, uint pid, long created, string img) { return img == null ? "{\"state\":\"" + state + "\"}" : "{\"state\":\"" + state + "\",\"identity\":" + Id(pid, created, img) + "}"; }
  public static string Inspect(uint pid, string createdText, string exe, bool end) {
    if (Fault == "slow-inspect") Thread.Sleep(30000);
    IntPtr h = OpenProcess(QUERY_LIMITED | SYNCHRONIZE | (end ? TERMINATE : 0), false, pid);
    if (h == IntPtr.Zero) return "{\"state\":\"" + (Marshal.GetLastWin32Error() == 87 ? "gone" : "inaccessible") + "\"}";
    try {
      long created, cpu;
      if (!Times(h, out created, out cpu)) return "{\"state\":\"inaccessible\"}";
      bool expected = !string.IsNullOrEmpty(createdText);
      if (expected && created.ToString() != createdText) return Seen("reused", pid, created, Image(h));
      if (WaitForSingleObject(h, 0) == 0) return Seen("gone", pid, created, Image(h));
      string img = Image(h);
      if (img == null) return "{\"state\":\"inaccessible\"}";
      string id = Id(pid, created, img);
      if (expected && !string.Equals(img, exe, StringComparison.OrdinalIgnoreCase)) return "{\"state\":\"reused\",\"identity\":" + id + "}";
      if (end) {
        if (!expected || string.IsNullOrEmpty(exe)) return "{\"state\":\"inaccessible\",\"identity\":" + id + "}";
        // one that ended between the look and the end is gone, not refused
        if (!TerminateProcess(h, 1)) return "{\"state\":\"" + (WaitForSingleObject(h, 0) == 0 ? "gone" : "inaccessible") + "\",\"identity\":" + id + "}";
        if (WaitForSingleObject(h, 3000) == 0) return "{\"state\":\"gone\",\"identity\":" + id + "}";
      }
      return "{\"state\":\"same\",\"identity\":" + id + "}";
    } finally { CloseHandle(h); }
  }
  static int Active(IntPtr job) {
    IntPtr buf = Marshal.AllocHGlobal(48);
    try { int ret; return QueryInformationJobObject(job, 1, buf, 48, out ret) ? Marshal.ReadInt32(buf, 40) : -1; } finally { Marshal.FreeHGlobal(buf); }
  }
  const int OpenCodeProbeLimit = ${OPEN_CODE_PROBE_PROCESS_LIMIT};
  static readonly bool MeasureOpenCodeProbe = Environment.GetEnvironmentVariable("AOS_OPENCODE_PROBE_MEASURE") == "1";

  // One sampler for an opted-in probe job only. Its first read sees the suspended root. Use a bounded number of
  // one-shot timer reads, faster during startup. EndJob adds a pre-termination and a final read while the handle is held.
  sealed class ProbeMeasurement {
    const int MaxListed = 64;
    readonly object gate = new object();
    readonly Entry entry;
    readonly Timer timer;
    readonly StringBuilder image = new StringBuilder(32768);
    readonly string conhost = System.IO.Path.Combine(Environment.SystemDirectory, "conhost.exe");
    bool stopped;
    int ticks, samples, failedSamples, incompletePidSamples;
    int peak, consoleHostsAtPeak;
    bool rootAtPeak;
    uint kernelPeak;
    public ProbeMeasurement(Entry owner) {
      entry = owner;
      JOB_ACCOUNTING info; Read(out info);
      timer = new Timer(Tick, null, Timeout.Infinite, Timeout.Infinite);
      timer.Change(100, Timeout.Infinite);
    }
    bool Read(out JOB_ACCOUNTING info) {
      int ret;
      if (!QueryInformationJobObject(entry.Job, 1, out info, Marshal.SizeOf(typeof(JOB_ACCOUNTING)), out ret)) { failedSamples++; return false; }
      samples++; kernelPeak = Math.Max(kernelPeak, info.ActiveProcesses);
      if (info.ActiveProcesses > 0) {
        try { ReadPids(); } catch (Exception) { incompletePidSamples++; }
      }
      return true;
    }
    // The kernel's raw ActiveProcesses can exceed the limit when Windows adds console hosts. Count one PID-list
    // observation at a time, after confirming each identity is still a live job member. Churn can only lower this count.
    void ReadPids() {
      int capacity = 8 + MaxListed * IntPtr.Size;
      IntPtr list = Marshal.AllocHGlobal(capacity);
      try {
        int bytes;
        if (!QueryInformationJobObject(entry.Job, 3, list, capacity, out bytes)) { incompletePidSamples++; return; }
        int length = Marshal.ReadInt32(list, 4), count = 0, hosts = 0;
        if (length < 0 || length > MaxListed) { incompletePidSamples++; return; }
        bool root = false, incomplete = length != Marshal.ReadInt32(list, 0);
        for (int i = 0; i < length; i++) {
          uint pid = (uint)Marshal.ReadIntPtr(list, 8 + IntPtr.Size * i).ToInt64();
          IntPtr process = OpenProcess(QUERY_LIMITED | SYNCHRONIZE, false, pid);
          if (process == IntPtr.Zero) { incomplete = true; continue; }
          try {
            bool member;
            if (WaitForSingleObject(process, 0) != 258 || !IsProcessInJob(process, entry.Job, out member) || !member) { incomplete = true; continue; }
            if (pid == entry.Pid) {
              long created, cpu;
              if (!Times(process, out created, out cpu)) { incomplete = true; continue; }
              if (created == entry.Created) { root = true; count++; continue; }
            }
            uint size = (uint)image.Capacity; image.Length = 0;
            if (!QueryFullProcessImageName(process, 0, image, ref size)) { incomplete = true; continue; }
            string exe = image.ToString();
            if (exe.EndsWith("\\conhost.exe", StringComparison.OrdinalIgnoreCase) && SameFile(exe, conhost)) hosts++;
            else count++;
          } finally { CloseHandle(process); }
        }
        if (incomplete) incompletePidSamples++;
        if (count > peak || (count == peak && hosts > consoleHostsAtPeak)) {
          peak = count; rootAtPeak = root; consoleHostsAtPeak = hosts;
        }
      } finally { Marshal.FreeHGlobal(list); }
    }
    void Tick(object state) {
      lock (gate) {
        if (stopped) return;
        JOB_ACCOUNTING info; Read(out info);
        if (++ticks < 120) timer.Change(ticks < 40 ? 100 : 1500, Timeout.Infinite);
      }
    }
    public void BeforeEnd() { lock (gate) { if (!stopped) { JOB_ACCOUNTING info; Read(out info); } } }
    public void Stop() { lock (gate) { if (!stopped) { stopped = true; timer.Dispose(); } } }
    public string Finish(uint pid) {
      lock (gate) {
        JOB_ACCOUNTING info;
        if (stopped) return "";
        bool read = Read(out info);
        Stop();
        if (!read) return "";
        return ",\"measurement\":{\"rootPid\":" + pid + ",\"limit\":" + OpenCodeProbeLimit + ",\"peakActive\":" + peak +
          ",\"rootAtPeak\":" + (rootAtPeak ? "true" : "false") + ",\"descendantsAtPeak\":" + (peak - (rootAtPeak ? 1 : 0)) +
          ",\"consoleHostsAtPeak\":" + consoleHostsAtPeak + ",\"kernelPeakActive\":" + kernelPeak +
          ",\"total\":" + info.TotalProcesses + ",\"finalActive\":" + info.ActiveProcesses + ",\"limitTerminated\":" + info.TotalTerminatedProcesses +
          ",\"samples\":" + samples + ",\"failedSamples\":" + failedSamples + ",\"incompletePidSamples\":" + incompletePidSamples + "}";
      }
    }
  }
  // Forced ends only (Stop, Quit, the watchdog): every process of this generation's job at once, the runtime with what it
  // started. remaining is the job's active count after up to 5 s (-1 when it could not be read). adopt (a runtime's job and a
  // kept process's, never a Terminal-panel shell's): what its live members started outside it is brought in first
  // (AdoptFromMembers), so a Git Bash shell's program ends with its bash; adopted says how many.
  public static string EndJob(string key, bool adopt) {
    return With(key, "{\"result\":\"detached\"}", e => {
      if (e.Job == IntPtr.Zero) return "{\"result\":\"detached\"}";
      int adopted = 0, missed = 0; if (adopt) AdoptFromMembers(e, out adopted, out missed);
      if (e.Measurement != null) e.Measurement.BeforeEnd();
      if (!TerminateJobObject(e.Job, 1)) return "{\"result\":\"refused\",\"code\":" + Marshal.GetLastWin32Error() + "}";
      int left = -1; for (int i = 0; i < 50; i++) { left = Active(e.Job); if (left == 0) break; System.Threading.Thread.Sleep(100); }
      string measurement = e.Measurement == null || left != 0 ? "" : e.Measurement.Finish(e.Pid);
      return "{\"result\":\"ended\",\"remaining\":" + left + ",\"adopted\":" + adopted + measurement + "}";
    });
  }
  // Lets an entry go and, for a runtime started here, the copies of its handles the service holds (svcProcess and svcJob are
  // their values there, told by the service, which forgets them as it asks: none is ever closed twice).
  public static string Detach(string key, long svcProcess, long svcJob) {
    Entry e; bool close = false;
    lock (Gate) { if (Jobs.TryGetValue(key, out e)) { Jobs.Remove(key); e.Gone = true; close = e.Busy == 0; } }
    if (close) CloseEntry(e);
    CloseInService(svcProcess); CloseInService(svcJob);
    return "{\"result\":\"detached\"}";
  }
  public static string Detach(string key) { return Detach(key, 0, 0); }
  // Whether a start in this command's job was refused at its process limit (JOB_OBJECT_MSG_ACTIVE_PROCESS_LIMIT, 3) since it
  // was attached: the port's messages are read without waiting, a bounded number per call, and a hit is remembered.
  public static string LimitHit(string key) {
    return With(key, "{\"result\":\"detached\"}", e => {
      if (e.Port == IntPtr.Zero) return "{\"result\":\"detached\"}";
      uint message; UIntPtr k; IntPtr data;
      for (int i = 0; i < 4096 && GetQueuedCompletionStatus(e.Port, out message, out k, out data, 0); i++) if (message == 3) e.Hit = true;
      return "{\"result\":\"" + (e.Hit ? "hit" : "no") + "\"}";
    });
  }
  // A terminal shell that exited by itself (Herdr H5): kill-on-close is cleared first, so closing the handle leaves what it
  // started running, as before jobs. When it cannot be cleared the handle is kept (it ends with the broker).
  public static string Release(string key) {
    string r = With(key, "{\"result\":\"detached\"}", e => {
      var info = new EXTENDED_LIMIT(); info.Basic.LimitFlags = 0x800;
      if (!SetInformationJobObject(e.Job, 9, ref info, Marshal.SizeOf(typeof(EXTENDED_LIMIT)))) return "{\"result\":\"kept\",\"code\":" + Marshal.GetLastWin32Error() + "}";
      return "{\"result\":\"released\"}";
    });
    if (r == "{\"result\":\"released\"}") Detach(key);
    return r;
  }

  // ---- Runtime starts (spawn package, 2026-11-13; its review the same day): see the header of runtime-job.ts ----
  [StructLayout(LayoutKind.Sequential)] struct STARTUPINFO { public int cb; public IntPtr lpReserved, lpDesktop, lpTitle; public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags; public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError; }
  [StructLayout(LayoutKind.Sequential)] struct STARTUPINFOEX { public STARTUPINFO StartupInfo; public IntPtr lpAttributeList; }
  [StructLayout(LayoutKind.Sequential)] struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }
  [StructLayout(LayoutKind.Sequential)] struct FILE_ID_INFO { public ulong VolumeSerialNumber; public ulong IdLow; public ulong IdHigh; }
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern bool CreateProcessW(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFOEX si, out PROCESS_INFORMATION pi);
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr sa, uint disposition, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetFileInformationByHandleEx(IntPtr h, int cls, out FILE_ID_INFO info, int size);
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern bool WaitNamedPipeW(string name, uint ms);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetNamedPipeServerProcessId(IntPtr pipe, out uint pid);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool WriteFile(IntPtr h, byte[] data, int n, out int written, IntPtr overlapped);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool DuplicateHandle(IntPtr sourceProcess, IntPtr source, IntPtr targetProcess, out IntPtr target, uint access, bool inherit, uint options);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll")] static extern uint GetProcessId(IntPtr h);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value, IntPtr size, IntPtr previous, IntPtr returned);
  [DllImport("kernel32.dll")] static extern void DeleteProcThreadAttributeList(IntPtr list);
  [DllImport("kernel32.dll", SetLastError=true)] static extern uint ResumeThread(IntPtr thread);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr h, out uint code);
  const uint GENERIC_READ = 0x80000000, GENERIC_WRITE = 0x40000000, FILE_READ_ATTRIBUTES = 0x80, FILE_WRITE_ATTRIBUTES = 0x100, PROCESS_DUP_HANDLE = 0x0040;
  // Starts in progress, by key: true once cancelled (terminate before the runtime was resumed). Under Gate.
  static readonly Dictionary<string, bool> Starting = new Dictionary<string, bool>();
  static IntPtr Lifetime = IntPtr.Zero;
  // The service (this broker's parent, checked in Run), opened to hold handles there: the lifetime job's, and each started
  // runtime's process and job. Zero when it could not be opened or is not the parent: then no runtime is started here.
  static IntPtr Service = IntPtr.Zero;
  static uint ServicePid;
  // For the tests of the failure paths only (runtime-starter.test.ts): one stage of every start fails or hangs, named by
  // AOS_JOB_FAULT, which the service sets only for a broker a test constructs with it; the service's own never has it.
  static readonly string Fault = Environment.GetEnvironmentVariable("AOS_JOB_FAULT") ?? "";
  sealed class ProcessWait : WaitHandle { public ProcessWait(IntPtr h) { SafeWaitHandle = new SafeWaitHandle(h, true); } }
  // A registered wait that nothing references can be finalized, and finalizing it unregisters the wait: its exit would never
  // be told. Each is held here (under Gate) until it has fired.
  sealed class Watch { public ProcessWait Wait; public RegisteredWaitHandle Registered; }
  static readonly HashSet<Watch> Watches = new HashSet<Watch>();
  static readonly object Out = new object();
  // Each line goes out whole, from any thread. An output that cannot be written (the service gone) is no reason to throw on a
  // thread other than the loop's, which would end this broker.
  static void Emit(string line) { try { lock (Out) { Console.Out.WriteLine(line); Console.Out.Flush(); } } catch (Exception) { } }
  static string Fail(string stage, int code) { return "{\"result\":\"failed\",\"stage\":\"" + stage + "\",\"code\":" + code + "}"; }
  // A copy of h in the service, never inheritable there (nothing it spawns gets it): its value there, 0 when it was not made.
  static long ToService(IntPtr h, uint access, uint options) { IntPtr there; if (Service == IntPtr.Zero || !DuplicateHandle(GetCurrentProcess(), h, Service, out there, access, false, options)) return 0; return there.ToInt64(); }
  // Closes a copy held in the service by its value there (DUPLICATE_CLOSE_SOURCE, nothing duplicated).
  static void CloseInService(long value) { IntPtr none; if (value != 0 && Service != IntPtr.Zero) DuplicateHandle(Service, new IntPtr(value), IntPtr.Zero, out none, 0, false, 1); }
  // The job every runtime this broker starts is created in: libuv's flags for a service's own children (breakaway allowed,
  // silent breakaway, no crash dialog, kill-on-close). Held here and, as a copy, in the service: it closes, and ends what is
  // in it, only when both are gone (the service exits; the broker, its child in libuv's job, ends with it), never when only
  // this broker goes while the service lives. One that cannot be held in the service is not made, and nothing starts here.
  static IntPtr LifetimeJob() {
    lock (Gate) {
      if (Lifetime != IntPtr.Zero) return Lifetime;
      if (Service == IntPtr.Zero) return IntPtr.Zero;
      IntPtr j = CreateJobObject(IntPtr.Zero, null); if (j == IntPtr.Zero) return IntPtr.Zero;
      var info = new EXTENDED_LIMIT(); info.Basic.LimitFlags = 0x800 | 0x1000 | 0x400 | 0x2000;
      if (!SetInformationJobObject(j, 9, ref info, Marshal.SizeOf(typeof(EXTENDED_LIMIT))) || ToService(j, 0, 2) == 0) { CloseHandle(j); return IntPtr.Zero; }
      Lifetime = j; return j;
    }
  }
  static IntPtr OpenPipe(string name, uint access, out int error) {
    error = 0;
    for (int i = 0; i < 40; i++) {
      IntPtr h = CreateFileW(name, access, 0, IntPtr.Zero, 3, 0, IntPtr.Zero);
      if (h != new IntPtr(-1)) return h;
      error = Marshal.GetLastWin32Error();
      if (error != 231) return h; // ERROR_PIPE_BUSY: the server's next instance is being made
      WaitNamedPipeW(name, 250);
    }
    return new IntPtr(-1);
  }
  static bool FileId(string path, out FILE_ID_INFO id) {
    id = new FILE_ID_INFO();
    IntPtr h = CreateFileW(path, FILE_READ_ATTRIBUTES, 7, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero);
    if (h == new IntPtr(-1)) return false;
    try { return GetFileInformationByHandleEx(h, 18, out id, Marshal.SizeOf(typeof(FILE_ID_INFO))); } finally { CloseHandle(h); }
  }
  // One file whatever names it (a short 8.3 name, a hard link, a link or junction on the way): its volume and its file id.
  static bool SameFile(string a, string b) {
    if (a == null || b == null) return false;
    if (string.Equals(a, b, StringComparison.OrdinalIgnoreCase)) return true;
    FILE_ID_INFO x, y;
    return FileId(a, out x) && FileId(b, out y) && x.VolumeSerialNumber == y.VolumeSerialNumber && x.IdLow == y.IdLow && x.IdHigh == y.IdHigh;
  }
  // Once, before the broker says it is ready: what the first start would otherwise compile on its way (its methods, and the
  // marshalling of each call it makes, all made here with arguments that do nothing), the request parser, and the lifetime
  // job. Measured: the first start after the broker began reached its runtime's first output 60 to 80 ms later than a spawn
  // did, the next ones not. Nothing is created but the lifetime job (with its copy in the service) and one duplicate of this
  // process's own handle, closed at once.
  public static void Warm() {
    try {
      foreach (var m in typeof(AOSRuntimeJobs).GetMethods(System.Reflection.BindingFlags.Static | System.Reflection.BindingFlags.Public | System.Reflection.BindingFlags.NonPublic)) if (!m.IsAbstract && !m.ContainsGenericParameters && (m.Attributes & System.Reflection.MethodAttributes.PinvokeImpl) == 0) System.Runtime.CompilerServices.RuntimeHelpers.PrepareMethod(m.MethodHandle);
      new System.Web.Script.Serialization.JavaScriptSerializer().DeserializeObject("{\"op\":\"warm\",\"id\":1,\"env\":[\"A=1\"],\"hide\":true}");
      IntPtr size = IntPtr.Zero; InitializeProcThreadAttributeList(IntPtr.Zero, 2, 0, ref size);
      uint pid; GetNamedPipeServerProcessId(IntPtr.Zero, out pid); uint code; GetExitCodeProcess(IntPtr.Zero, out code); ResumeThread(IntPtr.Zero); GetProcessId(IntPtr.Zero);
      int written; WriteFile(IntPtr.Zero, new byte[1], 0, out written, IntPtr.Zero);
      WaitNamedPipeW("\\\\.\\pipe\\agentic-os-none", 0);
      IntPtr none = CreateFileW("\\\\.\\pipe\\agentic-os-none", 0, 0, IntPtr.Zero, 3, 0, IntPtr.Zero); if (none != new IntPtr(-1)) CloseHandle(none);
      FILE_ID_INFO id; GetFileInformationByHandleEx(IntPtr.Zero, 18, out id, Marshal.SizeOf(typeof(FILE_ID_INFO)));
      IntPtr self; if (DuplicateHandle(GetCurrentProcess(), GetCurrentProcess(), GetCurrentProcess(), out self, 0, false, 2)) CloseHandle(self);
      var si = new STARTUPINFOEX(); si.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEX)); PROCESS_INFORMATION pi;
      // no application and an empty command line: refused before any file is looked for
      if (CreateProcessW(null, new StringBuilder(""), IntPtr.Zero, IntPtr.Zero, false, 0x4u, IntPtr.Zero, null, ref si, out pi)) { TerminateProcess(pi.hProcess, 1); CloseHandle(pi.hThread); CloseHandle(pi.hProcess); }
      LifetimeJob();
    } catch (Exception) { /* a start compiles what it needs itself */ }
  }
  // Answered by the start's own thread with the request's id; the loop writes nothing for it (null).
  public static string SpawnAsync(int id, string key, string app, string expected, string cmd, string[] env, string cwd, string pipe, string nonce, bool hide, long probeDeadline) {
    lock (Gate) { if (Jobs.ContainsKey(key) || Starting.ContainsKey(key)) return "{\"result\":\"exists\"}"; Starting[key] = false; }
    var thread = new Thread(() => {
      string r;
      try { r = Spawn(key, app, expected, cmd, env, cwd, pipe, nonce, hide, probeDeadline); }
      catch (Exception) { r = Fail("exception", -1); }
      finally { try { lock (Gate) Starting.Remove(key); } catch (Exception) { } }
      Emit("{\"id\":" + id + ",\"ok\":true,\"value\":" + r + "}");
    });
    thread.IsBackground = true; thread.Start();
    return null;
  }
  class Start { public PROCESS_INFORMATION Pi; public bool Created, Resumed; }
  // A process created here and never resumed has run no instruction: whatever the way out (a failed check, a refusal, an
  // exception), it is ended here, and the answer says that it was created and whether its end was confirmed; the service
  // starts the runtime another way only then.
  static string Spawn(string key, string app, string expected, string cmd, string[] env, string cwd, string pipe, string nonce, bool hide, long probeDeadline) {
    var s = new Start(); string r;
    try { r = SpawnIn(s, key, app, expected, cmd, env, cwd, pipe, nonce, hide, probeDeadline); }
    catch (Exception) { r = Fail("exception", -1); }
    if (s.Created && !s.Resumed) {
      bool gone = false;
      try { TerminateProcess(s.Pi.hProcess, 1); gone = WaitForSingleObject(s.Pi.hProcess, 5000) == 0; } catch (Exception) { }
      if (r.EndsWith("}")) r = r.Substring(0, r.Length - 1) + ",\"created\":true,\"pid\":" + s.Pi.dwProcessId + ",\"gone\":" + (gone ? "true" : "false") + "}";
    }
    if (probeDeadline != 0 && s.Resumed && !r.StartsWith("{\"result\":\"started\"")) {
      r = "{\"result\":\"failed\",\"stage\":\"post-resume\",\"code\":-1,\"created\":true,\"gone\":false}";
    }
    if (s.Pi.hThread != IntPtr.Zero) CloseHandle(s.Pi.hThread);
    if (s.Pi.hProcess != IntPtr.Zero) CloseHandle(s.Pi.hProcess);
    return r;
  }
  [DllImport("kernel32.dll")] static extern ulong GetTickCount64();
  static bool ProbeExpired(long deadline) { return deadline != 0 && GetTickCount64() >= (ulong)deadline; }
  static string SpawnIn(Start s, string key, string app, string expected, string cmd, string[] env, string cwd, string pipe, string nonce, bool hide, long probeDeadline) {
    bool probe = probeDeadline != 0;
    if (ProbeExpired(probeDeadline)) return Fail("probe-deadline", -1);
    Guid generation;
    if (probe && !Guid.TryParseExact(key, "D", out generation)) return Fail("probe-generation", -1);
    IntPtr self = GetCurrentProcess(), invalid = new IntPtr(-1);
    IntPtr[] opened = { invalid, invalid, invalid }, inherit = { IntPtr.Zero, IntPtr.Zero, IntPtr.Zero };
    IntPtr list = IntPtr.Zero, handles = IntPtr.Zero, jobs = IntPtr.Zero, crt = IntPtr.Zero, block = IntPtr.Zero, job = IntPtr.Zero;
    bool listReady = false;
    try {
      if (Fault == "hang-before-pipes") Thread.Sleep(Timeout.Infinite);
      // its stdio: three client ends of the service's pipe (stdin 0, stdout 1, stderr 2), each checked to lead to the service
      // and opened with the tag; what the runtime holds of each has libuv's access for a child's end of a pipe Node creates
      // (readable and writable both, as Node asks for every 'pipe'), and is inheritable
      for (int i = 0; i < 3; i++) {
        int error; opened[i] = OpenPipe(pipe, GENERIC_READ | GENERIC_WRITE, out error);
        if (opened[i] == invalid) return Fail("pipe", error);
        uint server; if (!GetNamedPipeServerProcessId(opened[i], out server) || server != ServicePid) return Fail("pipe-owner", -2);
        byte[] tag = Encoding.ASCII.GetBytes(nonce + i); int written;
        if (!WriteFile(opened[i], tag, tag.Length, out written, IntPtr.Zero) || written != tag.Length) return Fail("pipe-tag", Marshal.GetLastWin32Error());
        IntPtr dup; if (!DuplicateHandle(self, opened[i], self, out dup, GENERIC_READ | FILE_WRITE_ATTRIBUTES | GENERIC_WRITE | FILE_READ_ATTRIBUTES, true, 0)) return Fail("pipe-handle", Marshal.GetLastWin32Error());
        inherit[i] = dup;
      }
      if (Fault == "hang-after-pipes") Thread.Sleep(Timeout.Infinite);
      IntPtr life = LifetimeJob(); if (life == IntPtr.Zero) return Fail("lifetime-job", Marshal.GetLastWin32Error());
      // Configure the inner job before CreateProcessW assigns the suspended root. For a probe, the active process limit
      // counts that root and every descendant. Neither BREAKAWAY_OK nor SILENT_BREAKAWAY_OK is enabled on its inner job.
      if (probe) SetLastError(0);
      job = CreateJobObject(IntPtr.Zero, probe ? @"${WINDOWS_PROBE_JOB_PREFIX}" + key : null);
      int jobError = Marshal.GetLastWin32Error();
      if (job == IntPtr.Zero || probe && jobError == 183) return Fail("job", jobError);
      const uint ActiveProcess = 0x8, BreakawayOk = 0x800, KillOnClose = 0x2000;
      var info = new EXTENDED_LIMIT(); info.Basic.LimitFlags = KillOnClose | (probe ? ActiveProcess : BreakawayOk);
      if (probe) info.Basic.ActiveProcessLimit = OpenCodeProbeLimit;
      if (!SetInformationJobObject(job, 9, ref info, Marshal.SizeOf(typeof(EXTENDED_LIMIT)))) return Fail("job", Marshal.GetLastWin32Error());
      // exactly those three handles are inherited, and it is created in both jobs at once (its own nested in the lifetime job)
      IntPtr size = IntPtr.Zero; InitializeProcThreadAttributeList(IntPtr.Zero, 2, 0, ref size);
      list = Marshal.AllocHGlobal(size);
      if (!InitializeProcThreadAttributeList(list, 2, 0, ref size)) return Fail("attributes", Marshal.GetLastWin32Error());
      listReady = true;
      handles = Marshal.AllocHGlobal(IntPtr.Size * 3); for (int i = 0; i < 3; i++) Marshal.WriteIntPtr(handles, i * IntPtr.Size, inherit[i]);
      if (!UpdateProcThreadAttribute(list, 0, (IntPtr)0x20002, handles, (IntPtr)(IntPtr.Size * 3), IntPtr.Zero, IntPtr.Zero)) return Fail("handle-list", Marshal.GetLastWin32Error());
      jobs = Marshal.AllocHGlobal(IntPtr.Size * 2); Marshal.WriteIntPtr(jobs, 0, life); Marshal.WriteIntPtr(jobs, IntPtr.Size, job);
      if (!UpdateProcThreadAttribute(list, 0, (IntPtr)0x2000D, jobs, (IntPtr)(IntPtr.Size * 2), IntPtr.Zero, IntPtr.Zero)) return Fail("job-list", Marshal.GetLastWin32Error());
      // the C runtime's descriptor table, as libuv passes it for three pipes (FOPEN | FPIPE)
      int crtSize = 4 + 3 + 3 * IntPtr.Size; crt = Marshal.AllocHGlobal(crtSize);
      Marshal.WriteInt32(crt, 0, 3); for (int i = 0; i < 3; i++) { Marshal.WriteByte(crt, 4 + i, 0x09); Marshal.WriteIntPtr(crt, 7 + i * IntPtr.Size, inherit[i]); }
      var si = new STARTUPINFOEX(); si.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEX));
      si.StartupInfo.dwFlags = 0x100 | 0x1; si.StartupInfo.wShowWindow = (short)(hide ? 0 : 10);
      si.StartupInfo.cbReserved2 = (short)crtSize; si.StartupInfo.lpReserved2 = crt;
      si.StartupInfo.hStdInput = inherit[0]; si.StartupInfo.hStdOutput = inherit[1]; si.StartupInfo.hStdError = inherit[2];
      si.lpAttributeList = list;
      block = Marshal.StringToHGlobalUni(string.Join("\0", env) + "\0\0");
      lock (Gate) { bool c; if (Starting.TryGetValue(key, out c) && c) return "{\"result\":\"cancelled\"}"; }
      uint flags = 0x4u | 0x400u | 0x80000u | (hide ? 0x08000000u : 0u); // suspended, Unicode environment, extended startup info, no console window
      if (ProbeExpired(probeDeadline)) return Fail("probe-deadline", -1);
      if (!CreateProcessW(app, new StringBuilder(cmd, cmd.Length + 1), IntPtr.Zero, IntPtr.Zero, true, flags, block, cwd, ref si, out s.Pi)) return Fail("create", Marshal.GetLastWin32Error());
      s.Created = true;
      if (Fault == "throw-after-create") throw new InvalidOperationException("a fault a test asked for");
      // it has run no instruction yet: what it is (the file asked for, by its identity), its jobs, and only then it runs
      long created, cpu; string img = Image(s.Pi.hProcess);
      if (img == null || !Times(s.Pi.hProcess, out created, out cpu) || Fault == "mismatch" || !SameFile(img, expected)) return Fail("mismatch", -3);
      bool inJob, inLife;
      if (!IsProcessInJob(s.Pi.hProcess, job, out inJob) || !inJob || !IsProcessInJob(s.Pi.hProcess, life, out inLife) || !inLife) return Fail("job", -1);
      IntPtr held, watched;
      if (!DuplicateHandle(self, s.Pi.hProcess, self, out held, 0, false, 2)) return Fail("handle", Marshal.GetLastWin32Error());
      if (!DuplicateHandle(self, s.Pi.hProcess, self, out watched, 0, false, 2)) { CloseHandle(held); return Fail("handle", Marshal.GetLastWin32Error()); }
      // its process held in the service too, before it runs: a broker that goes later leaves a handle there that a new one
      // takes back (Reclaim), so its exit, its end and its code stay this service's to see
      long svcProcess = ToService(s.Pi.hProcess, SYNCHRONIZE | TERMINATE | QUERY_LIMITED, 0);
      if (svcProcess == 0) { CloseHandle(held); CloseHandle(watched); return Fail("service-handle", Marshal.GetLastWin32Error()); }
      var entry = new Entry { Job = job, Runtime = held, Pid = (uint)s.Pi.dwProcessId, Created = created, Exe = img, Started = true, Nonce = nonce };
      bool cancelled;
      lock (Gate) { bool c; cancelled = Starting.TryGetValue(key, out c) && c; if (!cancelled) Jobs[key] = entry; Starting.Remove(key); }
      if (cancelled) { CloseHandle(held); CloseHandle(watched); CloseInService(svcProcess); return "{\"result\":\"cancelled\"}"; }
      job = IntPtr.Zero; // held by the entry now; Detach closes it
      WatchExit(key, nonce, watched);
      // made, and held in the service: told before it runs, so a broker that goes from here on leaves the service its process
      // to take back, with its number and creation time to check it by (the service closes that copy if the start fails now)
      Emit("{\"event\":\"made\",\"key\":" + Q(key) + ",\"nonce\":" + Q(nonce) + ",\"pid\":" + s.Pi.dwProcessId + ",\"createdAt\":\"" + created + "\",\"executable\":" + Q(img) + ",\"process\":" + svcProcess + "}");
      long probeJob = 0;
      if (probe) {
        if (MeasureOpenCodeProbe) {
          try { entry.Measurement = new ProbeMeasurement(entry); } catch (Exception) { /* Missing diagnostics never prevent the check. */ }
        }
        // A disposable probe keeps kill-on-close and forbids breakaway. Publish a recoverable job handle before resuming.
        probeJob = ToService(entry.Job, 0, 2);
        if (probeJob == 0) { int err = Marshal.GetLastWin32Error(); Detach(key); return Fail("service-job", err); }
        Emit("{\"event\":\"job-held\",\"key\":" + Q(key) + ",\"nonce\":" + Q(nonce) + ",\"job\":" + probeJob + "}");
      }
      if (Fault == "hang-after-made") Thread.Sleep(Timeout.Infinite);
      if (ProbeExpired(probeDeadline)) { Detach(key); return Fail("probe-deadline", -1); }
      if (ResumeThread(s.Pi.hThread) == 0xFFFFFFFF) { int err = Marshal.GetLastWin32Error(); Detach(key); return Fail("resume", err); }
      s.Resumed = true;
      if (probe) {
        // Preserve all three probe settings after resume: process limit, no breakaway, and kill-on-close.
        if (Fault == "hang-after-clear") Thread.Sleep(Timeout.Infinite);
        return "{\"result\":\"started\",\"pid\":" + s.Pi.dwProcessId + ",\"createdAt\":\"" + created + "\",\"executable\":" + Q(img) + ",\"handles\":[" + svcProcess + "," + probeJob + "],\"cleared\":false}";
      }
      // A normal runtime drops kill-on-close after resume and keeps its existing breakaway flag.
      var plain = new EXTENDED_LIMIT(); plain.Basic.LimitFlags = BreakawayOk;
      bool cleared = Fault != "clear-fails" && SetInformationJobObject(entry.Job, 9, ref plain, Marshal.SizeOf(typeof(EXTENDED_LIMIT)));
      long svcJob = cleared ? ToService(entry.Job, 0, 2) : 0;
      // that copy told at once too, so a broker that goes before it answers leaves the next one its job as well
      if (svcJob != 0) Emit("{\"event\":\"job-held\",\"key\":" + Q(key) + ",\"nonce\":" + Q(nonce) + ",\"job\":" + svcJob + "}");
      if (Fault == "hang-after-clear") Thread.Sleep(Timeout.Infinite);
      return "{\"result\":\"started\",\"pid\":" + s.Pi.dwProcessId + ",\"createdAt\":\"" + created + "\",\"executable\":" + Q(img) + ",\"handles\":[" + svcProcess + "," + svcJob + "],\"cleared\":" + (cleared ? "true" : "false") + "}";
    } finally {
      for (int i = 0; i < 3; i++) { if (opened[i] != invalid) CloseHandle(opened[i]); if (inherit[i] != IntPtr.Zero) CloseHandle(inherit[i]); }
      if (listReady) DeleteProcThreadAttributeList(list);
      foreach (IntPtr p in new[] { list, handles, jobs, crt, block }) if (p != IntPtr.Zero) Marshal.FreeHGlobal(p);
      if (job != IntPtr.Zero) CloseHandle(job);
    }
  }
  // An exit, told once with its start's nonce (the service matches both: an earlier runtime's exit under a key used again is
  // never taken for a later one's), from a thread-pool thread: nothing it does may throw there.
  static void WatchExit(string key, string nonce, IntPtr watched) {
    var watch = new Watch { Wait = new ProcessWait(watched) };
    lock (Gate) Watches.Add(watch);
    watch.Registered = ThreadPool.RegisterWaitForSingleObject(watch.Wait, (state, timedOut) => {
      try {
        uint code; if (!GetExitCodeProcess(watched, out code)) code = 0xFFFFFFFF;
        Emit("{\"event\":\"exit\",\"key\":" + Q(key) + ",\"nonce\":" + Q(nonce) + ",\"code\":" + code + "}");
      } catch (Exception) { }
      finally { try { lock (Gate) Watches.Remove(watch); watch.Wait.Dispose(); } catch (Exception) { } }
    }, null, -1, true);
  }
  // A runtime an earlier broker started, which went while the service lived (its runtimes run on): taken back from the copies
  // of its handles the service holds, once they are checked to be its process (number and creation time) and its job (the
  // process is in it). Its exit is watched again under its start's nonce; one that exited meanwhile is told at once, with its
  // code (the service's copy kept the process's record).
  public static string Reclaim(string key, string nonce, uint pid, string createdText, long svcProcess, long svcJob) {
    if (Service == IntPtr.Zero) return Fail("service", -2);
    lock (Gate) {
      Entry known; if (Jobs.TryGetValue(key, out known)) return known.Started && known.Nonce == nonce ? "{\"result\":\"reclaimed\",\"job\":" + (known.Job != IntPtr.Zero ? "true" : "false") + "}" : Fail("exists", -1);
      if (Starting.ContainsKey(key)) return Fail("exists", -1);
    }
    IntPtr self = GetCurrentProcess(), h, w, j = IntPtr.Zero;
    if (!DuplicateHandle(Service, new IntPtr(svcProcess), self, out h, 0, false, 2)) return Fail("process", Marshal.GetLastWin32Error());
    long created, cpu;
    if (GetProcessId(h) != pid || !Times(h, out created, out cpu) || created.ToString() != createdText) { CloseHandle(h); return Fail("identity", -3); }
    if (svcJob == 0 || !DuplicateHandle(Service, new IntPtr(svcJob), self, out j, 0, false, 2)) j = IntPtr.Zero;
    // a process that has exited still answers as in its job while its process object lives (measured 2026-11-14 on Windows 11
    // 26300, nested jobs too; second review, B8), and the service's copy keeps it alive: one that exited during its take-back
    // gets its job back as well, so custody reads what it left
    else { bool member; if (!IsProcessInJob(h, j, out member) || !member) { CloseHandle(j); j = IntPtr.Zero; } }
    if (!DuplicateHandle(self, h, self, out w, 0, false, 2)) { CloseHandle(h); if (j != IntPtr.Zero) CloseHandle(j); return Fail("handle", Marshal.GetLastWin32Error()); }
    // whether it had already ended when it was taken back (its exit is told by the watch either way): its owner is then never
    // told that it kept running (third review, 4)
    bool ended = WaitForSingleObject(h, 0) == 0;
    lock (Gate) Jobs[key] = new Entry { Job = j, Runtime = h, Pid = pid, Created = created, Exe = Image(h), Started = true, Nonce = nonce };
    WatchExit(key, nonce, w);
    return "{\"result\":\"reclaimed\",\"job\":" + (j != IntPtr.Zero ? "true" : "false") + ",\"ended\":" + (ended ? "true" : "false") + "}";
  }
  // Copies the service holds of the handles of a start that failed after it was made (told by its "made" event): closed by
  // their values there, nothing else touched.
  public static string Unhold(long svcProcess, long svcJob) { CloseInService(svcProcess); CloseInService(svcJob); return "{\"result\":\"released\"}"; }
  // Whether a started runtime has exited, and its code, read from the handle held since its creation (the exit event's
  // second witness: runtime-starter.ts asks when its pipes have ended and no event came).
  public static string ExitOf(string key) {
    return With(key, "{\"result\":\"detached\"}", e => {
      if (!e.Started) return "{\"result\":\"detached\"}";
      if (WaitForSingleObject(e.Runtime, 0) != 0) return "{\"result\":\"running\"}";
      uint code; if (!GetExitCodeProcess(e.Runtime, out code)) return "{\"result\":\"unknown\"}";
      return "{\"result\":\"exited\",\"code\":" + code + "}";
    });
  }
  // A started runtime is ended through the handle held since its creation (or taken back), never by its number; a start not
  // yet resumed is cancelled (its thread ends it before its first instruction).
  public static string Terminate(string key) {
    lock (Gate) { if (Starting.ContainsKey(key)) { Starting[key] = true; return "{\"result\":\"cancelled\"}"; } }
    return With(key, "{\"result\":\"detached\"}", e => {
      if (!e.Started) return "{\"result\":\"detached\"}";
      if (WaitForSingleObject(e.Runtime, 0) == 0) return "{\"result\":\"gone\"}";
      return TerminateProcess(e.Runtime, 1) ? "{\"result\":\"ended\"}" : "{\"result\":\"refused\",\"code\":" + Marshal.GetLastWin32Error() + "}";
    });
  }

  // ---- The loop (its review, 2026-11-13). Each request is read here, as UTF-8 bytes from stdin, and parsed here: none, so
  // no start's command line or environment, ever becomes a PowerShell value that module logging or a transcript could write
  // down. The calls that can wait (end, end-job, inspect: up to 5 s) answer from a thread of their own, so a terminate or a
  // start is never queued behind them.
  public static void Run(uint owner) {
    ServicePid = owner;
    IntPtr p = OpenProcess(PROCESS_DUP_HANDLE | QUERY_LIMITED | SYNCHRONIZE, false, owner);
    if (p != IntPtr.Zero) {
      long mine, cpu; uint parent;
      if (Times(GetCurrentProcess(), out mine, out cpu) && Parent(GetCurrentProcess(), mine, out parent) == "true" && parent == owner) Service = p; else CloseHandle(p);
    }
    Warm();
    long brokerCreated, brokerCpu;
    Emit("{\"ready\":true,\"createdAt\":" + Q(Times(GetCurrentProcess(), out brokerCreated, out brokerCpu) ? brokerCreated.ToString() : null) + "}");
    var input = new System.IO.StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
    var json = new System.Web.Script.Serialization.JavaScriptSerializer(); json.MaxJsonLength = int.MaxValue;
    string line;
    while ((line = input.ReadLine()) != null) {
      int id = 0;
      try {
        var q = json.DeserializeObject(line) as Dictionary<string, object>;
        if (q == null) throw new InvalidOperationException("not an object");
        id = (int)Num(q, "id");
        string r = Dispatch(id, q);
        if (r != null) Emit("{\"id\":" + id + ",\"ok\":true,\"value\":" + r + "}");
      } catch (Exception) { Emit("{\"id\":" + id + ",\"ok\":false}"); }
    }
  }
  static string Str(Dictionary<string, object> q, string k) { object v; return q.TryGetValue(k, out v) && v != null ? Convert.ToString(v, System.Globalization.CultureInfo.InvariantCulture) : null; }
  static long Num(Dictionary<string, object> q, string k) { object v; return q.TryGetValue(k, out v) && v != null && !(v is bool) ? Convert.ToInt64(v, System.Globalization.CultureInfo.InvariantCulture) : 0; }
  static bool Bool(Dictionary<string, object> q, string k) { object v; return q.TryGetValue(k, out v) && v is bool && (bool)v; }
  static string[] Strs(Dictionary<string, object> q, string k) {
    object v; var list = new List<string>();
    if (q.TryGetValue(k, out v) && v is System.Collections.IEnumerable && !(v is string)) foreach (object o in (System.Collections.IEnumerable)v) list.Add(Convert.ToString(o, System.Globalization.CultureInfo.InvariantCulture));
    return list.ToArray();
  }
  static string Later(int id, Func<string> work) {
    var thread = new Thread(() => {
      string r = null; try { r = work(); } catch (Exception) { r = null; }
      Emit(r == null ? "{\"id\":" + id + ",\"ok\":false}" : "{\"id\":" + id + ",\"ok\":true,\"value\":" + r + "}");
    });
    thread.IsBackground = true; thread.Start();
    return null;
  }
  static string Dispatch(int id, Dictionary<string, object> q) {
    string key = Str(q, "key"), op = Str(q, "op");
    switch (op) {
      case "spawn-probe":
      case "spawn": return SpawnAsync(id, key, Str(q, "app"), Str(q, "expected"), Str(q, "cmd"), Strs(q, "env"), Str(q, "cwd"), Str(q, "pipe"), Str(q, "nonce"), Bool(q, "hide"), op == "spawn-probe" ? Math.Max(1L, Num(q, "deadline")) : 0L);
      case "reclaim": return Reclaim(key, Str(q, "nonce"), (uint)Num(q, "pid"), Str(q, "createdAt"), Num(q, "process"), Num(q, "job"));
      case "terminate": return Terminate(key);
      case "exit-of": return ExitOf(key);
      case "own": return Own(key, (uint)Num(q, "pid"), Str(q, "executable"), (uint)Num(q, "owner"));
      case "own-terminal": return OwnTerminal(key, (uint)Num(q, "pid"), Str(q, "executable"), (uint)Num(q, "owner"));
      case "own-command": return OwnCommand(key, (uint)Num(q, "pid"), Str(q, "executable"), (uint)Num(q, "owner"), (uint)Num(q, "limit"));
      case "limit-hit": return LimitHit(key);
      case "release": return Release(key);
      case "members": return Members(key);
      case "describe": return Describe((uint)Num(q, "pid"));
      case "adopt": return AdoptNow(key);
      case "adopt-members": return AdoptMembers(key);
      case "detach": return Detach(key, Num(q, "process"), Num(q, "job"));
      case "unhold": return Unhold(Num(q, "process"), Num(q, "job"));
      case "end": { uint pid = (uint)Num(q, "pid"); string created = Str(q, "createdAt"), exe = Str(q, "executable"); bool helper = Bool(q, "requireHelper"); return Later(id, () => End(key, pid, created, exe, helper)); }
      case "end-job": { bool adopt = Bool(q, "adopt"); return Later(id, () => EndJob(key, adopt)); }
      case "inspect": { uint pid = (uint)Num(q, "pid"); string created = Str(q, "createdAt"), exe = Str(q, "executable"); bool end = Bool(q, "end"); return Later(id, () => Inspect(pid, created, exe, end)); }
      default: throw new InvalidOperationException("unknown operation");
    }
  }
}
`;

const LOOP = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
# the broker reads and parses its requests itself (AOSRuntimeJobs.Run, as UTF-8 bytes from stdin): no request, so no start's
# command line or environment, ever becomes a PowerShell value that module logging or a transcript could write down
# The compiler inherits this process's environment and has a smaller limit than CreateProcessW.
$source = $env:AOS_JOB_SOURCE
Remove-Item Env:AOS_JOB_SOURCE
Add-Type -TypeDefinition $source -ReferencedAssemblies System.Web.Extensions
[AOSRuntimeJobs]::Run([uint32]$env:AOS_JOB_OWNER)
`;

type Pending = { resolve: (value: any) => void; reject: (error: Error) => void; timer: NodeJS.Timeout };

/** What the service asks the broker to start (runtime-starter.ts builds it): the executable and the image it must turn
 * out to be, the command line and environment block exactly as libuv would build them, and the pipe and tag of its stdio. */
export interface StartRequest { app: string; expected: string; cmd: string; env: string[]; cwd: string; pipe: string; nonce: string; hide: boolean; openCodeProbe?: true }
/** retry: nothing of this start runs or ever will (no process was made, or the one made, never resumed, was confirmed ended),
 * so the caller may start the runtime another way (runtime-starter.ts falls back to Node's spawn). made: the number of the
 * process a failed start made and ended before it ever ran. cleared: false when Windows refused to take kill-on-close off
 * the started runtime's job (second review, B5): it then ends if its broker goes, and what it starts ends with its job. */
export type StartReply =
  | { result: 'started'; identity: OwnedProcessIdentity; cleared?: false }
  | { result: 'cancelled' }
  | { result: 'failed'; stage: string; code: number; retry?: boolean; made?: number; kept?: true; probeEmpty?: true; probeRefusal?: Error };
/** What a start gives its broker besides the start: whether it was let go while it waited (a kill), who is told the moment
 * its start is asked of a broker (from then on a terminate under its key is its own), and who is told what became of its
 * runtime when its broker went (taken back by a new one: true; not: false; ended: it had ended by the time it was taken
 * back). */
export interface StartWatch { cancelled?: () => boolean; asked?: () => void; onBroker?: (back: boolean, ended?: boolean) => void; openCodeProbeDeadline?: number; bindProbeBroker?: (broker: ProbeProcessIdentity) => void; beforeProbeDispatch?: () => Promise<void> }

/** A runtime started by a broker, by key, from its request until it is let go (detach): its start's nonce (its exit events
 * carry it), who is told its exit and what became of it when its broker went, and, once started, its identity and the
 * values in this service of the copies of its process and job handles held here (a new broker takes them back). orphan: its
 * broker went and no other has taken it back yet; unwatched: none could. held: an exit a new broker told while it was still
 * taking it back (it watches the exit before it answers), told once the take-back has settled. */
interface Run { nonce: string; onExit: (code: number) => void; onBroker?: (back: boolean, ended?: boolean) => void; identity?: OwnedProcessIdentity; handles?: [number, number]; orphan?: boolean; tries?: number; unwatched?: boolean; held?: number; openCodeProbe?: true }
/** A job held after its runtime's normal end (holdAfterExit): whose generation, what was still running, the command that left
 * it when the runtime knows it (a Strata command), how it is let go when it is not kept, and the timer that lets it go then. */
interface HeldJob { generation: string; atExit: NonNullable<RuntimeTree['atExit']>; command?: string; release?: () => Promise<void> | void; timer: NodeJS.Timeout }
/** How long a job held after a normal end waits to be kept before it is let go as before (holdAfterExit). */
export const HELD_MS = 60_000;

/** The Win32 codes of a CreateProcess refusal that Node's spawn of the same file meets the same way (no such file or folder,
 * not a program, a name too long): reported as that spawn error, never started another way. */
const SPAWN_REFUSALS = new Set([2, 3, 193, 206, 267]);
/** The same file whatever names it: the same path, or the same volume and file index (Node's stat, which reads them). */
export function sameExecutable(a: string, b: string): boolean {
  if (path.win32.resolve(a).toLowerCase() === path.win32.resolve(b).toLowerCase()) return true;
  try { const x = fs.statSync(a, { bigint: true }), y = fs.statSync(b, { bigint: true }); return x.ino !== 0n && x.dev === y.dev && x.ino === y.ino; } catch { return false; }
}
/** The requests whose silence ends a broker as stuck (second review, B1): a start and a take-back, whose answer says whether a
 * process exists. Any other request that is not answered in time fails by itself, as it always did. */
const ENDS_A_STUCK_BROKER = new Set(['spawn', 'reclaim']);

/** One broker per service; requests are line-delimited JSON. Any failure leaves runtimes untouched and reports
 * ownership as unavailable, so cleanup falls back to the visible, user-confirmed path. */
export class RuntimeJobs {
  private broker?: ChildProcessWithoutNullStreams;
  private brokerIdentity?: ProbeProcessIdentity;
  private starting?: Promise<boolean>;
  private next = 1;
  private pending = new Map<number, Pending>();
  private attached = new Set<string>();
  private launching?: ChildProcessWithoutNullStreams;
  /** Brokers whose process has gone, everything they wrote read (their close). */
  private closed = new WeakSet<ChildProcessWithoutNullStreams>();
  /** Jobs whose runtime ended normally with members still running (holdAfterExit, 2026-11-20), by key, until the service keeps
   * them (claimHeld) or lets them go as before (releaseHeld); one nobody claims within HELD_MS is let go by itself. */
  private held = new Map<string, HeldJob>();
  /** Generations a forced end (Stop, Quit, the watchdog) applies to: what is left of their job ends with the runtime. */
  private forced = new Set<string>();
  /** Runtimes started by a broker (startRuntime), by key (Run). */
  private runs = new Map<string, Run>();
  /** When the broker last failed to start (before it was ready): a start does not wait on another attempt for a minute. */
  private startFailedAt = 0;
  /** A broker that left a start unanswered and was kept (stalled or stuck): later starts go to Node's spawn at once until it
   * answers that start (its request id) or is replaced, and it is ended as soon as it becomes replaceable (third review, 7). */
  private wedged?: { broker: ChildProcessWithoutNullStreams; id?: number; at: string };
  unavailable?: string;
  /** How long a start waits for its broker's answer before that broker is taken for stuck and ended (tests shorten it). */
  startTimeoutMs = 60_000;
  /** How long a start waits for an earlier runtime under its key to be let go before it is started another way. */
  keyWaitMs = 5_000;
  /** options.fault: tests of the failure paths only (the broker's AOS_JOB_FAULT); the service's own broker never has one. */
  constructor(private readonly platform = process.platform, private readonly timeoutMs = 15_000, private readonly options: { fault?: string } = {}) {}

  private start(): Promise<boolean> {
    if (this.platform !== 'win32') { this.unavailable = 'Runtime jobs are a Windows mechanism.'; return Promise.resolve(false); }
    // a broker that is still taking back an earlier one's runtimes is not asked anything else until it has
    if (this.starting) return this.starting;
    if (this.broker) return Promise.resolve(true);
    this.starting = new Promise<boolean>((resolve) => {
      const env: NodeJS.ProcessEnv = { AOS_JOB_SOURCE: SOURCE, AOS_JOB_OWNER: String(process.pid), ...(this.options.fault ? { AOS_JOB_FAULT: this.options.fault } : {}),
        ...(process.env.AOS_OPENCODE_PROBE_MEASURE === '1' ? { AOS_OPENCODE_PROBE_MEASURE: '1' } : {}) };
      for (const key of ['SystemRoot', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'USERPROFILE', 'LOCALAPPDATA']) if (process.env[key]) env[key] = process.env[key];
      const exe = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      let child: ChildProcessWithoutNullStreams;
      try { child = spawn(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(LOOP, 'utf16le').toString('base64')], { env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }); }
      catch (error) { this.unavailable = `Runtime job broker could not start: ${(error as Error).message}`; this.startFailedAt = Date.now(); this.starting = undefined; this.abandon(); resolve(false); return; }
      this.launching = child;
      // A broker stop() let go of while it was still starting only resolves its own start; it never drops a successor.
      const fail = (why: string) => {
        if (child !== this.launching && child !== this.broker) { resolve(false); return; }
        const ready = child === this.broker;
        if (child === this.launching) this.startFailedAt = Date.now();
        this.launching = undefined; this.unavailable = why; this.starting = undefined;
        this.drop(ready ? 'lost' : 'failed'); resolve(false);
      };
      const timer = setTimeout(() => { fail('Runtime job broker did not become ready.'); child.kill(); }, 30_000);
      child.stderr.resume();
      // a request written to a broker that has gone (before its exit is seen) fails in its own write's callback (ask); the
      // pipe's error is not a reason for this service to stop
      child.stdin.on('error', () => undefined);
      // a broker that never started fails here; for one that runs, an error (a kill that failed) is not its going, which only
      // its close says (second review, B9: nothing is made another way while a live broker may still make it)
      child.on('error', () => { if (child === this.broker && child.exitCode === null && child.signalCode === null) return; clearTimeout(timer); fail('Runtime job broker failed.'); });
      // its going is handled once everything it wrote has been read (close, not exit), so an answer it gave just before (a
      // runtime it started, and said so) is never lost behind it
      child.once('close', () => { this.closed.add(child); clearTimeout(timer); fail('Runtime job broker exited.'); });
      child.stdout.setEncoding('utf8');
      // Each broker's own line buffer (2026-11-20 cross-check, R6): one shared by every broker let a broker that was let go
      // and still wrote join a part line to the next one's first line, which then failed to parse and was skipped. A complete
      // line from a broker that is no longer the one in use is read as before: its runtimes' exits and starts are taken only
      // from the broker in use (a new one takes them back and reads their exits again), and an answer goes only to the request
      // whose id it carries, which was asked of that broker alone.
      let buffer = '';
      child.stdout.on('data', (chunk: string) => {
        buffer += chunk;
        if (buffer.length > 4_000_000) { fail('Runtime job broker output exceeded its bound.'); child.kill(); return; }
        for (let end; (end = buffer.indexOf('\n')) >= 0;) {
          const line = buffer.slice(0, end).trim(); buffer = buffer.slice(end + 1);
          if (!line) continue;
          let message: any; try { message = JSON.parse(line); } catch { continue; }
          // an exit is its start's own: the key and the start's nonce both, so an earlier runtime's exit under a key used again
          // is never taken for a later one's
          // one told while a new broker is still taking it back waits for that to settle, so its owner reads its job as it is then
          if (message.event === 'exit' && typeof message.key === 'string') { if (child === this.broker) { const run = this.runs.get(message.key); if (run && run.nonce === message.nonce) { if (run.orphan || run.unwatched) run.held = Number(message.code); else run.onExit(Number(message.code)); } } continue; }
          if (message.event === 'made' && typeof message.key === 'string') { if (child === this.broker) this.made(message); continue; }
          if (message.event === 'job-held' && typeof message.key === 'string') { if (child === this.broker) this.jobHeld(message); continue; }
          if (message.ready) {
            clearTimeout(timer);
            if (child !== this.launching) { try { child.stdin.end(); } catch { /* already gone */ } resolve(false); continue; }
            this.launching = undefined; this.broker = child; this.unavailable = undefined; this.startFailedAt = 0;
            if (child.pid && typeof message.createdAt === 'string' && /^[1-9]\d{0,19}$/.test(message.createdAt)) this.brokerIdentity = { pid: child.pid, createdAt: message.createdAt };
            // what an earlier broker started is taken back before anything else is asked of this one
            void this.reclaim(child).then(() => { if (this.broker !== child) { resolve(false); return; } this.starting = undefined; resolve(true); });
            continue;
          }
          const waiter = this.pending.get(message.id);
          // the start a kept broker left unanswered is answered after all: it is asked for starts again (third review, 7)
          if (!waiter) { if (this.wedged?.broker === child && this.wedged.id === message.id) this.wedged = undefined; continue; }
          this.pending.delete(message.id); clearTimeout(waiter.timer);
          if (message.ok) waiter.resolve(message.value); else waiter.reject(new Error('Runtime job broker refused the request.'));
        }
      });
      // The broker never keeps the service alive by itself.
      child.unref(); (child.stdout as any).unref?.(); (child.stderr as any).unref?.(); (child.stdin as any).unref?.();
    });
    return this.starting;
  }
  /**
   * The broker is let go: lost (it went by itself, or was ended as stuck), failed (it never became ready) or stopped (stop).
   * What it started runs on, its process and job held in this service as well (runtime-job.ts header): a broker that went by
   * itself is followed at once by a new one, which takes them back; if none can start they are left to be watched by their
   * identity (abandon); one stopped on purpose leaves them to whatever broker is started later. A start still in flight is
   * forgotten here and fails through its own answer.
   */
  private drop(kind: 'lost' | 'failed' | 'stopped') {
    const broker = this.broker; this.broker = undefined; this.brokerIdentity = undefined; this.attached.clear(); this.wedged = undefined;
    // each request still waiting is told how its broker went: a start's caller decides by that (startRuntime)
    for (const waiter of this.pending.values()) { clearTimeout(waiter.timer); waiter.reject(Object.assign(new Error('Runtime job broker stopped.'), { dropped: kind })); }
    this.pending.clear();
    for (const [key, run] of this.runs) { if (!run.identity) this.runs.delete(key); else if (!run.unwatched) run.orphan = true; }
    try { broker?.stdin.end(); } catch { /* already gone */ }
    if (kind === 'stopped' && this.runs.size === 0 && broker && broker.exitCode === null && !broker.killed) {
      const forceKill = setTimeout(() => {
        if (broker.exitCode === null && !broker.killed) {
          try { broker.kill(); } catch { /* already gone */ }
        }
      }, 1500);
      forceKill.unref?.();
      broker.once('exit', () => clearTimeout(forceKill));
    }
    if (kind === 'failed') this.abandon();
    else if (kind === 'lost' && [...this.runs.values()].some((run) => run.orphan)) void this.start().then((ok) => { if (!ok) this.abandon(); });
  }
  /** No broker can take them back: each orphan is left to be watched and ended by its exact identity (runtime-starter.ts). */
  private abandon() {
    for (const run of this.runs.values()) if (run.orphan) { run.orphan = false; run.unwatched = true; try { run.onBroker?.(false); } catch { /* each settles its own */ } }
  }
  /** A new broker takes back what an earlier one started, before it is asked anything else (start): from the copies of each
   * runtime's handles this service holds. One it cannot take back is left to be watched by its identity, and stays to be
   * taken back by any later broker (second review, B3), which restores its exit code; one whose new broker went too waits
   * for the next, three tries at most before it is left so. Each is told only what changed for it. */
  private async reclaim(child: ChildProcessWithoutNullStreams) {
    await Promise.all([...this.runs].filter(([, run]) => run.orphan || run.unwatched).map(async ([key, run]) => {
      const known = !!run.unwatched;
      if (run.orphan) run.tries = (run.tries ?? 0) + 1;
      let value: any = { result: 'failed' };
      if (run.identity && run.handles?.[0]) {
        try { value = await this.ask(child, 'reclaim', { key, nonce: run.nonce, pid: run.identity.pid, createdAt: run.identity.createdAt, process: run.handles[0], job: run.handles[1] }); }
        catch { if (this.broker !== child && run.orphan && (run.tries ?? 0) < 3) return; }
      }
      if (this.runs.get(key) !== run || !(run.orphan || run.unwatched)) return;
      const back = value?.result === 'reclaimed';
      run.orphan = false; run.unwatched = !back;
      if (back) { run.tries = 0; if (value.job === true) this.attached.add(key); }
      // one that had ended by the time it was taken back (its exit told during the take-back, or after it) is told so, never
      // that it kept running, and an exit told meanwhile is told first (third review, 4)
      const held = run.held; run.held = undefined;
      if (held !== undefined) run.onExit(held);
      if (back || !known) { try { run.onBroker?.(back, back && (held !== undefined || value.ended === true)); } catch { /* each settles its own */ } }
    }));
  }
  /** A start's process, made and held here, told before it runs (runtime-job.ts SpawnIn's "made"): its identity and the value
   * here of the copy of its process handle, so a broker that goes before it answers leaves it for the next one to take back
   * (second review, B6). */
  private made(m: any) {
    const run = this.runs.get(m.key);
    // a start given up on before its process was told (its run gone or another's): the copy held here is closed (third review)
    if ((!run || run.nonce !== m.nonce) && Number.isSafeInteger(m.process) && m.process > 0) { void this.call('unhold', { process: m.process, job: 0 }).catch(() => undefined); return; }
    if (!run || run.nonce !== m.nonce || run.identity || !Number.isSafeInteger(m.pid) || m.pid <= 0 || !/^\d{1,20}$/.test(m.createdAt ?? '') || typeof m.executable !== 'string' || m.executable.length > 32768 || !Number.isSafeInteger(m.process) || m.process <= 0) return;
    run.identity = { pid: m.pid as number, createdAt: m.createdAt as string, executable: m.executable as string }; run.handles = [m.process as number, 0];
  }
  /** The copy of that start's job held here, told as soon as it is made (the runtime runs and its job has lost kill-on-close),
   * so a broker that goes before it answers leaves the next one its job as well, and that copy is never left unknown here. */
  private jobHeld(m: any) {
    const run = this.runs.get(m.key);
    if ((!run || run.nonce !== m.nonce) && Number.isSafeInteger(m.job) && m.job > 0) { void this.call('unhold', { process: 0, job: m.job }).catch(() => undefined); return; }
    if (!run || run.nonce !== m.nonce || !run.handles || run.handles[1] || !Number.isSafeInteger(m.job) || m.job <= 0) return;
    run.handles = [run.handles[0], m.job as number];
    if (run.openCodeProbe) this.attached.add(m.key);
  }
  /** The copies this service holds of the handles of a start that failed after it was made: closed by a broker by their values
   * here, which are forgotten as they are sent (none is ever closed twice); with no broker running they stay until this
   * service exits. */
  private unhold(run: Run) {
    const handles = run.handles; run.handles = undefined;
    if (!handles || !this.broker) return;
    void this.call('unhold', { process: handles[0], job: handles[1] }).catch(() => undefined);
  }
  /** Whether the next broker would take back everything this one holds: each job it holds is the job of a runtime it started,
   * with the copies of that runtime's process and job handles held here. A Terminal-panel shell, a Local Strata command or a
   * local MCP server (their jobs keep kill-on-close: they end with it), the job of a runtime Node's spawn started (Hermes,
   * Cursor, the voice worker, a start that fell back: held by the broker alone) and a runtime whose kill-on-close Windows
   * would not clear are not; while it holds any of them it is never ended as stuck (second review, B1). */
  private replaceable(): boolean {
    for (const key of this.attached) if (!this.runs.get(key)?.handles?.[1]) return false;
    return true;
  }
  /** One request to this broker. A start or a take-back unanswered in time ends the broker as stuck (what it started runs on
   * and is taken back by the next one), unless it holds a job the next one would not take back (replaceable); any other
   * request unanswered in time fails by itself (second review, B1). A request that could not be written never reached it
   * (unsent). */
  private ask(broker: ChildProcessWithoutNullStreams, op: string, args: Record<string, unknown>, timeoutMs = this.timeoutMs): Promise<any> {
    const id = this.next++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        const end = ENDS_A_STUCK_BROKER.has(op) && this.broker === broker && this.replaceable();
        if (end) { this.unavailable = 'Runtime job broker stopped answering.'; try { broker.kill(); } catch { /* already gone */ } }
        reject(Object.assign(new Error('Runtime job broker did not answer in time.'), { ended: end, id }));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      // a request that could not be written: the broker's input is closed, so it has gone or is going; it is let go now
      broker.stdin.write(JSON.stringify({ id, op, ...args }) + '\n', (error) => {
        if (!error) return;
        this.pending.delete(id); clearTimeout(timer);
        if (this.broker === broker) { this.unavailable = 'Runtime job broker stopped taking requests.'; this.drop('lost'); }
        reject(Object.assign(error, { unsent: true }));
      });
    });
  }
  private async call(op: string, args: Record<string, unknown>, timeoutMs = this.timeoutMs): Promise<any> {
    // written to no broker: nothing was asked (unsent), so nothing was done
    if (!(await this.start()) || !this.broker) throw Object.assign(new Error(this.unavailable ?? 'Runtime job broker is unavailable.'), { unsent: true });
    return this.ask(this.broker, op, args, timeoutMs);
  }
  /** Whether a broker this service ended (as stuck) has gone, everything it wrote read, within a few seconds. */
  private gone(broker: ChildProcessWithoutNullStreams): Promise<boolean> {
    if (this.closed.has(broker)) return Promise.resolve(true);
    return new Promise((resolve) => { const timer = setTimeout(() => resolve(this.closed.has(broker)), 5_000); broker.once('close', () => { clearTimeout(timer); resolve(true); }); });
  }
  /**
   * Start a runtime in the broker (runtime-starter.ts; the header above): created suspended in its jobs under key, then
   * resumed, its exit told to onExit. Never throws. retry in a failure says that nothing of this start runs or ever will.
   * A kill that came while the start waited (watch.cancelled) is never followed by a start: its end may have reached the
   * broker before the start would have.
   */
  async startRuntime(key: string, request: StartRequest, onExit: (code: number) => void, watch: StartWatch = {}, timeoutMs = this.startTimeoutMs): Promise<StartReply> {
    // a broker that cannot be started at all (not Windows, PowerShell refused): nothing was asked, so nothing was created. One
    // that stopped is started again here; one that failed to start less than a minute ago is not waited on again.
    if (!this.broker && !this.starting && this.startFailedAt && Date.now() - this.startFailedAt < 60_000) return { result: 'failed', stage: 'unavailable', code: -1, retry: true };
    // a broker kept after it left a start unanswered (wedged): this start goes to Node's spawn at once, said by its line, until
    // that broker answers that start or is replaced (third review, 7)
    if (this.wedged && this.wedged.broker === this.broker) return { result: 'failed', stage: 'unavailable', code: -1, retry: true };
    if (!(await this.start().catch(() => false))) return { result: 'failed', stage: 'unavailable', code: -1, retry: true };
    // a key is one runtime at a time: an earlier one under it (Claude's move to its bundled build reuses the generation) is let
    // go first, as its owner settles it; one still held after a while is the caller's to start another way (that runtime's job
    // is then unavailable to it, as before the starter)
    // an earlier runtime's job held after its normal end under this same key (holdAfterExit) belongs to a turn that is going
    // on (Claude's move to its bundled build): let go now, as it went before, so this start does not wait on it
    if (this.held.has(key)) this.releaseKey(key);
    for (const until = Date.now() + this.keyWaitMs; (this.attached.has(key) || this.runs.has(key)) && Date.now() < until;) { if (watch.cancelled?.()) return { result: 'cancelled' }; await sleep(50); }
    if (this.attached.has(key) || this.runs.has(key)) return { result: 'failed', stage: 'exists', code: -1, retry: true };
    const run: Run = { nonce: request.nonce, onExit, ...(request.openCodeProbe ? { openCodeProbe: true as const } : {}), ...(watch.onBroker ? { onBroker: watch.onBroker } : {}) };
    const forget = () => { if (this.runs.get(key) === run) this.runs.delete(key); };
    let asked: ChildProcessWithoutNullStreams | undefined;
    const ask = async (): Promise<any> => {
      if (watch.cancelled?.()) return { result: 'cancelled' };
      if (!(await this.start().catch(() => false)) || !this.broker) throw Object.assign(new Error('Runtime job broker is unavailable.'), { unsent: true });
      if (watch.cancelled?.()) return { result: 'cancelled' };
      let remaining = request.openCodeProbe ? Math.min(timeoutMs, 15_000, Math.floor((watch.openCodeProbeDeadline ?? Infinity) - performance.now())) : timeoutMs;
      if (request.openCodeProbe && remaining <= 0) return { result: 'cancelled' };
      if (request.openCodeProbe && watch.bindProbeBroker) {
        if (!this.brokerIdentity) return { result: 'failed', stage: 'probe-broker-identity' };
        // Bind the only broker allowed to create this named job durably before sending any part of the request.
        try { watch.bindProbeBroker(this.brokerIdentity); }
        catch { return { result: 'failed', stage: 'probe-broker-binding' }; }
        remaining = Math.min(remaining, Math.floor((watch.openCodeProbeDeadline ?? Infinity) - performance.now()));
        if (remaining <= 0) return { result: 'cancelled' };
      }
      if (request.openCodeProbe && watch.beforeProbeDispatch) {
        // Run the probe's own gate after broker readiness and durable binding. A refusal here has no job to end.
        const broker = this.broker;
        const refused: StartReply = { result: 'failed', stage: 'probe-start-refused', code: -1, probeEmpty: true };
        try { await watch.beforeProbeDispatch(); }
        catch (error) { return { ...refused, ...(error instanceof Error ? { probeRefusal: error } : {}) }; }
        remaining = Math.min(remaining, Math.floor((watch.openCodeProbeDeadline ?? Infinity) - performance.now()));
        if (remaining <= 0 || watch.cancelled?.() || this.broker !== broker || this.wedged?.broker === broker || this.attached.has(key) || this.runs.has(key)) return refused;
      }
      this.runs.set(key, run); asked = this.broker; watch.asked?.();
      // Windows Node's uptime uses GetTickCount64, the same monotonic clock the broker checks after dequeue and before resume.
      return this.ask(this.broker, request.openCodeProbe ? 'spawn-probe' : 'spawn', { key, ...request, ...(request.openCodeProbe ? { deadline: Math.floor(uptime() * 1000) + remaining } : {}) }, remaining);
    };
    let value: any;
    // a request that never reached a broker (the one it was written to had gone, not yet seen) created nothing: a new broker
    // is asked, once; one that reached none again (none could be started) is the caller's to start another way
    try { value = await ask().catch((error: { unsent?: boolean }) => { if (error?.unsent && !request.openCodeProbe) { forget(); return ask(); } throw error; }); }
    catch (error) {
      const e = error as { unsent?: boolean; dropped?: string; ended?: boolean; message?: string; id?: number };
      const timedOut = /did not answer in time/.test(e.message ?? '');
      if (request.openCodeProbe) {
        if (e.unsent && !asked) { forget(); return { result: 'failed', stage: 'unavailable', code: -1, retry: true }; }
        // Keep the generation and any handles, including a late job-held event from this broker.
        return { result: 'failed', stage: 'probe-start-unconfirmed', code: -1 };
      }
      // made, then left unanswered by a broker kept on purpose (B1), which may never resume it: that process is ended and let
      // go, and the start fails, never reported started (third review, 3)
      if (run.identity && this.runs.get(key) === run && timedOut && !e.ended) {
        await this.terminate(key); this.detach(key); this.wedge(asked, e.id);
        return { result: 'failed', stage: 'stuck', code: -1, kept: true };
      }
      // made and held here before its broker went, was ended as stuck or was stopped at Quit (its "made" event, told before it
      // runs): the process is this start's, so it is reported started and its owner holds it, ends it or sees its exit; the
      // next broker takes it back (second review, B6). One never resumed ended with its broker (its job kept kill-on-close
      // until then), and that next broker tells its exit.
      if (run.identity && this.runs.get(key) === run) return { result: 'started', identity: run.identity };
      // let go at Quit (stop) before anything of it was made, while that broker might still make it: never made another way
      // (second review, B9)
      if (e.dropped === 'stopped') { forget(); return { result: 'failed', stage: 'stopped', code: -1 }; }
      forget();
      if (e.unsent) return { result: 'failed', stage: 'unavailable', code: -1, retry: true };
      // unanswered by a broker that holds a job the next one would not take back (replaceable: a Terminal-panel shell, a Local
      // Strata command, a local MCP server, a runtime Node's spawn started), which is never ended for a start: the start is
      // cancelled instead, so it never runs (second review, B1); kept means it was asked to stop this start, not ended
      if (timedOut && !e.ended) {
        const cancelled = await this.terminate(key) === 'cancelled'; this.wedge(asked, e.id);
        return cancelled ? { result: 'failed', stage: 'stalled', code: -1 } : { result: 'failed', stage: 'stuck', code: -1, kept: true };
      }
      // the broker went, or was ended as stuck, before it made anything it said: what it had begun ended with it (its job kept
      // kill-on-close until the runtime was resumed). Only once it is seen gone (its close) is that so: 'stuck' until then.
      const gone = asked ? await this.gone(asked) : true;
      if (!gone) this.wedge(asked, e.id);
      return { result: 'failed', stage: !gone ? 'stuck' : timedOut ? 'timeout' : 'broker-lost', code: -1 };
    }
    if (request.openCodeProbe && !asked && value?.probeEmpty === true) return value;
    if (request.openCodeProbe && (value?.result === 'cancelled' || value?.result === 'failed')) {
      const empty = value.created === true ? value.gone === true : typeof value.stage === 'string' || value.result === 'cancelled';
      if (empty) {
        if (this.attached.has(key)) this.detach(key); else { forget(); this.unhold(run); }
        return { result: 'failed', stage: 'probe-start-refused', code: -1, probeEmpty: true };
      }
      return { result: 'failed', stage: 'probe-start-unconfirmed', code: -1 };
    }
    if (value?.result === 'cancelled') { forget(); this.unhold(run); return { result: 'cancelled' }; }
    if (value?.result === 'started' && Number.isSafeInteger(value.pid) && value.pid > 0 && /^\d{1,20}$/.test(value.createdAt ?? '') && typeof value.executable === 'string' && value.executable.length < 32768) {
      run.identity = { pid: value.pid as number, createdAt: value.createdAt as string, executable: value.executable as string };
      if (Array.isArray(value.handles) && value.handles.length === 2 && value.handles.every((h: unknown) => Number.isSafeInteger(h) && (h as number) >= 0)) run.handles = [value.handles[0], value.handles[1]];
      if (this.broker === asked) { if (!request.openCodeProbe || run.handles?.[1]) this.attached.add(key); }
      // its broker went right after it answered: the runtime runs on, and the next broker takes it back
      else { run.orphan = true; void this.start().then((ok) => { if (!ok) this.abandon(); }); }
      return { result: 'started', identity: run.identity, ...(value.cleared === false ? { cleared: false as const } : {}) };
    }
    if (request.openCodeProbe) return { result: 'failed', stage: 'probe-start-unconfirmed', code: -1 };
    forget(); this.unhold(run);
    // started, with an identity that cannot be checked: not taken, and ended (it ran, so it is never started a second way)
    if (value?.result === 'started') { void this.terminate(key); return { result: 'failed', stage: 'identity', code: -1 }; }
    if (value?.result === 'exists') return { result: 'failed', stage: 'exists', code: -1, retry: true };
    const stage = typeof value?.stage === 'string' ? value.stage.slice(0, 40) : 'broker', code = Number.isSafeInteger(value?.code) ? value.code : -1;
    // decided before the runtime ran: no process was made, or the one made (never resumed) was confirmed ended; a refusal
    // Node's spawn of the same file would meet too is reported as that refusal
    const retry = value?.created === true ? value.gone === true : !(stage === 'create' && SPAWN_REFUSALS.has(code));
    return { result: 'failed', stage, code, retry, ...(value?.created === true && Number.isSafeInteger(value.pid) ? { made: value.pid as number } : {}) };
  }
  /** End a runtime a broker started, through the handle it created it with (or took back); a start not yet resumed is
   * cancelled. */
  async terminate(key: string): Promise<'ended' | 'gone' | 'cancelled' | 'detached' | 'refused'> {
    try { const value = await this.call('terminate', { key }); return (['ended', 'gone', 'cancelled', 'detached', 'refused'] as const).find(r => r === value?.result) ?? 'refused'; }
    catch { return 'refused'; }
  }
  /** The exit code of a runtime a broker started, read from its handle: undefined while it runs or when unknown. */
  async exitOf(key: string): Promise<number | undefined> {
    if (!this.runs.get(key)?.identity) return undefined;
    try { const value = await this.call('exit-of', { key }); return value?.result === 'exited' && Number.isSafeInteger(value.code) ? value.code : undefined; }
    catch { return undefined; }
  }
  /** Stop telling the exit of the runtime started under key to listener (the run itself stays until it is let go). */
  offExit(key: string, listener: (code: number) => void) { const run = this.runs.get(key); if (run && run.onExit === listener) run.onExit = () => undefined; }
  /** The identity a runtime started under key was created with, while it is held. */
  startedAs(key: string): OwnedProcessIdentity | undefined { return this.runs.get(key)?.identity; }
  /** Attach a job to a child this service just spawned (exact executable, parent = this process) before it receives
   * any request. Returns the identity the broker observed, or undefined when ownership is unavailable. A runtime this broker
   * started itself (startRuntime) is in its job from creation: its identity is returned, never attached again. */
  own(key: string, pid: number, executable: string, owner = process.pid): Promise<OwnedProcessIdentity | undefined> {
    const started = this.runs.get(key)?.identity;
    // its image was checked against the file asked for, by its identity, before it ran: the owner may name that file another
    // way (a link, a junction, a short name), so it is compared the same way here
    if (started) return Promise.resolve(started.pid === pid && sameExecutable(started.executable, executable) ? started : undefined);
    return this.attachJob('own', key, pid, executable, owner);
  }
  /** A Terminal-panel session's shell (Herdr H5, 2026-11-07): the same exact attach as own, with kill-on-close added, so the
   * shell's whole tree ends when its handle closes. Its normal end is endJob then detach; a shell that exited by itself
   * is let go with release (what it started keeps running). Runtimes never use it. */
  ownTerminal(key: string, pid: number, executable: string, owner = process.pid): Promise<OwnedProcessIdentity | undefined> { return this.attachJob('own-terminal', key, pid, executable, owner); }
  /** A Local · Strata command's shell (2026-11-11, local-command.ts): ownTerminal's attach and kill-on-close, with at most
   * limit processes alive at once in its job (a start past it is refused by Windows; limitHit says so). Ended with
   * endJob, then detach. */
  ownCommand(key: string, pid: number, executable: string, limit: number, owner = process.pid): Promise<OwnedProcessIdentity | undefined> { return this.attachJob('own-command', key, pid, executable, owner, limit); }
  /** Whether a start in a command's job was refused at its process limit since it was attached (false when it was not,
   * or the job cannot be asked). */
  async limitHit(key: string): Promise<boolean> {
    if (!this.attached.has(key)) return false;
    try { return (await this.call('limit-hit', { key }))?.result === 'hit'; } catch { return false; }
  }
  /** Clear kill-on-close, then close the handle (a terminal shell that exited by itself). 'kept' when it could not be
   * cleared: the handle then stays held and ends with the broker. */
  async release(key: string): Promise<'released' | 'kept' | 'detached'> {
    if (!this.attached.has(key)) return 'detached';
    try {
      const value = await this.call('release', { key });
      if (value?.result === 'kept') return 'kept';
      this.attached.delete(key); this.forced.delete(key); this.endWedged();
      return value?.result === 'released' ? 'released' : 'detached';
    } catch { return 'kept'; }
  }
  private async attachJob(op: 'own' | 'own-terminal' | 'own-command', key: string, pid: number, executable: string, owner: number, limit?: number): Promise<OwnedProcessIdentity | undefined> {
    // as in startRuntime: a job held under this key after an earlier runtime's normal end is let go as before
    if (this.held.has(key)) this.releaseKey(key);
    try {
      const value = await this.call(op, { key, pid, executable, owner, ...(limit !== undefined ? { limit } : {}) });
      if (value?.result !== 'attached' || !/^\d{1,20}$/.test(value.createdAt ?? '') || typeof value.executable !== 'string') return undefined;
      this.attached.add(key);
      return { pid, createdAt: value.createdAt, executable: value.executable };
    } catch (error) {
      // unanswered in time: the broker answers in order and may still attach it, so it is asked to let that job go after, and
      // holds no job this service does not list (third review, 6)
      if (/did not answer in time/.test((error as Error)?.message ?? '')) void this.call('release', { key }).catch(() => undefined);
      return undefined;
    }
  }
  isAttached(key: string) { return this.attached.has(key); }
  /** Adopt into this generation's job what its runtime started since the job attached outside it (by parent chain). */
  async adopt(key: string): Promise<{ adopted: number; missed: number } | undefined> {
    if (!this.attached.has(key)) return undefined;
    try { const value = await this.call('adopt', { key }); return value?.result === 'adopted' && Number.isSafeInteger(value.adopted) && Number.isSafeInteger(value.missed) ? { adopted: value.adopted, missed: value.missed } : undefined; }
    catch { return undefined; }
  }
  /** Mark a generation's end as forced (Stop, Quit, the watchdog; never a normal finish). Keys of a runtime with several
   * transports are `<generation>:<n>`, so the generation covers them all. Bounded: the oldest marks are dropped. */
  force(generation: string) { this.forced.add(generation); if (this.forced.size > 256) this.forced.delete(this.forced.values().next().value!); }
  isForced(key: string) { return this.forced.has(key) || this.forced.has(key.split(':')[0]!); }
  /** Adopt into this job what its live members started outside it (by parent chain from each live member): a program Git Bash
   * started breaks away from the job (Cygwin's spawn asks for it whenever the job allows breakaway, as a runtime's does).
   * Measured by real turns on 2026-11-20 (docs/research/kept-shells-proof-2026-11-20.md). */
  async adoptMembers(key: string): Promise<{ adopted: number; missed: number } | undefined> {
    if (!this.attached.has(key)) return undefined;
    try { const value = await this.call('adopt-members', { key }); return value?.result === 'adopted' && Number.isSafeInteger(value.adopted) && Number.isSafeInteger(value.missed) ? { adopted: value.adopted, missed: value.missed } : undefined; }
    catch { return undefined; }
  }
  /** End every process of this generation's job in one call (forced ends only). adopt (a runtime's job, a kept process's;
   * never a Terminal-panel shell's): what its live members started outside it is brought in first (adoptMembers), so a
   * Git Bash shell's program ends with its bash. */
  async endJob(key: string, options: { adopt?: boolean; openCodeProbe?: { recover: boolean; beforeDeadline: () => boolean } } = {}): Promise<{ result: 'ended' | 'detached' | 'refused'; remaining?: number; adopted?: number; measurement?: OpenCodeProbeMeasurement }> {
    try {
      let value: any;
      if (options.openCodeProbe) {
        if (!this.runs.get(key)?.openCodeProbe || options.openCodeProbe.recover && !(await this.start()) || !this.broker || !this.attached.has(key) || !options.openCodeProbe.beforeDeadline()) return { result: 'detached' };
        // No late request after the probe owner's deadline, and no member adoption in its no-breakaway job.
        value = await this.ask(this.broker, 'end-job', { key });
      } else {
        if (!this.attached.has(key)) return { result: 'detached' };
        value = await this.call('end-job', { key, ...(options.adopt ? { adopt: true } : {}) });
      }
      const result = (['ended', 'detached', 'refused'] as const).find(r => r === value?.result) ?? 'refused';
      const measurement = value?.measurement;
      return { result, ...(Number.isSafeInteger(value?.remaining) ? { remaining: value.remaining } : {}), ...(Number.isSafeInteger(value?.adopted) && value.adopted > 0 ? { adopted: value.adopted } : {}), ...(measurement ? { measurement } : {}) };
    } catch { return { result: 'refused' }; }
  }
  async members(key: string): Promise<JobSnapshot> {
    if (!this.attached.has(key)) return { attached: false, members: [] };
    try {
      const value = await this.call('members', { key });
      const members = Array.isArray(value?.members) ? value.members.filter(validMember) as JobMember[] : [];
      return { attached: value?.attached === true, runtimeAlive: value?.runtimeAlive, members, ...(value?.error ? { error: String(value.error) } : {}) };
    } catch (error) { return { attached: false, members: [], error: (error as Error).message }; }
  }
  /** End one exact member. With a key the process must still be a member of that job; without one (after a restart)
   * only an exact Codex file helper with the recorded identity can be ended. */
  async end(key: string | undefined, member: { pid: number; createdAt: string; executable: string }, requireHelper: boolean): Promise<EndResult> {
    try {
      const value = await this.call('end', { key: key && this.attached.has(key) ? key : null, pid: member.pid, createdAt: member.createdAt, executable: member.executable, requireHelper });
      return (['gone', 'same', 'not-member', 'reused', 'inaccessible', 'detached', 'refused', 'not-helper'] as const).find(r => r === value?.result) ?? 'refused';
    } catch { return 'refused'; }
  }
  async describe(pid: number): Promise<JobMember | undefined> {
    try { const value = await this.call('describe', { pid }); return validMember(value) ? value : undefined; } catch { return undefined; }
  }
  /**
   * Kept processes (the owner, 2026-11-20). A runtime that ended normally (no forced end) and left
   * members running in its job, or a Local · Strata command whose job still runs at its turn's normal end, is held here
   * instead of let go: still attached, so the app can end the whole tree later (endJob), and still separate from every other
   * generation's job. The service keeps it (claimHeld) once the turn's result and the exit evidence allow it, or lets it go
   * the way it went before this change (releaseHeld: release when given, else detach). One that nobody claims within HELD_MS
   * (a voice brain, a model listing: users of the job outside the managed service) is let go by itself, as before.
   */
  holdAfterExit(key: string, generation: string, info: { atExit: NonNullable<RuntimeTree['atExit']>; command?: string; release?: () => Promise<void> | void }) {
    if (!this.attached.has(key)) { void info.release?.(); return; }
    const prior = this.held.get(key); if (prior) clearTimeout(prior.timer);
    const timer = setTimeout(() => this.releaseKey(key), HELD_MS); timer.unref?.();
    this.held.set(key, { generation, atExit: info.atExit, ...(info.command ? { command: info.command } : {}), ...(info.release ? { release: info.release } : {}), timer });
  }
  /** What a generation's runtime left held at its normal end (holdAfterExit), by key. */
  heldFor(generation: string): Array<{ key: string; atExit: NonNullable<RuntimeTree['atExit']>; command?: string }> {
    return [...this.held].filter(([, h]) => h.generation === generation).map(([key, h]) => ({ key, atExit: h.atExit, ...(h.command ? { command: h.command } : {}) }));
  }
  /** The service keeps these jobs (kept-processes.ts): they stay attached under their keys until it ends them (endJob) and
   * lets them go (detach). A started runtime's exit and broker notices are no longer told to its turn, which has ended. */
  claimHeld(generation: string): string[] {
    const keys: string[] = [];
    for (const [key, h] of [...this.held]) {
      if (h.generation !== generation) continue;
      clearTimeout(h.timer); this.held.delete(key); keys.push(key);
      const run = this.runs.get(key); if (run) { run.onExit = () => undefined; delete run.onBroker; }
    }
    return keys;
  }
  /** Not kept: let go the way each went before kept processes (a runtime's job detached, a Strata command's job ended). */
  releaseHeld(generation: string) { for (const [key, h] of [...this.held]) if (h.generation === generation) this.releaseKey(key); }
  private releaseKey(key: string) {
    const h = this.held.get(key); if (!h) return;
    clearTimeout(h.timer); this.held.delete(key);
    if (h.release) { void Promise.resolve().then(h.release).catch(() => undefined); return; }
    this.detach(key);
  }
  /** Let a job go; for a runtime a broker started, the copies of its handles this service holds go with it (their values are
   * forgotten here as they are sent, so none is ever closed twice; with no broker running they stay until this service
   * exits). */
  detach(key: string) {
    const waiting = this.held.get(key); if (waiting) { clearTimeout(waiting.timer); this.held.delete(key); }
    this.forced.delete(key);
    const run = this.runs.get(key); this.runs.delete(key);
    const held = this.attached.delete(key);
    if (!this.broker || !held && !run?.handles) return;
    void this.call('detach', { key, process: run?.handles?.[0] ?? 0, job: run?.handles?.[1] ?? 0 }).catch(() => undefined);
    this.endWedged();
  }
  /** Marks a broker that left a start unanswered and was kept (wedged), while it is still the one in use. */
  private wedge(broker: ChildProcessWithoutNullStreams | undefined, id: number | undefined) {
    if (broker && broker === this.broker) this.wedged = { broker, ...(id !== undefined ? { id } : {}), at: new Date().toISOString() };
  }
  /** A wedged broker is ended as soon as the next one would take back everything it holds (replaceable). */
  private endWedged() {
    const w = this.wedged;
    if (!w || w.broker !== this.broker || !this.replaceable()) return;
    this.unavailable = 'Runtime job broker stopped answering.'; try { w.broker.kill(); } catch { /* already gone */ }
  }
  /** Since when the broker in use has left a start unanswered and is kept (wedged), for the Health list; undefined when not. */
  wedgedSince(): string | undefined { return this.wedged && this.wedged.broker === this.broker ? this.wedged.at : undefined; }
  /** Start the broker now (the service's boot, Herdr H1) instead of at the first managed turn. Never throws. */
  warm(): Promise<boolean> { return this.start().catch(() => false); }
  /** Exact process identity through the broker's own handle (windows-process.ts). Undefined when the broker cannot
   * answer, so the caller can fall back; end terminates only the exact expected process. */
  async inspect(pid: number, expected?: OwnedProcessIdentity, end = false): Promise<ProcessObservation | undefined> {
    try {
      const value = await this.call('inspect', { pid, createdAt: expected?.createdAt ?? null, executable: expected?.executable ?? null, end });
      if (!['same', 'gone', 'reused', 'inaccessible'].includes(value?.state)) return undefined;
      const id = value.identity;
      if (id !== undefined && (id?.pid !== pid || !/^\d{1,20}$/.test(id?.createdAt ?? '') || typeof id?.executable !== 'string' || id.executable.length > 32768)) return undefined;
      return { state: value.state, ...(id ? { identity: { pid, createdAt: id.createdAt, executable: id.executable } } : {}) };
    } catch { return undefined; }
  }
  /** Quit (managed shutdown), or a test done with this broker: it is let go. The runtimes it started run on, held in this
   * service, until a broker started later takes them back or this service exits (then their lifetime job ends them, as
   * libuv's ends a service's own children); none is started here to take them back. */
  stop() {
    this.drop('stopped');
    const starting = this.launching; this.launching = undefined; this.starting = undefined;
    try { starting?.stdin.end(); } catch { /* already gone */ }
    if (starting && starting.exitCode === null && !starting.killed) {
      try { starting.kill(); } catch { /* already gone */ }
    }
  }
}

function validMember(m: any): boolean {
  return !!m && Number.isSafeInteger(m.pid) && m.pid > 0 && typeof m.createdAt === 'string' && /^\d{1,20}$/.test(m.createdAt) && ['runtime', 'fs-helper', 'mxc-launcher', 'other'].includes(m.role) && ['running', 'inaccessible'].includes(m.state) && (m.executable === undefined || m.executable === null || typeof m.executable === 'string' && m.executable.length < 32768);
}

const sameFile = (a?: string | null, b?: string | null) => !!a && !!b && path.win32.resolve(a).toLowerCase() === path.win32.resolve(b).toLowerCase();
/** The system console host: created by Windows for a console client, never inherits the runtime's pipes, and exits
 * with its client. It is neither ended nor reported. */
export const isSystemConsoleHost = (exe?: string | null) => sameFile(exe, path.win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'conhost.exe'));
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** What was left of a generation's job when its runtime exited (custody evidence). live counts every member still
 * running, an unreadable one included; the console host is not counted. Undefined when the job could not be read. */
export function jobAtExit(snapshot: JobSnapshot): RuntimeTree['atExit'] {
  if (!snapshot.attached || snapshot.error) return undefined;
  const live = snapshot.members.filter(m => !isSystemConsoleHost(m.executable));
  const survivors = live.slice(0, 16).map(m => ({ pid: m.pid, createdAt: m.createdAt, ...(m.executable ? { executable: m.executable } : {}), role: m.role === 'runtime' ? 'other' as const : m.role, appContainer: m.appContainer ?? null, parentAlive: m.parentAlive ?? null, reason: m.state === 'running' ? 'still running in the job of this generation when its runtime exited' : 'its identity could not be read' }));
  return { live: live.length, at: new Date().toISOString(), ...(survivors.length ? { survivors } : {}) };
}

export interface HelperCleanup { attached: boolean; ended: RuntimeTreeProcess[]; blockers: RuntimeTreeProcess[]; runtimeAlive?: boolean }

/**
 * After a completed turn whose runtime did not exit on its own: end only this generation's abandoned Codex file
 * helpers. A member qualifies when it is (1) in this runtime's job, (2) running the runtime's exact executable with the
 * exact helper argument, (3) orphaned (its launcher is gone) and (4) idle across two observations. Everything else is
 * reported as a blocker for an explicit, scoped decision; nothing is ended by name, by bare PID or because time passed.
 */
export async function reapAbandonedHelpers(jobs: Pick<RuntimeJobs, 'members' | 'end'>, key: string, runtime: OwnedProcessIdentity, gapMs = 1200): Promise<HelperCleanup> {
  const first = await jobs.members(key);
  if (!first.attached) return { attached: false, ended: [], blockers: [] };
  const others = (snapshot: JobSnapshot) => snapshot.members.filter(m => m.role !== 'runtime' && !(m.pid === runtime.pid && m.createdAt === runtime.createdAt) && !isSystemConsoleHost(m.executable));
  if (!others(first).length) return { attached: true, ended: [], blockers: [], runtimeAlive: first.runtimeAlive };
  await sleep(gapMs);
  const second = await jobs.members(key);
  if (!second.attached) return { attached: false, ended: [], blockers: [] };
  const ended: RuntimeTreeProcess[] = [], blockers: RuntimeTreeProcess[] = [];
  const record = (m: JobMember, reason?: string): RuntimeTreeProcess => ({ pid: m.pid, createdAt: m.createdAt, ...(m.executable ? { executable: m.executable } : {}), role: m.role === 'runtime' ? 'other' : m.role, appContainer: m.appContainer ?? null, parentAlive: m.parentAlive ?? null, ...(reason ? { reason } : {}) });
  for (const m of others(second)) {
    const before = first.members.find(x => x.pid === m.pid && x.createdAt === m.createdAt);
    const reason = m.state !== 'running' ? 'its identity could not be read'
      : m.role !== 'fs-helper' ? (m.role === 'mxc-launcher' ? 'a Codex sandbox launcher is still running' : 'it is not a Codex file helper')
      : !sameFile(m.executable, runtime.executable) ? 'it runs a different executable than this runtime'
      : m.parentAlive !== false ? 'its launcher is still running'
      : !before || before.cpu !== m.cpu ? 'it is still using CPU'
      : undefined;
    if (reason) { blockers.push(record(m, reason)); continue; }
    const result = await jobs.end(key, { pid: m.pid, createdAt: m.createdAt, executable: m.executable! }, true);
    const entry = { ...record(m), ended: { at: new Date().toISOString(), by: 'agentic-os' as const, result } };
    (result === 'gone' ? ended : blockers).push(result === 'gone' ? entry : { ...entry, reason: `ending it was not confirmed (${result})` });
  }
  return { attached: true, ended, blockers, runtimeAlive: second.runtimeAlive };
}

/** Shared by every managed runtime in this service. */
export const runtimeJobs = new RuntimeJobs();
