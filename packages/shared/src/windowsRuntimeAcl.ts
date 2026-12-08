// Owner-private Windows ACL checks for runtime files that carry local credentials.
// chmod does not restrict Windows ACLs, so callers verify (and, for directories they
// own, narrow) the DACL instead. Shared by the backend and the desktop main process.
import { execProcessFile } from "./processRuntime";

const WINDOWS_TRUSTED_RUNTIME_ACL_SIDS = new Set([
  "S-1-5-18", // LocalSystem
  "S-1-5-32-544", // Builtin Administrators
]);
const WINDOWS_RUNTIME_ACL_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$target = $env:SYNARA_RUNTIME_ACL_TARGET",
  "$item = Get-Item -LiteralPath $target -Force",
  "$acl = Get-Acl -LiteralPath $target",
  "$currentSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
  "$ownerAccount = New-Object System.Security.Principal.NTAccount($acl.Owner)",
  "$ownerSid = $ownerAccount.Translate([System.Security.Principal.SecurityIdentifier]).Value",
  "$sddl = $acl.GetSecurityDescriptorSddlForm([System.Security.AccessControl.AccessControlSections]::All)",
  "$rawDescriptor = New-Object System.Security.AccessControl.RawSecurityDescriptor($sddl)",
  "$hasDacl = $null -ne $rawDescriptor.DiscretionaryAcl",
  "$rules = @($acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]) | ForEach-Object { [pscustomobject]@{ sid = $_.IdentityReference.Value; type = $_.AccessControlType.ToString() } })",
  "[pscustomobject]@{ currentSid = $currentSid; ownerSid = $ownerSid; hasDacl = $hasDacl; isReparsePoint = [bool]($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint); rules = $rules } | ConvertTo-Json -Compress -Depth 4",
].join("; ");
const WINDOWS_RUNTIME_ACL_ENCODED_COMMAND = Buffer.from(
  WINDOWS_RUNTIME_ACL_SCRIPT,
  "utf16le",
).toString("base64");

export function makeWindowsRuntimeAclPowerShellInvocation(targetPath: string) {
  return {
    args: ["-NoProfile", "-NonInteractive", "-EncodedCommand", WINDOWS_RUNTIME_ACL_ENCODED_COMMAND],
    options: {
      encoding: "utf8" as const,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
      timeout: 5_000,
      env: { ...process.env, SYNARA_RUNTIME_ACL_TARGET: targetPath },
    },
  };
}

export interface WindowsRuntimeAclSnapshot {
  readonly currentSid: string;
  readonly ownerSid: string;
  readonly hasDacl: boolean;
  readonly isReparsePoint: boolean;
  readonly rules: ReadonlyArray<{
    readonly sid: string;
    readonly type: string;
  }>;
}

export function isOwnerPrivateWindowsRuntimeAcl(snapshot: WindowsRuntimeAclSnapshot): boolean {
  if (!snapshot.hasDacl || snapshot.isReparsePoint || snapshot.ownerSid !== snapshot.currentSid) {
    return false;
  }
  return snapshot.rules.every(
    (rule) =>
      rule.type !== "Allow" ||
      rule.sid === snapshot.currentSid ||
      WINDOWS_TRUSTED_RUNTIME_ACL_SIDS.has(rule.sid),
  );
}

export function parseWindowsRuntimeAclSnapshot(raw: string): WindowsRuntimeAclSnapshot {
  const parsed = JSON.parse(raw) as Partial<WindowsRuntimeAclSnapshot>;
  if (
    typeof parsed.currentSid !== "string" ||
    typeof parsed.ownerSid !== "string" ||
    typeof parsed.hasDacl !== "boolean" ||
    typeof parsed.isReparsePoint !== "boolean" ||
    !Array.isArray(parsed.rules) ||
    parsed.rules.some(
      (rule) =>
        typeof rule !== "object" ||
        rule === null ||
        typeof rule.sid !== "string" ||
        typeof rule.type !== "string",
    )
  ) {
    throw new Error("invalid Windows ACL response");
  }
  return parsed as WindowsRuntimeAclSnapshot;
}

// The state directory inherits the profile DACL, which other tools (e.g. the Codex
// Windows sandbox group) may extend. Only an owned, non-reparse directory is narrowed
// to the owner, LocalSystem and Administrators; callers re-verify afterwards.
const WINDOWS_PROTECT_RUNTIME_DIRECTORY_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$item = Get-Item -LiteralPath $env:SYNARA_RUNTIME_ACL_TARGET -Force",
  "if (-not $item.PSIsContainer -or ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) { throw 'Refusing unsafe runtime directory' }",
  "$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User",
  "if ($item.GetAccessControl('Owner').GetOwner([System.Security.Principal.SecurityIdentifier]).Value -ne $sid.Value) { throw 'Runtime directory belongs to another user' }",
  "$acl = $item.GetAccessControl('Access')",
  "$acl.SetAccessRuleProtection($true, $false)",
  "foreach ($rule in @($acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))) { [void]$acl.RemoveAccessRuleSpecific($rule) }",
  "foreach ($id in @($sid.Value, 'S-1-5-18', 'S-1-5-32-544')) { $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule((New-Object System.Security.Principal.SecurityIdentifier($id)), 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow'))) }",
  "$item.SetAccessControl($acl)",
].join("; ");

/** Narrows an owned directory to its owner, LocalSystem and Administrators. Re-verify afterwards. */
export function protectWindowsRuntimeDirectory(
  directoryPath: string,
  signal?: AbortSignal,
): Promise<void> {
  const invocation = makeWindowsRuntimeAclPowerShellInvocation(directoryPath);
  return new Promise((resolve, reject) => {
    execProcessFile(
      "powershell.exe",
      [
        ...invocation.args.slice(0, -1),
        Buffer.from(WINDOWS_PROTECT_RUNTIME_DIRECTORY_SCRIPT, "utf16le").toString("base64"),
      ],
      { ...invocation.options, platform: "win32", ...(signal ? { signal } : {}) },
      (cause) => (cause ? reject(cause) : resolve()),
    );
  });
}

/** Reads the owner and DACL of a path without blocking the event loop. */
export function readWindowsRuntimeAcl(
  targetPath: string,
  signal?: AbortSignal,
): Promise<WindowsRuntimeAclSnapshot> {
  const invocation = makeWindowsRuntimeAclPowerShellInvocation(targetPath);
  return new Promise((resolve, reject) => {
    execProcessFile(
      "powershell.exe",
      invocation.args,
      { ...invocation.options, platform: "win32", ...(signal ? { signal } : {}) },
      (cause, stdout) => {
        if (cause) return reject(cause);
        try {
          resolve(parseWindowsRuntimeAclSnapshot(stdout));
        } catch (error) {
          reject(error);
        }
      },
    );
  });
}
