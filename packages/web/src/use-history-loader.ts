import { useEffect, useRef } from "react";
import { openHistory } from "./api.js";
import type { RoomDetail } from "./types.js";

// 面板挂载时建立空频道，点击才读取正文。每次跳转都有独立序号，旧回复不能唤醒新请求。
type Reader = { worker: Worker; replies: BroadcastChannel; sequence: number };

function readWindow(reader: Reader, roomId: string, eventId: number, caller: AbortSignal) {
  const { worker, replies } = reader;
  const id = ++reader.sequence;
  const signal = AbortSignal.any([caller, AbortSignal.timeout(20_000)]);
  return new Promise<RoomDetail>((resolve, reject) => {
    function close() {
      replies.onmessage = replies.onmessageerror = null;
      signal.removeEventListener("abort", cancel);
      worker.removeEventListener("error", failed);
    }
    function cancel() {
      close();
      worker.postMessage(null);
      reject(signal.reason);
    }
    function failed() {
      close();
      reject(new Error("原文加载中断，请重试。"));
    }
    replies.onmessage = ({ data }) => {
      if (data.id !== id) return;
      close();
      if (data.error) reject(new Error(data.error));
      else resolve(data.opening);
    };
    replies.onmessageerror = failed;
    signal.addEventListener("abort", cancel, { once: true });
    worker.addEventListener("error", failed);
    worker.postMessage({ id, roomId, eventId });
  });
}

export function useHistoryLoader() {
  const ready = useRef<Reader | null>(null);
  useEffect(() => {
    if (!globalThis.Worker || !globalThis.BroadcastChannel) return;
    let replies: BroadcastChannel | undefined;
    let worker: Worker;
    try {
      replies = new BroadcastChannel(crypto.randomUUID());
      worker = new Worker(new URL("./history-worker.ts", import.meta.url), { type: "module" });
    } catch {
      replies?.close();
      return;
    }
    const reader = { worker, replies, sequence: 0 };
    worker.onmessage = () => { ready.current = reader; };
    worker.onerror = () => { ready.current = null; };
    worker.postMessage(replies.name);
    return () => {
      ready.current = null;
      replies.close();
      worker.terminate();
    };
  }, []);

  // 未就绪时由页面取原件，已经发送的请求失败后显式重试。
  return (roomId: string, eventId: number, signal: AbortSignal) => ready.current
    ? readWindow(ready.current, roomId, eventId, signal)
    : openHistory(roomId, eventId, signal, 5);
}
