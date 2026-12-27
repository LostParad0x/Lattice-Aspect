/**
 * The product's name (2026-11-21): Lattice Aspect, both words, this capitalisation. Before that it was Agentic OS.
 *
 * Only what a person reads changed. Everything a program reads keeps its old name, so an install made before the change
 * opens the same data: the repository and its folder (Agentic-OS), the package (`agentic-os`), the Windows app id
 * (`local.lattice.agentic-os`) and with it the installer's upgrade identity, the installed folder and executable
 * (`Programs\Agentic OS\Agentic OS.exe`), the desktop shell's profile folder (`%APPDATA%\Agentic OS`), `~/.agentic-os`,
 * the `AGENTIC_OS_*` and `AOS_*` environment variables, the `x-agentic-os-*` headers, cookie and storage keys (`aos.*`),
 * and the names tools and files are known by to agents and other programs. docs/BRAND.md lists them.
 *
 * Records keep the name they were written with: transcripts, notes, the event log, receipts, snapshots.
 */
export const PRODUCT_NAME = 'Lattice Aspect';

/** The name until 2026-11-21. For reading what was written before it (a window title, a marker in a file), never for display. */
export const FORMER_PRODUCT_NAME = 'Agentic OS';

/** One descriptive line, for an About screen or an introduction. Not a tagline that must appear anywhere. */
export const PRODUCT_LINE = 'A personal workspace for your agents, projects, and knowledge.';
