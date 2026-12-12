import { spawnSync } from 'node:child_process';
import { networkInterfaces, platform } from 'node:os';
import { hasConfiguredLocalAddress, isApprovedPeerAddress } from './network.ts';
import type { ProbeConfiguration } from './network.ts';

/** Check the OS-selected route and local interface. This does not certify organizational VPN policy. */
export function inspectRoute(configuration: ProbeConfiguration): { interfaceName: string; localAddress: string; peerAddress: string; port: number } {
  if (!hasConfiguredLocalAddress(configuration) || !isApprovedPeerAddress(configuration, configuration.peerAddress)) throw new Error('Configured source or peer address is not available or authorized');
  const os = platform();
  let executable: string;
  let args: string[];
  if (os === 'darwin') { executable = '/sbin/route'; args = ['-n', 'get', configuration.peerAddress]; }
  else if (os === 'linux') { executable = 'ip'; args = ['-4', 'route', 'get', configuration.peerAddress, 'from', configuration.localAddress]; }
  else if (os === 'win32') {
    executable = 'powershell.exe';
    args = ['-NoProfile', '-NonInteractive', '-Command', `Find-NetRoute -RemoteIPAddress '${configuration.peerAddress}' -ErrorAction Stop | Where-Object { $_.IPAddress } | Select-Object -First 1 InterfaceAlias,IPAddress | ConvertTo-Json -Compress`];
  } else throw new Error('Route inspection is unsupported on this operating system');
  const result = spawnSync(executable, args, { encoding: 'utf8', timeout: 5000, maxBuffer: 64 * 1024, windowsHide: true });
  if (result.error !== undefined || result.status !== 0 || result.stdout.trim() === '') throw new Error('Unable to inspect OS route to the peer');
  let interfaceName: string | undefined;
  if (os === 'darwin') interfaceName = result.stdout.match(/^\s*interface:\s*(\S+)\s*$/m)?.[1];
  else if (os === 'linux') interfaceName = result.stdout.match(/(?:^|\s)dev\s+(\S+)/)?.[1];
  else {
    let value: unknown;
    try { value = JSON.parse(result.stdout); } catch { throw new Error('Unable to parse the OS route'); }
    if (typeof value === 'object' && value !== null && 'InterfaceAlias' in value && 'IPAddress' in value && typeof value.InterfaceAlias === 'string' && value.IPAddress === configuration.localAddress) interfaceName = value.InterfaceAlias;
  }
  if (interfaceName === undefined || !networkInterfaces()[interfaceName]?.some((entry) => entry.family === 'IPv4' && entry.address === configuration.localAddress)) throw new Error('OS route does not use the configured local address on its selected interface');
  return { interfaceName, localAddress: configuration.localAddress, peerAddress: configuration.peerAddress, port: configuration.port };
}
