import { ChevronRight } from "lucide-react";
import { useMemo } from "react";
import { acceptanceStageLabels, acceptanceStatusLabels, isStructuredAcceptance, normalizeAcceptance, summarizeAcceptance,
  type AcceptanceEntry, type RoomAcceptanceView } from "@myharness/shared";
import "../styles/acceptance.css";

interface AcceptanceChecklistProps {
  view?: RoomAcceptanceView;
  entries?: AcceptanceEntry[];
  onLocateEvent(id: number): void;
}

function fallbackView(entries: AcceptanceEntry[]): RoomAcceptanceView {
  const structured = isStructuredAcceptance(entries);
  const rows = normalizeAcceptance(entries).map(entry => ({ ...entry, status: "pending" as const, evidenceEventIds: [] }));
  const { stages, summary } = summarizeAcceptance(rows, structured);
  return { revision: 0, structured, rows, stages, summary };
}

export function AcceptanceChecklist({ view, entries, onLocateEvent }: AcceptanceChecklistProps) {
  const resolved = useMemo(() => view ?? (entries?.length ? fallbackView(entries) : undefined), [view, entries]);
  if (!resolved) return null;
  const { rows } = resolved;
  return <details className="mh-acceptance">
    <summary>
      <span className="mh-acceptance-title">验收清单 · {rows.length} 项</span>
      <ChevronRight size={14} aria-hidden="true" />
    </summary>
    {rows.length ? <div className="mh-acceptance-scroll">
      <table className="mh-acceptance-table">
        <thead><tr>
          <th scope="col">事项</th><th scope="col">阶段</th><th scope="col">状态</th><th scope="col">证据事件 ID</th>
        </tr></thead>
        <tbody>
          {rows.map((row, index) => {
            const observationEventId = row.observationEventId;
            const links = [
              ...row.evidenceEventIds.map(id => ({ key: "evidence-" + id, id, label: "证据 #" + id,
                ariaLabel: "查看证据事件 #" + id })),
              ...(observationEventId !== undefined ? [{ key: "observation-" + observationEventId,
                id: observationEventId, label: "观测 #" + observationEventId,
                ariaLabel: "查看审查观测 #" + observationEventId }] : []),
            ];
            return <tr key={index}>
              <td>{row.item}</td>
              <td>{acceptanceStageLabels[row.stage]}</td>
              <td><span className="mh-acceptance-status" data-status={row.status}>{acceptanceStatusLabels[row.status]}</span></td>
              <td>{links.length ? links.map((link, linkIndex) => <span key={link.key}>
                {linkIndex > 0 && " "}
                <button type="button" className="mh-progress-link" aria-label={link.ariaLabel}
                  onClick={() => onLocateEvent(link.id)}>{link.label}</button>
              </span>) : <span className="mh-acceptance-empty" aria-label="暂无证据">—</span>}</td>
            </tr>;
          })}
        </tbody>
      </table>
    </div> : <p className="mh-acceptance-empty">清单为空，待验。</p>}
  </details>;
}
