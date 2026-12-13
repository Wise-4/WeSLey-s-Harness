import { errorText, openHistory } from "./api.js";

let replies: BroadcastChannel;
let current: AbortController | undefined;

// 每个搜索面板只保留最后一次选中的原文请求。
self.onmessage = async ({ data }: MessageEvent<string | { id: number; roomId: string; eventId: number } | null>) => {
  if (typeof data === "string") {
    replies = new BroadcastChannel(data);
    self.postMessage("ready");
    return;
  }
  current?.abort();
  if (!data) return;
  const request = new AbortController();
  current = request;
  try {
    const opening = await openHistory(data.roomId, data.eventId, request.signal, 5);
    if (!request.signal.aborted) replies.postMessage({ id: data.id, opening });
  } catch (error) {
    if (!request.signal.aborted) replies.postMessage({ id: data.id, error: errorText(error) });
  } finally {
    if (current === request) current = undefined;
  }
};
