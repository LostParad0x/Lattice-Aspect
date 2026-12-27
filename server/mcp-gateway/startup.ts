import path from 'node:path';
import { V1_GATEWAY_PORT, V1_SERVICE_PORT, V2_GATEWAY_PORT, V2_SERVICE_PORT, assertV2RuntimeIsolation, resolveStrictInstallChannel, type InstallChannel } from '../../shared/install-channel.js';
import { updateMarkerFile } from './updating.js';
import { gatewayStatusFile } from './status.js';
import { gatewayBackendFile } from './backend-state.js';

export interface GatewayStartupConfig {
  readonly channel: InstallChannel;
  readonly clientsFile: string;
  readonly port: number;
  readonly backendUrl: string;
  readonly backendPort: number;
  readonly deliveryKeyFile?: string;
  readonly updateMarker: string;
  readonly statusFile: string;
  readonly backendStateFile: string;
}

/**
 * Resolves and validates the MCP gateway's effective startup configuration before opening credentials or
 * binding any socket (WP-2.5 I8). Under channel=v2, defaults to 4925/4921 and refuses daily and trial ports,
 * registry, delivery key, or marker overlap on resolved real paths.
 */
export function resolveGatewayStartupConfig(env: NodeJS.ProcessEnv = process.env, home?: string): GatewayStartupConfig {
  const channel = resolveStrictInstallChannel({ env });
  const clientsFile = env.AOS_MCP_CLIENTS_FILE?.trim();
  if (!clientsFile) throw new Error('AOS_MCP_CLIENTS_FILE must name the dedicated MCP client registry.');

  const defaultPort = channel === 'v2' ? V2_GATEWAY_PORT : V1_GATEWAY_PORT;
  const port = Number(env.AOS_MCP_PORT ?? defaultPort);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('AOS_MCP_PORT must be between 1024 and 65535.');

  const defaultBackend = `http://127.0.0.1:${channel === 'v2' ? V2_SERVICE_PORT : V1_SERVICE_PORT}`;
  const backendUrl = env.AOS_MCP_BACKEND?.trim() || defaultBackend;
  let parsedBackend: URL;
  try {
    parsedBackend = new URL(backendUrl);
  } catch {
    throw new Error('AOS_MCP_BACKEND must be a valid loopback URL.');
  }
  const backendPort = Number(parsedBackend.port || (parsedBackend.protocol === 'https:' ? 443 : 80));
  const deliveryKeyFile = env.AOS_MCP_DELIVERY_KEY_FILE?.trim() || undefined;
  const updateMarker = updateMarkerFile(env);
  const statusFile = gatewayStatusFile(env);
  const backendStateFile = gatewayBackendFile(env);

  if (channel === 'v2') {
    assertV2RuntimeIsolation({
      channel: 'v2',
      env,
      home,
      gatewayPort: port,
      backendPort,
      gatewayDir: path.dirname(path.resolve(clientsFile)),
      clientsFile: path.resolve(clientsFile),
      eventsDir: env.AOS_MCP_EVENTS_DIR?.trim() ? path.resolve(env.AOS_MCP_EVENTS_DIR.trim()) : undefined,
      eventsKeyFile: env.AOS_MCP_EVENTS_KEY_FILE?.trim() ? path.resolve(env.AOS_MCP_EVENTS_KEY_FILE.trim()) : undefined,
      remoteFile: env.AOS_MCP_REMOTE_FILE?.trim() ? path.resolve(env.AOS_MCP_REMOTE_FILE.trim()) : undefined,
      deliveryKeyFile: deliveryKeyFile ? path.resolve(deliveryKeyFile) : undefined,
      updateMarker,
      gatewayStatus: statusFile,
      gatewayBackend: backendStateFile,
    });
  }

  return {
    channel,
    clientsFile: path.resolve(clientsFile),
    port,
    backendUrl,
    backendPort,
    ...(deliveryKeyFile ? { deliveryKeyFile: path.resolve(deliveryKeyFile) } : {}),
    updateMarker,
    statusFile,
    backendStateFile,
  };
}
