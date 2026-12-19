import { WebSocket } from "ws";

export function sendFrame(client: WebSocket, frame: string): boolean {
  if (client.readyState !== WebSocket.OPEN) return false;
  try {
    client.send(frame);
    return true;
  } catch {
    client.terminate();
    return false;
  }
}
