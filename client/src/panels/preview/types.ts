/** What a preview (a 3D model, a PDF) gives the Media panel: facts for its header and for its details. */
export interface PreviewFacts {
  meta: string[];
  details: Array<[string, string]>;
}

export interface PreviewProps {
  url: string;
  name: string;
  /** The Media panel header's place for the preview's own controls (null until it is in the page). */
  tools: HTMLElement | null;
  onFacts: (facts: PreviewFacts) => void;
}

/** Millimetres, short: 0.25, 12.5, 180. */
export const mm = (n: number) => (n >= 100 ? n.toFixed(0) : n >= 10 ? n.toFixed(1) : n.toFixed(2));
