export class RoomCommandQueue {
  private readonly tails = new Map<string, Promise<void>>();

  // Callers run only short state commands here; a command must not await a nested run for the same room.
  run<T>(roomId: string, command: () => T | Promise<T>): Promise<T> {
    const previous = this.tails.get(roomId) ?? Promise.resolve();
    const result = previous.then(command);
    let tail: Promise<void>;
    const settle = () => {
      if (this.tails.get(roomId) === tail) this.tails.delete(roomId);
    };
    tail = result.then(settle, settle);
    this.tails.set(roomId, tail);
    return result;
  }

  // Reserve every room tail synchronously; the shared tail releases all of them when the single command settles.
  runMany<T>(roomIds: readonly string[], command: () => T | Promise<T>): Promise<T> {
    const ids = [...new Set(roomIds)];
    if (!ids.length) return Promise.resolve().then(command);
    if (ids.length === 1) return this.run(ids[0]!, command);
    const previous = ids.map((id) => this.tails.get(id) ?? Promise.resolve());
    const result = Promise.all(previous).then(command);
    let sharedTail: Promise<void>;
    const settle = () => {
      for (const id of ids) {
        if (this.tails.get(id) === sharedTail) this.tails.delete(id);
      }
    };
    sharedTail = result.then(settle, settle);
    for (const id of ids) this.tails.set(id, sharedTail);
    return result;
  }

  get size(): number {
    return this.tails.size;
  }
}
