// Stands in for @tauri-apps/api/event: events the server sends, plus local ones.

type Handler<T> = (event: { event: string; id: number; payload: T }) => void;

const handlers = new Map<string, Set<Handler<unknown>>>();
let source: EventSource | null = null;

function deliver(event: string, payload: unknown): void {
  handlers.get(event)?.forEach((handler) => handler({ event, id: 0, payload }));
}

export async function listen<T>(event: string, handler: Handler<T>): Promise<() => void> {
  if (!source) {
    source = new EventSource("/api/events");
    source.onmessage = (message) => {
      const { event, payload } = JSON.parse(message.data);
      deliver(event, payload);
    };
  }
  const set = handlers.get(event) ?? new Set();
  set.add(handler as Handler<unknown>);
  handlers.set(event, set);
  return () => void set.delete(handler as Handler<unknown>);
}

export async function emit(event: string, payload?: unknown): Promise<void> {
  deliver(event, payload);
}
