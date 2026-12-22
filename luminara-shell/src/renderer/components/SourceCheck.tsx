import type { WorkReceipt } from "../../shared/types";
import { triggerDownload } from "../download";

export function SourceCheck({
  check,
  answer,
  msgId,
  focused
}: {
  check: NonNullable<WorkReceipt["sourceCheck"]>;
  answer: string;
  msgId: string;
  focused: string;
}) {
  return (
    <div style={{ overflowWrap: "anywhere", marginTop: 6 }}>
      <div>Page context · {new Date(check.preparedAt).toLocaleString()}</div>
      <p>Markers link to inputs. Check each claim against the text.</p>
      {!!check.matchingExcerpts?.length && (
        <p>Only the first 700 characters were compared. Shared menus can match even when the articles differ.</p>
      )}
      {check.sources.map((source) => {
        const sid = `src-${msgId}-${source.marker.slice(2, -1)}`;
        return (
          <details key={source.marker} id={sid} className={focused === sid ? "source-item is-focused" : "source-item"}>
            <summary style={{ cursor: "pointer", paddingBlock: 4 }}>
              {source.marker} {source.referenced ? "Referenced" : "No marker"} · {source.context.split("\n")[0]}
            </summary>
            <div style={{ whiteSpace: "pre-wrap", userSelect: "text" }}>{source.context}</div>
          </details>
        );
      })}
      <p>Export includes the answer and page text. Review before sharing.</p>
      <button
        type="button"
        className="pill"
        onClick={() => triggerDownload("luminara-sources.json", JSON.stringify({ ...check, answer }, null, 2), "application/json")}
      >
        Export sources and answer
      </button>
    </div>
  );
}
