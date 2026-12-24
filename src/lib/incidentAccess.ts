import "server-only";

import { bearerToken, secureTokenEqual } from "@/lib/serverAuth";
import { isHostedDeployment } from "@/lib/deployment";
import { INCIDENT_ACCESS_HEADER } from "@/lib/incidentAccessHeader";

/**
 * Persisted incident data is private by default on hosted deployments.
 * Local development remains open so the project is easy to run.
 */
export function publicIncidentDataEnabled(): boolean {
  return !isHostedDeployment() || process.env.ALLOW_PUBLIC_INCIDENT_DATA === "true";
}

function configuredAccessToken(): string | undefined {
  return process.env.INCIDENT_ACCESS_TOKEN || process.env.WEBHOOK_SECRET;
}

/** A dedicated token gives machine clients and the Investigate page access to private data. */
export function requestHasIncidentDataAccess(req: Request): boolean {
  if (publicIncidentDataEnabled()) return true;
  const required = configuredAccessToken();
  if (!required) return false;
  // Check both: an authenticating proxy may add its own bearer token.
  return secureTokenEqual(bearerToken(req), required)
    || secureTokenEqual(req.headers.get(INCIDENT_ACCESS_HEADER), required);
}
