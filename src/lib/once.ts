/** Runs `task` once and shares the result; a failure is forgotten so the next call retries. */
export function onceUnlessFailed<T>(task: () => Promise<T>): () => Promise<T> {
  let result: Promise<T> | null = null;
  return () => {
    result ??= task().catch((err: unknown) => {
      result = null;
      throw err;
    });
    return result;
  };
}
