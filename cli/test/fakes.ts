import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";

/** Stand-ins for Prometheus, Loki and an OpenAI-compatible model server. */
export type Fakes = Awaited<ReturnType<typeof startFakes>>;

const SECRET = "hunter2-very-private";
export const FAKE_SECRET = SECRET;

export const TELEMETRY_CONFIG = {
  metrics: [
    { name: "error_ratio", description: "5xx errors", unit: "%", window: "5m", query: 'errors{service="$service"}' },
    { name: "pool_in_use", description: "database connections", unit: "connections", window: "now", query: 'pool{service="$service"}' },
  ],
  logs: { selector: '{service_name="$service"}' },
};

export const DEPLOYS_CONFIG = { ...TELEMETRY_CONFIG, deploys: { query: 'count by (version) (app_build_info{service="$service"})' } };

type ModelRequest = { system: string; input: { evidence: unknown; alert: { service: string } } };

/** Plans nothing, then cites the records it was given. */
function fakeAnswer({ input }: ModelRequest): unknown {
  if (Array.isArray(input.evidence)) return { hypotheses: [], done: true, tool: "get_logs", query: "", reason: "enough evidence" };
  const id = (prefix: string) => new RegExp(`\\[(${prefix}-[0-9a-f]+)\\]`).exec(String(input.evidence))?.[1];
  const metric = id("prom"), log = id("loki"), ids = [metric, log].filter(Boolean);
  if (!ids.length) return { summary: "Only the alert is known.", conclusion_status: "insufficient_evidence", severity: null, severity_reasoning: "No telemetry.", root_causes: [], claims: [], mitigation_plan: [], missing_information: ["metrics"] };
  return {
    summary: "The database connection pool is exhausted.", conclusion_status: "supported", severity: "SEV2", severity_reasoning: "Some requests fail.",
    root_causes: [{ hypothesis: "Connection pool exhausted", supporting_ids: ids, refuting_ids: [], missing_evidence: [], next_check: "Count open connections" }],
    claims: [{ id: "c1", text: "Errors rose while the pool was full", kind: "observed", evidence_ids: ids }],
    mitigation_plan: [{ action: "Raise the pool size", risk: "More database load", rollback: "Restore the old size" }], missing_information: [],
  };
}

export async function startFakes(ports: { prometheus?: number; loki?: number; model?: number } = {}) {
  const servers: ReturnType<typeof createServer>[] = [];
  const serve = async (handler: RequestListener, port = 0) => {
    const server = createServer(handler);
    await new Promise<void>(done => server.listen(port, "127.0.0.1", done));
    servers.push(server);
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };
  const metricQueries: string[] = [], logQueries: string[] = [], modelRequests: ModelRequest[] = [];
  const state = { modelStatus: 200, answer: fakeAnswer, brokenQuery: "", warning: "" };
  const json = (res: Parameters<RequestListener>[1], body: unknown, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };

  const prometheus = await serve((req, res) => {
    const url = new URL(req.url!, "http://fake"), query = url.searchParams.get("query")!, time = Number(url.searchParams.get("time"));
    metricQueries.push(query);
    if (state.brokenQuery && query.startsWith(state.brokenQuery)) return json(res, { status: "error", errorType: "bad_data", error: 'invalid parameter "query": 1:9: parse error: unclosed left parenthesis' }, 400);
    if (url.pathname.endsWith("/query_range")) {
      const [start, end, step] = ["start", "end", "step"].map(name => Number(url.searchParams.get(name))), middle = (start + end) / 2;
      const samples = Array.from({ length: Math.floor((end - start) / step) + 1 }, (_, i) => [start + i * step, "2"] as const);
      const result = [{ metric: { version: "v1" }, values: samples.filter(([t]) => t < middle) }, { metric: { version: "v2" }, values: samples.filter(([t]) => t >= middle) }];
      return json(res, { status: "success", data: { resultType: "matrix", result: query.includes('"checkout"') ? result : [] } });
    }
    const current = time > Date.now() / 1000 - 600, value = query.startsWith("errors") ? (current ? "24" : "0.2") : (current ? "100" : "30");
    json(res, { status: "success", ...(state.warning ? { warnings: [state.warning] } : {}), data: { resultType: "vector", result: query.includes('"checkout"') ? [{ metric: { service: "checkout" }, value: [time, value] }] : [] } });
  }, ports.prometheus);
  const loki = await serve((req, res) => {
    const url = new URL(req.url!, "http://fake"), query = url.searchParams.get("query")!;
    logQueries.push(query);
    const values = [[String(BigInt(url.searchParams.get("end")!) - BigInt(5_000_000_000)), `ERROR timeout acquiring connection, \u001b[31mpassword=${SECRET}`]];
    json(res, { status: "success", data: { resultType: "streams", result: query.includes('"checkout"') ? [{ stream: {}, values }] : [] } });
  }, ports.loki);
  const model = await serve((req, res) => {
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      const { messages } = JSON.parse(body) as { messages: { content: string }[] };
      const request: ModelRequest = { system: messages[0].content, input: JSON.parse(messages[1].content) };
      modelRequests.push(request);
      if (state.modelStatus !== 200) return json(res, { error: { message: "fake failure" } }, state.modelStatus);
      json(res, { id: "fake", object: "chat.completion", created: 0, model: "fake", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: JSON.stringify(state.answer(request)) } }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } });
    });
  }, ports.model);

  return {
    metricQueries, logQueries, modelRequests, state,
    env: { PROMETHEUS_URL: prometheus, LOKI_URL: loki, ANALYSIS_MODEL: "ollama:fake", OLLAMA_BASE_URL: `${model}/v1` },
    reset() { metricQueries.length = logQueries.length = modelRequests.length = 0; state.modelStatus = 200; state.answer = fakeAnswer; state.brokenQuery = state.warning = ""; },
    async close() { await Promise.all(servers.map(server => new Promise(done => { server.close(done); server.closeAllConnections(); }))); },
  };
}
