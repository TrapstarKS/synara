import { execFile, execFileSync } from "node:child_process";
import { win32 } from "node:path";

function invocation(script, environment) {
  return [
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(`$ErrorActionPreference = 'Stop'; ${script}`, "utf16le").toString("base64"),
    ],
    {
      encoding: "utf8",
      windowsHide: true,
      // Cold PowerShell start plus ACL work can exceed 10s on busy machines and CI runners.
      timeout: 30_000,
      env: { ...process.env, ...environment },
      stdio: ["ignore", "pipe", "pipe"],
    },
  ];
}

const windowsSystemRoot = (env) =>
  env.SystemRoot?.trim() || env.SYSTEMROOT?.trim() || "C:\\Windows";

/** System `taskkill.exe`, resolved from SystemRoot like the shared platform runtime, never PATH. */
export function windowsTaskkillPath(env = process.env) {
  return win32.join(windowsSystemRoot(env), "System32", "taskkill.exe");
}

/**
 * Terminates an owned process and all of its descendants (`taskkill /T /F`). Synchronous
 * so it also works from an `exit` handler. Returns false when the tree could not be stopped.
 */
export function killWindowsProcessTree(pid, { run = execFileSync, env = process.env } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    run(windowsTaskkillPath(env), ["/pid", String(pid), "/T", "/F"], {
      windowsHide: true,
      timeout: 5_000,
      stdio: "ignore",
      env: { SystemRoot: windowsSystemRoot(env), WINDIR: windowsSystemRoot(env) },
    });
    return true;
  } catch {
    return false;
  }
}

export function powershell(script, environment = {}) {
  return execFileSync(...invocation(script, environment)).trim();
}

// chmod does not restrict Windows ACLs. Check before reading or writing credentials.
const privatePathCheck = `
    $item = Get-Item -LiteralPath $privatePath -Force
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Private path is a reparse point' }
    $acl = Get-Acl -LiteralPath $item.FullName
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $owner = $acl.GetOwner([Security.Principal.SecurityIdentifier])
    if ($owner.Value -ne $sid.Value) { throw 'Private path belongs to another user' }
    $raw = New-Object Security.AccessControl.RawSecurityDescriptor($acl.Sddl)
    if ($null -eq $raw.DiscretionaryAcl) { throw 'Private path has no DACL' }
    foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
      if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin @($sid.Value, 'S-1-5-18', 'S-1-5-32-544')) {
        throw 'Private path is accessible by other users; use a private directory under your user profile'
      }
    }
  `;

export function assertPrivateWindowsPath(path) {
  powershell(`$privatePath = $env:SYNARA_MOBILE_PRIVATE_PATH\n${privatePathCheck}`, {
    SYNARA_MOBILE_PRIVATE_PATH: path,
  });
}

// Other tools (e.g. the Codex Windows sandbox) can grant groups read access that this
// directory inherits. Only for companion-owned paths: drop inheritance and keep the
// owner, SYSTEM and Administrators, then validate as usual.
export function ensurePrivateWindowsPath(path) {
  powershell(
    `$item = Get-Item -LiteralPath $env:SYNARA_MOBILE_PRIVATE_PATH -Force
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Private path is a reparse point' }
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $acl = $item.GetAccessControl('Owner')
    if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid.Value) { throw 'Private path belongs to another user' }
    $acl = $item.GetAccessControl('Access')
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($rule in @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))) { [void]$acl.RemoveAccessRuleSpecific($rule) }
    $inherit = if ($item.PSIsContainer) { 'ContainerInherit, ObjectInherit' } else { 'None' }
    foreach ($id in @($sid.Value, 'S-1-5-18', 'S-1-5-32-544')) {
      $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule((New-Object Security.Principal.SecurityIdentifier($id)), 'FullControl', $inherit, 'None', 'Allow')))
    }
    $item.SetAccessControl($acl)`,
    { SYNARA_MOBILE_PRIVATE_PATH: path },
  );
  assertPrivateWindowsPath(path);
}

/** Validate a runtime directory and file without blocking HTTP or WebSocket heartbeats. */
export function assertPrivateWindowsPaths(paths, run = execFile) {
  return new Promise((resolve, reject) =>
    run(
      ...invocation(
        `$privatePaths = ConvertFrom-Json -InputObject $env:SYNARA_MOBILE_PRIVATE_PATHS
         foreach ($privatePath in $privatePaths) {
           if ($privatePath -isnot [string] -or [string]::IsNullOrWhiteSpace($privatePath)) { throw 'Invalid private path' }
           ${privatePathCheck}
         }`,
        { SYNARA_MOBILE_PRIVATE_PATHS: JSON.stringify(paths) },
      ),
      (error) => (error ? reject(error) : resolve()),
    ),
  );
}
