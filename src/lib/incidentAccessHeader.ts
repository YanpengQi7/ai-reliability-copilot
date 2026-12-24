// Used by the browser and the server, so this file must stay free of server-only imports.
export const INCIDENT_ACCESS_HEADER = "x-incident-access-token";

/**
 * The token travels in its own header: URLs and request bodies can end up in
 * logs or reports, and Authorization may already belong to a reverse proxy.
 */
export function incidentAccessHeaders(token: string): Record<string, string> {
  const value = token.trim();
  return value ? { [INCIDENT_ACCESS_HEADER]: value } : {};
}
