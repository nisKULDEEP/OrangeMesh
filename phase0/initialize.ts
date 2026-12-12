import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { validatePhase0NetworkSettings } from './network.ts';
import type { Phase0NetworkSettings } from './network.ts';

type AskSetupQuestion = (question: string) => Promise<string>;

type Phase0ConfigurationFile = Phase0NetworkSettings & {
  agentName: string;
  certFile: string;
  keyFile: string;
  peerCertFile: string;
  peerFingerprintFile: string;
};

export async function initializePhase0Configuration(
  configurationPath: string,
  askSetupQuestion: AskSetupQuestion,
  defaultAgentName: string,
): Promise<void> {
  const agentName = (await askSetupQuestion(`Agent or machine name [${defaultAgentName}]: `)).trim() ||
    defaultAgentName;
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(agentName)) {
    throw new Error('Enter a name of up to 64 letters, digits, periods, underscores or hyphens, starting with a letter or digit');
  }
  const localAddress = await askSetupQuestion('This machine\'s private/local IPv4 address: ');
  const peerAddress = await askSetupQuestion('Peer machine\'s private/local IPv4 address: ');
  const approvedAddresses = await askSetupQuestion('Allowed peer IPv4 addresses (comma-separated, exact addresses only): ');
  const portInput = (await askSetupQuestion('Peer TCP port [43137]: ')).trim();
  const { networkSettings } = validatePhase0NetworkSettings({
    localAddress,
    peerAddress,
    allowedPeerAddresses: approvedAddresses.split(','),
    port: portInput === '' ? 43137 : Number(portInput),
  });
  const configuration: Phase0ConfigurationFile = {
    agentName,
    ...networkSettings,
    certFile: 'local.pem',
    keyFile: 'local.key',
    peerCertFile: 'peer.pem',
    peerFingerprintFile: 'peer.sha256',
  };
  mkdirSync(dirname(configurationPath), { recursive: true, mode: 0o700 });
  writeFileSync(configurationPath, JSON.stringify(configuration, undefined, 2) + '\n', {
    flag: 'wx',
    mode: 0o600,
  });
}
