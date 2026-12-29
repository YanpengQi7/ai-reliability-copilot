import { describe, it, expect } from "vitest";
import { tryParseAlert } from "./alertParsers";

describe("tryParseAlert — non-JSON / malformed", () => {
  it("returns null for plain prose (caller falls back to raw_context)", () => {
    expect(tryParseAlert("payment service is throwing 500s since 14:00")).toBeNull();
  });

  it("returns null for invalid JSON that starts like JSON", () => {
    expect(tryParseAlert("{not valid json,,,")).toBeNull();
  });

  it("returns null for valid JSON that matches no known provider", () => {
    expect(tryParseAlert(JSON.stringify({ hello: "world" }))).toBeNull();
  });
});

describe("tryParseAlert — Datadog", () => {
  it("extracts title, service from tags, and structured raw_context", () => {
    const payload = JSON.stringify({
      alert_id: "12345",
      alert_title: "[P1] High latency on payment-svc",
      alert_metric: "trace.http.request.duration",
      alert_status: "Triggered",
      alert_priority: "P1",
      tags: ["service:payment-svc", "env:prod", "team:payments"],
      body: "p99 latency exceeded 2s",
    });
    const parsed = tryParseAlert(payload);
    expect(parsed?.source).toBe("datadog");
    expect(parsed?.service).toBe("payment-svc");
    expect(parsed?.title).toBe("[P1] High latency on payment-svc");
    expect(parsed?.raw_context).toMatch(/Datadog priority: P1/);
    expect(parsed?.raw_context).toMatch(/Env: prod/);
  });

  it("handles tags as a comma-separated string", () => {
    const parsed = tryParseAlert(
      JSON.stringify({ alert_metric: "cpu", tags: "service:api-gw,env:prod" }),
    );
    expect(parsed?.source).toBe("datadog");
    expect(parsed?.service).toBe("api-gw");
  });
});

describe("tryParseAlert — Datadog webhook variables", () => {
  const when = (date: unknown) => tryParseAlert(JSON.stringify({ alert_id: "1", date }))?.raw_context;

  it("reads $DATE as epoch milliseconds, and still accepts seconds and ISO dates", () => {
    expect(when("1406662672000")).toBe("When: 2014-07-29T19:37:52.000Z");
    expect(when(1406662672000)).toBe("When: 2014-07-29T19:37:52.000Z");
    expect(when(1406662672)).toBe("When: 2014-07-29T19:37:52.000Z");
    expect(when("2026-01-02T03:04:05Z")).toBe("When: 2026-01-02T03:04:05.000Z");
  });

  it("keeps the alert when its date cannot be read", () => {
    expect(when("soon")).toBe("When: soon");
  });

  it("finds tags separated by a comma and a space, and keeps colons in their values", () => {
    const parsed = tryParseAlert(JSON.stringify({ alert_id: "1", tags: "monitor, service:registry:5000, env:prod" }));
    expect(parsed?.service).toBe("registry:5000");
    expect(parsed?.raw_context).toMatch(/Env: prod/);
  });
});

describe("tryParseAlert — PagerDuty", () => {
  it("unwraps webhook v3 messages[] and reads the incident", () => {
    const payload = JSON.stringify({
      messages: [
        {
          event: "incident.triggered",
          incident: {
            title: "Checkout errors spiking",
            urgency: "high",
            status: "triggered",
            service: { summary: "checkout-svc" },
            html_url: "https://acme.pagerduty.com/incidents/Q1",
          },
        },
      ],
    });
    const parsed = tryParseAlert(payload);
    expect(parsed?.source).toBe("pagerduty");
    expect(parsed?.service).toBe("checkout-svc");
    expect(parsed?.title).toBe("Checkout errors spiking");
    expect(parsed?.raw_context).toMatch(/Urgency: high/);
  });

  it("handles a bare incident payload", () => {
    const parsed = tryParseAlert(
      JSON.stringify({ incident: { summary: "DB down", service: { name: "db-primary" } } }),
    );
    expect(parsed?.source).toBe("pagerduty");
    expect(parsed?.service).toBe("db-primary");
  });
});

