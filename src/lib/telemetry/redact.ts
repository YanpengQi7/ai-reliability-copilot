import { redactSensitiveValue } from "../requestSafety";

// Application logs often print credentials as key/value pairs that have no
// recognizable token format. Over-redaction is acceptable here: diagnosis does
// not need the value, and the text is sent to an external model provider.
// A name such as db.password matches from its last word on. Matching the start
// of the name too would try a long dotted or dashed text again from every word.
const KEY = String.raw`(?:passw(?:or)?d|passwd|pwd|secret|api[_-]?key|access[_-]?key|private[_-]?key|credentials?|(?:access|refresh|auth|id|session|bearer|api)[_-]?token|token)`;
const ASSIGNMENT = new RegExp(String.raw`(${KEY}["']?\s*[=:]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;&"'}\]]+)`, "gi");
const AUTHORIZATION = /(\bauthorization["']?\s*[=:]\s*["']?(?:(?:bearer|basic|token)\s+)?)[^\s,;"'}]+/gi;
// The scheme is read backwards from "://", for the same reason.
const URL_PASSWORD = /(:\/\/(?<=\b[a-z][a-z0-9+.-]*:\/\/)[^\s:/@]*:)[^\s/@]+(?=@)/gi;

export function redactTelemetry(text: string): string {
  return redactSensitiveValue(text)
    .replace(AUTHORIZATION, "$1[REDACTED]")
    .replace(URL_PASSWORD, "$1[REDACTED]")
    .replace(ASSIGNMENT, "$1[REDACTED]");
}
