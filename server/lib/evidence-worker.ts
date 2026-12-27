import { parentPort } from 'node:worker_threads';
import path from 'node:path';
import { authorizedEvidenceRoot, authorizedRecordedEvidenceRoot, treeState, repositoryRoot, recentCommits, gitState, evidenceDeadline, worktreeListing, checkoutState, writerRoot } from './git.js';
import type { EvidenceJob } from './evidence.js';

// Read-only, exact-root observations. The worker owns no execution/session authority and never sends input.
parentPort!.on('message', ({ id, job, deadline, lane }: { id: number; job: EvidenceJob; deadline: number; lane: string }) => {
  try {
    // a control look's Git call may take 5 s (2 s before 2026-11-11: about six times one call's cost on a PC whose home folder
    // is a repository, so a busy PC failed required looks); the job's own deadline still bounds the whole
    evidenceDeadline(deadline, lane === 'background' ? 1000 : 5000);
    let result: unknown;
    if (job.kind === 'tree') result = treeState(job.root);
    else if (job.kind === 'writer-root') result = writerRoot(job.cwd);
    else if (job.kind === 'recorded') {
      const root = job.refs?.scope?.managedScratch ? job.refs.scope.sourceCwd : authorizedRecordedEvidenceRoot(job.refs, job.projectRoot);
      result = root && path.resolve(root).toLowerCase() === path.resolve(job.refs?.root ?? '').toLowerCase() ? treeState(root) : undefined;
    } else if (job.kind === 'project') result = { git: gitState(job.root), commits: recentCommits(job.root, job.since, job.limit ?? 20) };
    // The checkout inventory (upgrade plan 1.6). A status that also lists ignored files is the slowest call here (half a
    // second on this repository, measured), so each call gets longer than a poll's second; the job's deadline is the same.
    else if (job.kind === 'worktrees') { evidenceDeadline(deadline, 2500); result = worktreeListing(job.root); }
    else if (job.kind === 'checkout') { evidenceDeadline(deadline, 2500); result = checkoutState(job.root, { head: job.head, branch: job.branch, defaultBranch: job.defaultBranch, main: job.main }); }
    else {
      const root = job.managedScratch ? job.cwd : authorizedEvidenceRoot(job.cwd, job.projectRoot);
      const top = repositoryRoot(root);
      const tree = root && top && path.resolve(root).toLowerCase() === path.resolve(top).toLowerCase() ? treeState(root) : undefined;
      result = { tree, outer: tree ? undefined : top, root, commits: tree && job.since ? recentCommits(tree.root, job.since, 10) : [] };
    }
    parentPort!.postMessage({ id, result });
  } catch (error) { parentPort!.postMessage({ id, error: (error as Error).message }); }
  finally { evidenceDeadline(Infinity, 15000); }
});
