import { afterEach, expect, it, vi } from 'vitest';
import { watchDocumentVisibility } from './desktop';

afterEach(() => vi.unstubAllGlobals());
it('twelve panels share one native visibility subscription and initial read, with independent document cleanup', async () => {
  let publish!: (state: any) => void;
  const off = vi.fn(), owner = { state: vi.fn(async () => ({ visibility: { main: true, pop: true } })), onState: vi.fn(cb => { publish = cb; return off; }) };
  const main = { hidden: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }, pop = { ...main, defaultView: { name: 'pop' } };
  vi.stubGlobal('document', main); vi.stubGlobal('window', { aosDesktop: { window: owner }, requestAnimationFrame: () => 1, cancelAnimationFrame: vi.fn() });
  const listeners = Array.from({ length: 12 }, () => vi.fn()), stops = listeners.map((cb, i) => watchDocumentVisibility(() => (i < 6 ? main : pop) as unknown as Document, cb));
  await Promise.resolve(); expect(owner.onState).toHaveBeenCalledTimes(1); expect(owner.state).toHaveBeenCalledTimes(1);
  publish({ visibility: { main: false, pop: true } }); listeners.forEach((cb, i) => expect(cb).toHaveBeenLastCalledWith(i >= 6));
  stops.slice(0, 11).forEach(stop => stop()); expect(off).not.toHaveBeenCalled(); stops[11]!(); expect(off).toHaveBeenCalledTimes(1);
  const again = watchDocumentVisibility(() => main as unknown as Document, vi.fn()); expect(owner.onState).toHaveBeenCalledTimes(2); again();
});
