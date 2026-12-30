'use strict';
// Who owns a folder on Windows, and where the other users' profiles are. Node knows neither
// (stat() answers uid 0 there), so Windows PowerShell is asked. Only .NET classes are used, no
// cmdlets of a module: started from PowerShell 7 the server hands down a PSModulePath with which
// Windows PowerShell cannot load its own Get-Acl.
const P = require('path');
const { run, envGet } = require('./exec');

const LOOK_MS = 8000; // the dialog gives up after 15 seconds; a first PowerShell can take several
const PEOPLE = /^S-1-(5-21|12-1)-[\d-]+$/; // accounts of the machine, a domain or Entra ID; not services

// The folder comes in the environment, so nothing in its name is ever read as code. The answer is
// base64 of UTF-8 lines, whatever the code page of the console is.
const SCRIPT = `
$ErrorActionPreference = 'Stop'
$out = [Collections.Generic.List[string]]::new()
$t = [string][char]9
$out.Add('me' + $t + [Security.Principal.WindowsIdentity]::GetCurrent().User.Value)
try {
  $sid = [IO.Directory]::GetAccessControl($env:GHOSTDEV_FOLDER, 'Owner').GetOwner([Security.Principal.SecurityIdentifier])
  $name = $sid.Value
  try { $name = $sid.Translate([Security.Principal.NTAccount]).Value } catch { }
  $out.Add('owner' + $t + $sid.Value + $t + $name)
} catch { }
try {
  $list = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey('SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\ProfileList')
  foreach ($id in $list.GetSubKeyNames()) {
    $key = $list.OpenSubKey($id)
    if ($key) { $out.Add('profile' + $t + $id + $t + [string]$key.GetValue('ProfileImagePath')) }
  }
} catch { }
[Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]::Join([string][char]10, $out))))
`;

// { owner: { name, mine } | null, otherHomes: [paths] }
function readFacts(stdout) {
  const lines = Buffer.from(String(stdout).trim(), 'base64').toString('utf8').split('\n').map((l) => l.split('\t'));
  const me = (lines.find(([what]) => what === 'me') || [])[1];
  if (!me) throw new Error('no answer about the owner of the folder');
  const owner = lines.find(([what]) => what === 'owner');
  return {
    owner: owner ? { name: owner[2] || owner[1], mine: owner[1] === me } : null,
    otherHomes: lines.filter(([what, sid, path]) => what === 'profile' && PEOPLE.test(sid) && sid !== me && path && P.win32.isAbsolute(path)).map((l) => l[2])
  };
}

async function folderFacts(path, { env = process.env, exec = run } = {}) {
  const system = P.win32.join(envGet(env, 'SystemRoot') || envGet(env, 'windir') || 'C:\\Windows', 'System32');
  const { stdout } = await exec(P.win32.join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(SCRIPT, 'utf16le').toString('base64')],
    { env: { GHOSTDEV_FOLDER: path }, timeout: LOOK_MS });
  return readFacts(stdout);
}

module.exports = { folderFacts, readFacts };