describe("tryParseAlert — Sentry", () => {
  it("reads issue title, project as service, and error metadata", () => {
    const payload = JSON.stringify({
      action: "triggered",
      data: {
        issue: {
          title: "TypeError: cannot read property 'id' of undefined",
          culprit: "checkout.processPayment",
          level: "error",
          environment: "production",
          project: { slug: "web-frontend", name: "Web Frontend" },
          metadata: { type: "TypeError", value: "cannot read property 'id'" },
          count: 412,
          permalink: "https://sentry.io/issues/1",
        },
      },
    });
    const parsed = tryParseAlert(payload);
    expect(parsed?.source).toBe("sentry");
    expect(parsed?.service).toBe("web-frontend");
    expect(parsed?.title).toMatch(/TypeError/);
    expect(parsed?.raw_context).toMatch(/Occurrences: 412/);
    expect(parsed?.raw_context).toMatch(/Level: error/);
  });

  it("reads the event of an issue-alert webhook, which has no issue object", () => {
    const parsed = tryParseAlert(JSON.stringify({
      action: "triggered",
      data: {
        event: {
          title: "ReferenceError: heck is not defined",
          level: "error",
          culprit: "checkout in processPayment",
          datetime: "2026-01-02T03:04:05.123Z",
          environment: "production",
          release: "v2.41",
          project: 1,
          url: "https://sentry.io/api/0/projects/acme/web-frontend/events/e1/",
          web_url: "https://sentry.io/organizations/acme/issues/1/events/e1/",
          metadata: { type: "ReferenceError", value: "heck is not defined" },
        },
        triggered_rule: "Checkout errors",
      },
    }));
    expect(parsed?.service).toBe("web-frontend");
    expect(parsed?.raw_context.split("\n")).toEqual([
      "Level: error",
      "Env: production",
      "Sentry project: web-frontend",
      "Alert rule: Checkout errors",
      "Culprit: checkout in processPayment",
      "Event time: 2026-01-02T03:04:05.123Z",
      "Release: v2.41",
      "Error: ReferenceError — heck is not defined",
      "Link: https://sentry.io/organizations/acme/issues/1/events/e1/",
    ]);
  });
});

describe("tryParseAlert — follow-ups of an alert that was already sent", () => {
  const followUp = (payload: object) => tryParseAlert(JSON.stringify(payload))?.follow_up;

  it.each(["Recovered", "Warn Recovered", "Re-Triggered", "Re-No Data", "Re-Warn", "Renotify"])("Datadog %s", (alert_transition) => {
    expect(followUp({ alert_id: "1", alert_transition })).toBe(alert_transition);
  });
  it.each(["Triggered", "Warn", "No Data", undefined])("a new Datadog alert: %s", (alert_transition) => {
    expect(followUp({ alert_id: "1", alert_transition })).toBeUndefined();
  });

  const pagerduty = (event_type: string) => ({ event: { event_type, data: { type: "incident", title: "DB down", service: { summary: "db" } } } });
  it.each(["incident.acknowledged", "incident.resolved", "incident.annotated", "incident.priority_updated"])("PagerDuty %s", (type) => {
    expect(followUp(pagerduty(type))).toBe(type);
    expect(followUp({ messages: [{ event: type, incident: { title: "DB down" } }] })).toBe(type);
  });
  it.each(["incident.triggered", "incident.reopened"])("a new PagerDuty alert: %s", (type) => {
    expect(followUp(pagerduty(type))).toBeUndefined();
  });

  it.each(["resolved", "assigned", "archived"])("Sentry issue %s", (action) => {
    expect(followUp({ action, data: { issue: { title: "TypeError" } } })).toBe(`issue ${action}`);
  });
  it("new Sentry issues and alert rules", () => {
    for (const action of ["created", "unresolved"]) expect(followUp({ action, data: { issue: { title: "TypeError" } } })).toBeUndefined();
    expect(followUp({ action: "triggered", data: { event: { title: "TypeError" } } })).toBeUndefined();
  });
});

describe("tryParseAlert — Sentry stack trace", () => {
  const parse = (exception: unknown) => tryParseAlert(JSON.stringify({ action: "triggered", data: { event: { title: "TypeError", exception } } }))?.raw_context;

  it("lists the project's own frames, innermost first", () => {
    const frames = [
      { filename: "server.js", function: "listen", lineno: 1, in_app: false },
      { filename: "checkout.ts", function: "handler", lineno: 40, in_app: true },
      { filename: "stripe.ts", function: "charge", lineno: 12, in_app: true },
      { filename: "node:net", function: "connect", in_app: false },
    ];
    expect(parse({ values: [{ stacktrace: { frames: [] } }, { stacktrace: { frames } }] })).toBe(
      "Stack (most recent call first):\n  at charge (stripe.ts:12)\n  at handler (checkout.ts:40)");
  });

  it("ignores a trace it cannot read", () => {
    for (const exception of [null, "x", { values: "x" }, { values: [null] }, { values: [{ stacktrace: { frames: [null] } }] }]) expect(parse(exception)).toBe("");
  });
});
