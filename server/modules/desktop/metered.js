'use strict';
// Whether this computer is on a connection that is paid by volume, as its system knows it.
// true, false, or null when nobody can say: then ghostdev goes on as on any other.

// Windows: what "Metered connection" in the network settings sets. Windows PowerShell, which
// every Windows has, can ask the system for it; PowerShell 7 cannot.
const ASK = '[void][Windows.Networking.Connectivity.NetworkInformation,Windows.Networking.Connectivity,ContentType=WindowsRuntime];' +
  '$p=[Windows.Networking.Connectivity.NetworkInformation]::GetInternetConnectionProfile();if($p){$c=$p.GetConnectionCost();"$($c.NetworkCostType) $($c.Roaming)"}';

async function metered(exec, { platform = process.platform, env = process.env } = {}) {
  try {
    if (platform === 'win32') {
      const { code, stdout } = await exec(`${env.SystemRoot || 'C:\\Windows'}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', ASK], { timeout: 10000 });
      const m = code === 0 && /^(Unrestricted|Fixed|Variable|Unknown) (True|False)/.exec(stdout.trim());
      return !m || (m[1] === 'Unknown' && m[2] === 'False') ? null : m[1] !== 'Unrestricted' || m[2] === 'True';
    }
    if (platform === 'linux') {
      // NMMetered: 1 yes, 2 no, 3 probably, 4 probably not
      const { code, stdout } = await exec('busctl', ['--system', 'get-property', 'org.freedesktop.NetworkManager', '/org/freedesktop/NetworkManager', 'org.freedesktop.NetworkManager', 'Metered'], { timeout: 5000 });
      const m = code === 0 && /^u ([1-4])/.exec(stdout.trim());
      return m ? m[1] === '1' || m[1] === '3' : null;
    }
  } catch (e) { /* not installed, or it did not answer */ }
  return null;
}

module.exports = { metered };
