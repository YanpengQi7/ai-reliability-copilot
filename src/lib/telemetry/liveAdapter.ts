import { createHash } from "node:crypto";
import { evidenceItem, type EvidenceItem } from "../agent/evidence";
import type { TelemetryAdapter } from "../agent/tools";
import { retrieveContext } from "../kb";
import type { TelemetryConfig } from "./config";
import { readPrometheusDeploys } from "./deploys";
import type { ReadFailureListener, ReadWarningListener } from "./http";
import { readLokiLogs } from "./loki";
import { readPrometheusMetrics } from "./prometheus";

/**
 * Serves the investigator from live backends at one fixed point in time.
 * Sources that are not connected throw, so the trace records an unavailable
 * check instead of an empty result that could be mistaken for "nothing found".
 */
export class LiveTelemetryAdapter implements TelemetryAdapter {
  constructor(private readonly config: TelemetryConfig, private readonly opts: { at: string; allowInternalKb: boolean; onFailure?: ReadFailureListener; onWarning?: ReadWarningListener }) {}

  sources() {
    const { prometheus, loki, deploys } = this.config, deployHistory = Boolean(prometheus && deploys);
    return {
      overview: [...(prometheus ? ["get_metrics"] : []), ...(loki ? ["get_logs"] : []), ...(deployHistory ? ["get_deploy_history"] : [])],
      unavailable: {
        ...(prometheus ? {} : { get_metrics: "No metrics source is connected" }),
        ...(loki ? {} : { get_logs: "No log source is connected" }),
        ...(deployHistory ? {} : { get_deploy_history: "No deploy history source is connected" }),
        ...(this.opts.allowInternalKb ? {} : { search_runbooks: "Private knowledge retrieval is unavailable for this caller" }),
      } as Record<string, string>,
    };
  }

  async read(tool: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<EvidenceItem[]> {
    signal?.throwIfAborted();
    const { at, onFailure, onWarning } = this.opts, { prometheus, loki, deploys } = this.config;
    const service = String(input.service ?? "").trim();
    const limit = typeof input.limit === "number" ? input.limit : 12;
    switch (tool) {
      case "get_metrics":
        if (!prometheus) throw new Error("No metrics source is connected");
        return readPrometheusMetrics({ ...this.config, prometheus }, { service, at, signal, onFailure, onWarning, filter: typeof input.filter === "string" ? input.filter : undefined });
      case "get_logs":
        if (!loki) throw new Error("No log source is connected");
        return readLokiLogs({ ...this.config, loki }, { service, at, signal, limit, onFailure, onWarning, query: typeof input.query === "string" ? input.query : undefined })
          .catch(error => { onFailure?.("logs", error); throw error; });
      case "get_deploy_history":
        if (!prometheus || !deploys) throw new Error("No deploy history source is connected");
        return readPrometheusDeploys({ ...this.config, prometheus }, { service, at, signal, onWarning })
          .catch(error => { onFailure?.("deploys", error); throw error; });
      case "search_runbooks": {
        if (!this.opts.allowInternalKb) throw new Error("Private knowledge retrieval is unavailable for this caller");
        const { chunks } = await retrieveContext(String(input.query ?? ""), { limit, abortSignal: signal });
        return chunks.map(chunk => {
          const text = chunk.text.length > 900 ? `${chunk.text.slice(0, 900)}… [truncated]` : chunk.text;
          const id = `kb-${createHash("sha256").update(JSON.stringify([chunk.chunk_id, text])).digest("hex").slice(0, 12)}`;
          return evidenceItem({ id, kind: "runbook", source: chunk.document_title ?? chunk.source_path, service: "internal-kb", observed_at: at, available_at: at, text });
        });
      }
      default:
        throw new Error("Read-only adapter refuses this tool");
    }
  }
}
