import { COLLAB_ENGINE_EXIT } from '../../../shared/collab/ipc.js';
import { engineBuild } from './build.js';
import { installFaultHandlers } from './fatal.js';
import { EngineHost, processChannel } from './host.js';
import { ENGINE_SERVICES } from './services.js';

/**
 * The Shared projects engine's entry (docs/collab/ARCHITECTURE.md, decision 1; package 1B). The service starts this file
 * as a plain Node child with an IPC channel (`process.execPath`, with ELECTRON_RUN_AS_NODE=1 under the desktop app):
 * server/collab/supervisor.ts. It imports nothing of the service. Started any other way, with no channel to answer, it says
 * so and exits.
 */
const channel = processChannel(process);
if (!channel) {
  process.stderr.write('This is the Lattice Aspect Shared projects engine. The Lattice Aspect service starts it with an IPC channel; it does nothing on its own.\n');
  process.exitCode = COLLAB_ENGINE_EXIT.noChannel;
} else {
  // an error nothing handled ends the engine with its own code, said in one bounded line and one event, and the
  // supervisor starts a clean one within its restart limit (fatal.ts), rather than the engine running on in a state
  // nobody knows or dying with Node's whole message, which could carry key material, as its last words
  installFaultHandlers(process, {
    send: (event) => channel.send(event),
    write: (line) => { process.stderr.write(`${line}\n`); },
    exit: (code) => process.exit(code),
    code: COLLAB_ENGINE_EXIT.fault,
  });
  const host = new EngineHost({ channel, build: engineBuild(), services: ENGINE_SERVICES, exit: (code) => process.exit(code) });
  // whatever a service does while stopping, a closed channel ends the process within a few seconds: the host gives its
  // services shutdownMs, and this is the floor beneath that
  process.once('disconnect', () => { setTimeout(() => process.exit(COLLAB_ENGINE_EXIT.parentGone), 5000); });
  host.boot();
}
