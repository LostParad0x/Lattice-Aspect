/** Bound the visible wait. A late result belongs to the abandoned request and cannot replace a later choice. */
export function boundedRead<T>(request: Promise<T>, message: string, milliseconds = 25_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), milliseconds);
    request.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
  });
}
