// Use a single namespace across Windows logon sessions. Both the broker and recovery use the same
// unpredictable generation, and a broker refuses a pre-existing object instead of attaching to it.
export const WINDOWS_PROBE_JOB_PREFIX = 'Global\\LatticeAspect.OpenCodeProbe.';
export const isProbeGeneration = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
export const isProbeProcessCreation = (value: unknown): value is string => typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value);
export const isProbePid = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 0xffffffff;
export const isProbeSid = (value: unknown): value is string => typeof value === 'string' && /^S-1-\d{1,15}(?:-\d{1,10}){1,15}$/.test(value);

export interface ProbeProcessIdentity { pid: number; createdAt: string }
export interface ProbeEvidenceRequest {
  creator: { pid: number; createdAt: string | null };
  broker?: ProbeProcessIdentity;
  generation?: string;
}
export type ProbeProcessState = 'live' | 'gone' | 'unknown';
export type ProbeJobState = 'empty' | 'active' | 'absent' | 'unknown';
export interface ProbeObservation { creator: ProbeProcessState; broker?: ProbeProcessState; job?: ProbeJobState }
export interface ProbeEvidence { createdAt?: string; rows: ProbeObservation[] }

export const WINDOWS_PROBE_EVIDENCE_SOURCE = String.raw`
using System;
using System.Runtime.InteropServices;
public static class AOSProbeEvidence {
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetProcessTimes(IntPtr process, out long created, out long exited, out long kernel, out long user);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint timeout);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern IntPtr OpenJobObject(uint access, bool inherit, string name);
  [StructLayout(LayoutKind.Sequential)]
  struct Accounting {
    public long User, Kernel, ThisPeriodUser, ThisPeriodKernel;
    public uint PageFaults, TotalProcesses, ActiveProcesses, TerminatedProcesses;
  }
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr job, int kind, out Accounting info, int size, out int written);
  public static string Process(uint pid, string expected) {
    if (pid == 0) return "gone";
    IntPtr handle = OpenProcess(0x101000, false, pid); // query limited information + synchronize, no termination access
    if (handle == IntPtr.Zero) return Marshal.GetLastWin32Error() == 87 ? "gone" : "unknown";
    try {
      uint wait = WaitForSingleObject(handle, 0);
      if (wait == 0) return "gone";
      if (wait != 258) return "unknown";
      long created, exited, kernel, user;
      if (!GetProcessTimes(handle, out created, out exited, out kernel, out user) || created <= 0) return "unknown";
      if (expected == "-") return created.ToString(System.Globalization.CultureInfo.InvariantCulture);
      if (String.IsNullOrEmpty(expected)) return "unknown"; // a live legacy PID has no recorded creation time
      return created.ToString(System.Globalization.CultureInfo.InvariantCulture) == expected ? "live" : "gone";
    } finally { CloseHandle(handle); }
  }
  public static string Job(string generation) {
    IntPtr job = OpenJobObject(0x4, false, @"${WINDOWS_PROBE_JOB_PREFIX}" + generation); // JOB_OBJECT_QUERY
    if (job == IntPtr.Zero) return Marshal.GetLastWin32Error() == 2 ? "absent" : "unknown";
    try {
      Accounting info; int written;
      int size = Marshal.SizeOf(typeof(Accounting));
      if (!QueryInformationJobObject(job, 1, out info, size, out written) || written != size) return "unknown";
      return info.ActiveProcesses == 0 ? "empty" : "active";
    } finally { CloseHandle(job); }
  }
}
`;
