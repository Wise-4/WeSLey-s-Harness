import { createElement, Fragment } from "react";
import { createRoot } from "react-dom/client";
import { ChatTimeline } from "/src/chat/ChatTimeline.tsx";
import { retainHistory, roomUpdate } from "/src/shared/use-room.ts";
import "/src/styles/themes.css";
import "/src/styles/styles.css";

const frame = () => new Promise(requestAnimationFrame);
const settle = async () => { for (let i = 0; i < 4; i++) await frame(); };
function check(condition, message) {
  if (!condition) throw new Error(message);
}
async function waitFor(predicate, message) {
  const deadline = performance.now() + 4000;
  while (!predicate()) {
    check(performance.now() < deadline, message);
    await frame();
  }
  await settle();
}

let historyReads = 0;
function event(id, roomId = "A") {
  return {
    id, roomId, workspaceId: "ws", seq: id, kind: "human_message", actorType: "human",
    actorId: "operator", mandateEpoch: 1, createdAt: 1,
    get contentText() { historyReads++; return `History message ${id}`; },
  };
}
const role = { id: "neon", handle: "neon", displayName: "Neon", profileVersion: 1 };
const card = { id: "choice", kind: "functional", question: "Continue?", options: [{ id: "yes", label: "Continue" }] };
const history = Array.from({ length: 10_000 }, (_, i) => event(i + 1));
history[1] = { ...event(2), kind: "briefing", payload: {
  summary: Array.from({ length: 12 }, (_, index) => `Briefing paragraph ${index + 1}`).join("\n\n"),
  files: ["src/sample.ts"], verification: "ok",
} };
history[2] = { ...event(3), kind: "memory.undone", payload: { eventId: 2 }, contentText: "Memory source" };
history[9] = { ...event(10), kind: "decision_requested", payload: card };
const room = (id, events, hasMoreEvents = false) => ({
  id, workspaceId: "ws", events, hasMoreEvents, liveTurns: [], sessions: [], streamSeq: 0,
  taskState: { roomId: id, mandateEpoch: 1, organization: id === "A" ? { nodes: [], decision: card } : undefined },
});
const mount = document.getElementById("root");
const root = createRoot(mount);
const workPanel = () => document.querySelector(".mh-inspector-scroll");
const renderLayout = ({ timeline, workTop, workRecords }) => createElement(Fragment, null,
  createElement("main", { className: "room-panel", style: { flex: "1 1 0", minWidth: 0, minHeight: 0, height: "100%" } }, timeline),
  createElement("aside", {
    className: "mh-inspector-scroll", "aria-label": "工作面板",
    style: { width: "360px", flex: "0 0 360px", height: "100%", minHeight: 0, overflowY: "auto" },
  },
    createElement("div", { className: "mh-work-top" }, workTop),
    createElement("div", { className: "mh-inspector-content", "data-panel": "records" },
      createElement("div", { className: "mh-work-records" }, workRecords)),
  ),
);
let props;
const calls = [];
let releasePage;
let holdPage = false;
let decision;

async function loadEarlier(until, signal) {
  const current = props.room;
  const first = current.events[0].id;
  calls.push({ until, first });
  if (holdPage) {
    holdPage = false;
    await new Promise((resolve) => { releasePage = resolve; });
  }
  if (signal.aborted) return false;
  const start = until === undefined ? Math.max(0, first - 51) : Math.floor((until - 1) / 50) * 50;
  props = { ...props, room: { ...props.room, events: [...history.slice(start, first - 1), ...props.room.events], hasMoreEvents: start > 0 } };
  root.render(createElement(ChatTimeline, props));
  return true;
}
props = {
  recordsOpen: true, renderLayout,
  room: room("A", history.slice(50), true), roles: [role], display: "timeline", onLoadHistory: loadEarlier,
  onOpenSource: () => {}, onStopTurn: () => {}, busy: false,
  onDecide: async (input) => { decision = input; },
};
async function update(next) {
  props = { ...props, ...next };
  root.render(createElement(ChatTimeline, props));
  await settle();
}

