import { ProjectStore } from '../project-store.js';

/**
 * The child process of the second-process test in fixes3.test.ts. It opens a project's store, which takes the project's
 * process lock, says so on stdout, and holds it until the test kills it. It ends itself after 15 seconds, so it can never
 * be left running.
 */
const [root, projectId] = process.argv.slice(-2) as [string, string];
setTimeout(() => process.exit(9), 15_000).unref();

const store = await ProjectStore.open(root, projectId, { blobs: { minFreeBytes: 0 } });
process.stdout.write(`held ${process.pid} ${store.projectId}\n`);
// kept alive by this interval until the test kills the process (or the 15 s limit above ends it)
setInterval(() => undefined, 1000);
