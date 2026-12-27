import { useEffect, useState } from 'react';

/**
 * A request to open a team's Change project form (from the top bar's mismatch note). Display only: it opens the form,
 * preselecting a project; the move itself still needs the user's choices and click there. Kept for a few seconds so a
 * Team panel that is still loading picks it up.
 */
export interface MoveRequest { teamId: string; projectId?: string; seq: number; at: number }
let last: MoveRequest | undefined;
const listeners = new Set<(r: MoveRequest) => void>();

export function requestMove(teamId: string, projectId?: string) {
  last = { teamId, projectId, seq: (last?.seq ?? 0) + 1, at: Date.now() };
  for (const l of listeners) l(last);
}

export function useMoveRequest(teamId: string): MoveRequest | undefined {
  const [r, setR] = useState<MoveRequest | undefined>(() => (last && last.teamId === teamId && Date.now() - last.at < 5000 ? last : undefined));
  useEffect(() => { const l = (x: MoveRequest) => { if (x.teamId === teamId) setR(x); }; listeners.add(l); return () => { listeners.delete(l); }; }, [teamId]);
  return r;
}
