import type { RoomEvent, Store } from "../../../packages/server/src/storage/store.js";

export function allRoomEvents(store: Store, roomId: string, afterId = 0): RoomEvent[] {
  const events: RoomEvent[] = [];
  let beforeId: number | undefined;
  for (;;) {
    const page = store.roomEvents.roomEventPage(roomId, beforeId, 100);
    events.unshift(...page.events);
    if (!page.hasMoreEvents) break;
    beforeId = page.events[0]!.id;
  }
  return events.filter((event) => event.id > afterId);
}