const view = () => document.querySelector(".mh-timeline-scroll");
const article = (id) => document.getElementById(`event-${id}`);
const row = (id) => document.querySelector(`[data-timeline-row="${id}"]`);
const rows = () => Array.from(document.querySelectorAll("[data-timeline-row]"));
const topOf = (element) => element.getBoundingClientRect().top - view().getBoundingClientRect().top;
const atTail = () => view().scrollHeight - view().scrollTop - view().clientHeight <= 1;
const near = (actual, expected) => Math.abs(actual - expected) <= 2;
const live = (text) => ({ turnId: "turn", roleId: "neon", startedAt: Date.now(), lastSeq: 1, text, thought: "", tool: [], configOptions: [] });
function firstVisible() {
  const top = view().getBoundingClientRect().top;
  return rows().find((element) => element.getBoundingClientRect().bottom > top);
}

async function run() {
  await update({});
  check(mount.scrollHeight === mount.clientHeight, "Side panel changed the fixture root scroll height");
  check(atTail() && article(10000) && !article(51), "Initial render should show the tail range");
  check(document.querySelectorAll(".mh-decision").length === 1, "Active decision is present without a loaded event");
  document.querySelector(".mh-decision button").click();
  check(decision?.optionId === "yes", "Active decision accepts input");

  view().scrollTop = view().scrollHeight * 0.52;
  await settle();
  const anchor = firstVisible();
  const id = Number(anchor.dataset.timelineRow);
  const offset = topOf(anchor);
  const historyRows = rows().length;
  check(id > 4000 && id < 6000 && historyRows <= 96, `Middle range out of bounds: ${id}, ${historyRows} rows`);
  check(document.querySelectorAll(".mh-decision").length === 1, "Active decision remains mounted outside the history window");
  view().focus();
  historyReads = 0;
  for (let i = 0; i < 8; i++) {
    await update({ room: { ...props.room, liveTurns: [live("Incoming stream\n\n".repeat(5 + i))] } });
  }
  check(historyReads === 0, `Streaming read ${historyReads} historical message bodies`);
  check(anchor === row(id) && near(topOf(anchor), offset) && document.activeElement === view(), "Streaming moved reading history or focus");
  const final = event(10001);
  await update({ room: { ...props.room, events: [...props.room.events, final], liveTurns: [] } });
  check(anchor === row(id) && near(topOf(anchor), offset) && document.activeElement === view(), "Finalized event moved reading history or focus");
  const prior = props.room;
  const newPage = { events: history.slice(-5), hasMoreEvents: true, hasNewerEvents: false };
  const lagged = room("A", history.slice(-100, -40), true);
  check(retainHistory({ ...lagged, history: newPage }, lagged).history === newPage,
    "An out-of-date tail snapshot discarded newer history from the server");
  const distant = room("A", Array.from({ length: 60 }, (_, i) => event(11001 + i)), true);
  const reconnected = retainHistory(prior, distant);
  check(reconnected.history?.events === prior.events && reconnected.events === distant.events, "Reconnect spliced disjoint page ranges");
  await update({ room: reconnected });
  check(anchor === row(id) && near(topOf(anchor), offset), "Reconnect lost the previous reading position");
  const joined = retainHistory(reconnected, room("A", Array.from({ length: 60 }, (_, i) => event(10002 + i)), true));
  check(!joined.history && joined.events.at(-1).id === 10061 && joined.events.length === prior.events.length + 60,
    "Adjacent pages did not merge exactly once");
  await update({ room: prior });

  await update({ room: room("B", Array.from({ length: 90 }, (_, i) => event(20001 + i, "B"))) });
  check(atTail() && article(20090), "Room B should initially follow its own tail");
  await update({ room: room("A", [...history.slice(-59), final], true) });
  await waitFor(() => row(id), "Room A did not load and restore its off-page anchor");
  check(calls.at(-1)?.until === id && near(topOf(row(id)), offset), `A→B→A anchor drift: ${topOf(row(id))}, expected ${offset}`);

  const first = props.room.events[0].id;
  holdPage = true;
  view().scrollTop = 0;
  await waitFor(() => releasePage, "Scrolling to the top did not request an older page");
  const beforePage = topOf(row(first));
  releasePage();
  await waitFor(() => props.room.events[0].id < first, "Older page was not applied");
  check(near(topOf(row(first)), beforePage), "Prepending moved the first previously loaded row");
  view().scrollTop -= 450;
  await settle();
  check(Number(firstVisible().dataset.timelineRow) < first, "Scrolling back did not reach the prepended page");

  await update({ focusedSource: history[2] });
  await waitFor(() => document.activeElement === article(3), "Did not focus an unloaded memory source");
  check(calls.at(-1)?.until === 3 && article(3).dataset.memoryTarget === "true", "Source was not loaded through existing pagination");
  check(article(3).getBoundingClientRect().bottom > view().getBoundingClientRect().top, "Source is not visible");
  check(document.querySelectorAll(".mh-decision").length === 1 && article(10), "Loaded active decision appears twice or loses its event ID");
  await update({ focusedSource: undefined, display: "briefing" });
  view().scrollTop += topOf(row(4)) + 8;
  await settle();
  const afterBrief = topOf(row(4));
  article(2).querySelector('button[aria-label="收起消息"]').click();
  await settle();
  check(near(topOf(row(4)), afterBrief), "Collapsing a tall row above the viewport moved the anchor");
  article(2).querySelector('button[aria-label="展开消息"]').click();
  await settle();
  check(near(topOf(row(4)), afterBrief), "Expanding a tall row above the viewport moved the anchor");
  article(2).querySelector('button[aria-label="收起消息"]').click();
  await settle();
  await update({ display: "full" });
  check(near(topOf(row(4)), afterBrief), "Changing display modes moved the anchor");

  document.querySelector(".mh-latest-button").click();
  await settle();
  check(atTail() && article(10001) && !article(2), "Jump to latest did not restore tail following");
  await update({ room: { ...props.room, liveTurns: [live("Growing live message\n\n".repeat(40))] } });
  check(atTail(), "Growing live message stopped following the tail");
  view().scrollTop = 0;
  await settle();
  check(firstVisible().dataset.timelineRow === "1", "Earliest history is inaccessible");
  check(article(2).dataset.collapsed === "true" && rows().length <= 96, "Returning to the first page lost the fold state or exceeded the row cap");
  document.querySelector(".mh-latest-button").click();
  await settle();
  const savedRoom = props.room;
  const previousCalls = calls.length;
  await update({ room: room("B", [event(20001, "B")]) });
  await update({ room: savedRoom });
  check(atTail() && calls.length === previousCalls, "Returning to room A did not retain tail following");

  const answer = { ...event(30001, "C"), actorId: role.id, actorType: "agent", kind: "agent_message",
    contentText: Array.from({ length: 90 }, (_, i) => "Long answer paragraph " + i).join("\n\n"),
    payload: { sideDiscussion: true, stopReason: "end_turn" } };
  const longRoom = room("C", [answer, ...Array.from({ length: 40 }, (_, i) => event(30002 + i, "C"))]);
  await update({ room: longRoom, display: "briefing" });
  view().scrollTop = 0;
  await settle();
  const rawButton = () => Array.from(article(answer.id).querySelectorAll("button")).find(button => button.textContent === "完整答复");
  rawButton().click();
  await settle();
  view().scrollTop += topOf(row(answer.id)) + 1100;
  await settle();
  const reading = topOf(row(answer.id));
  check(near(reading, -1100), "Could not scroll into the long answer");
  await update({ room: room("B", [event(20001, "B")]) });
  await update({ room: longRoom });
  check(article(answer.id).textContent.includes("Long answer paragraph 35") && near(topOf(row(answer.id)), reading),
    "Switching rooms collapsed the expanded answer or lost its reading position");
  view().scrollTop = view().scrollHeight;
  await settle();
  check(!article(answer.id), "Long answer was not virtualized");
  view().scrollTop = 0;
  await settle();
  check(article(answer.id).textContent.includes("Long answer paragraph 35"), "Virtualization collapsed the long answer");
  const hidden = { ...answer, id: 40001, seq: 40001, roomId: "D", payload: { audience: "progress" } };
  const resultRoom = room("D", [hidden, ...Array.from({ length: 40 }, (_, i) => event(40002 + i, "D"))]);
  await update({ room: resultRoom, historyTarget: { roomId: "D", id: hidden.id } });
  const workOffset = () => article(hidden.id).getBoundingClientRect().top - workPanel().getBoundingClientRect().top;
  check(!view().contains(article(hidden.id)) && workPanel().contains(article(hidden.id)), "Worker output must be in the work panel");
  workPanel().scrollTop += workOffset() + 1100;
  await settle();
  await update({ room: room("B", [event(20001, "B")]), historyTarget: undefined });
  await update({ room: resultRoom });
  check(article(hidden.id) && near(workOffset(), -1100),
    "Scrolling within a search result lost the revealed row on room switch");
  await update({ recordsOpen: false });
  check(!workPanel().querySelector(".mh-activity-log"), "Collapsed records still rendered work rows");
  await update({ recordsOpen: true });
  check(article(hidden.id) && near(workOffset(), -1100), "Reopening records lost the revealed row offset");

  const oldTail = room("E", Array.from({ length: 5 }, (_, i) => event(50001 + i, "E")));
  const opening = { ...room("E", []), openingHistory: true,
    history: { events: oldTail.events, hasMoreEvents: false, hasNewerEvents: false } };
  const disjoint = retainHistory(opening, room("E", Array.from({ length: 60 }, (_, i) => event(50021 + i, "E")), true));
  await update({ room: disjoint, historyTarget: { roomId: "E", id: 50003 } });
  check(article(50003) && document.querySelector(".mh-latest-button") &&
    view().textContent.includes("加载较新消息"), "A disjoint reconnect left the old tail without a route to new messages");
  const behind = retainHistory(opening, room("E", oldTail.events.slice(0, 4)));
  const caughtUp = roomUpdate(behind, { type: "event.appended", seq: 1, roomId: "E", payload: oldTail.events[4] });
  check(!caughtUp.history && caughtUp.events.length === 5, "A WS frame reaching the historical window did not join the tail");

  const decisionEvent = { ...event(60001, "F"), kind: "decision_requested", payload: card };
  const write = { ...event(60002, "F"), kind: "memory.updated", payload: { target: "facts", key: "report", action: "upsert" } };
  const resolved = { ...room("F", [
    { ...event(60020, "F"), payload: { cardId: card.id, optionId: "yes" } },
    { ...event(60021, "F"), kind: "memory.undone", payload: { eventId: write.id } },
  ]), history: { events: [decisionEvent, write], hasNewerEvents: true, hasMoreEvents: false } };
  await update({ room: resolved, historyTarget: undefined });
  const resolvedFlags = () => article(decisionEvent.id).textContent.includes("已拍板") && article(write.id).textContent.includes("已撤销");
  check(resolvedFlags(), "Live replies were not linked to the historical window");
  await update({ room: retainHistory(resolved, room("F", [event(60120, "F")], true)) });
  check(resolvedFlags(), "Replacing a disjoint tail lost a decision answer or memory undo");

  // 新房间真实行首次挂载后第一帧滚到中部，验证等待中的原生 scroll 不被 restore 覆盖。
  const firstFrameEvents = Array.from({ length: 80 }, (_, i) => ({
    ...event(70001 + i, "G"),
    contentText: Array.from({ length: 4 }, (_, paragraph) => `Long history paragraph ${i + 1}.${paragraph + 1}`).join("\n\n"),
  }));
  const firstFrameRoom = room("G", firstFrameEvents);
  const firstFrameIndexById = new Map(firstFrameEvents.map((item, index) => [item.id, index]));
  const lastFirstFrameId = firstFrameEvents.at(-1).id;
  // 未测量占位沿用 use-timeline-window 的 estimatedHeight。
  const estimatedHeight = 84;
  let firstFrameMiddle = 0;
  let firstFrameMax = 0;
  let firstFrameHistoryTop = 0;
  let firstFrameMountedIndex = -1;
  let firstFrameTargetIndex = -1;
  let firstFrameTargetId = 0;
  let firstFrameTargetOffset = 0;
  let firstScrollSeen = false;
  let firstScrollAtTail = true;
  let firstScrollTop = 0;
  let firstScrollOk = false;
  let firstFrameScrollElement;
  let firstScrollListener;
  const firstFrameScrolled = new Promise((resolve, reject) => {
    let timer;
    const observer = new MutationObserver(() => {
      if (!row(lastFirstFrameId)) return;
      observer.disconnect();
      requestAnimationFrame(() => {
        clearTimeout(timer);
        const scroll = view();
        const history = scroll.querySelector(".mh-timeline-history");
        firstFrameMiddle = Math.floor(scroll.scrollHeight / 2);
        firstFrameMax = scroll.scrollHeight - scroll.clientHeight;
        firstFrameHistoryTop = scroll.scrollTop + history.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
        const relative = firstFrameMiddle - firstFrameHistoryTop;
        firstFrameTargetIndex = Math.floor(relative / estimatedHeight);
        firstFrameTargetId = firstFrameEvents[firstFrameTargetIndex]?.id ?? 0;
        // historyTop 与 firstFrameMiddle 同为内容坐标；firstVisible/topOf 以视口顶为原点，目标偏移取负。
        firstFrameTargetOffset = -(relative - firstFrameTargetIndex * estimatedHeight);
        const mountedIndexes = rows()
          .map((element) => firstFrameIndexById.get(Number(element.dataset.timelineRow)))
          .filter((index) => index !== undefined);
        firstFrameMountedIndex = mountedIndexes.length ? Math.min(...mountedIndexes) : -1;
        firstFrameScrollElement = scroll;
        firstScrollListener = () => {
          firstScrollSeen = true;
          firstScrollAtTail = atTail();
          firstScrollTop = view().scrollTop;
          firstScrollOk = !firstScrollAtTail && near(firstScrollTop, firstFrameMiddle);
        };
        scroll.addEventListener("scroll", firstScrollListener, { once: true });
        scroll.scrollTop = firstFrameMiddle;
        resolve();
      });
    });
    observer.observe(mount, { childList: true, subtree: true });
    timer = setTimeout(() => {
      observer.disconnect();
      reject(new Error("Long room history rows did not mount"));
    }, 4000);
  });
  const rendering = update({ room: firstFrameRoom, display: "full" });
  await firstFrameScrolled;
  await rendering;
  await settle();
  firstFrameScrollElement?.removeEventListener("scroll", firstScrollListener);
  check(firstFrameMiddle > 0 && firstFrameMiddle < firstFrameMax,
    `Long room page was too short for the middle scroll: ${firstFrameMiddle}/${firstFrameMax}`);
  check(firstScrollSeen, "First-frame native scroll event did not fire");
  check(firstScrollOk,
    `First-frame native scroll was overwritten: ${firstScrollTop} vs ${firstFrameMiddle}, atTail=${firstScrollAtTail}`);
  check(firstFrameTargetIndex >= 0 && firstFrameTargetIndex < firstFrameMountedIndex && firstFrameTargetId > 0,
    `First-frame target was not in the front unmeasured placeholder: index=${firstFrameTargetIndex}, mounted=${firstFrameMountedIndex}, historyTop=${firstFrameHistoryTop}`);
  check(!atTail(), "First-frame scroll returned to the tail after reflow");
  const firstVisibleRow = firstVisible();
  const firstVisibleId = Number(firstVisibleRow?.dataset.timelineRow);
  const firstVisibleOffset = firstVisibleRow ? topOf(firstVisibleRow) : Number.NaN;
  check(firstVisibleId === firstFrameTargetId && near(firstVisibleOffset, firstFrameTargetOffset),
    `First-frame anchor changed after reflow: ${firstVisibleId}@${firstVisibleOffset}, expected ${firstFrameTargetId}@${firstFrameTargetOffset}`);

  return `Timeline browser: ${historyRows} mounted rows at a middle viewport, 0 historical body reads over 8 stream updates, anchor ${id} preserved within 2 px. Pagination, source focus, expansion, display modes, decisions and tail following passed.`;
}

run().then(result => { window.timelineReport = { result }; }, failure => {
  window.timelineReport = { error: failure.stack ?? String(failure) };
});
