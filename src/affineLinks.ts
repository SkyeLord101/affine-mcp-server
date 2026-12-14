/**
 * Human-facing AFFiNE links returned in tool responses.
 *
 * The MCP server often reaches AFFiNE over a private address (for example a
 * Kubernetes Service such as http://affine.affine.svc.cluster.local), while
 * people open AFFiNE at a different origin. `AFFINE_PUBLIC_URL` sets the origin
 * used for links only; API, GraphQL, WebSocket and sign-in traffic keep using
 * `AFFINE_BASE_URL`.
 *
 * Link base precedence: client.linkBaseUrl (validated AFFINE_PUBLIC_URL from
 * config) -> client.baseUrl -> AFFINE_BASE_URL env -> GraphQL endpoint origin.
 * Without AFFINE_PUBLIC_URL the result is identical to earlier releases.
 */

import { isRemotePlainHttpUrl } from "./networkSecurity.js";

export type LinkBaseSource = {
  linkBaseUrl?: string;
  baseUrl?: string;
};

function trimTrailingSlashes(value: string): string {
  return value.replace(/\/+$/, "");
}

/**
 * Validate AFFINE_PUBLIC_URL. People open these links in browsers, so remote
 * origins must use HTTPS; plain HTTP is allowed only for loopback development
 * hosts. AFFINE_ALLOW_INSECURE_HTTP does not apply here: it covers the
 * server-to-AFFiNE transport, not links handed to people.
 *
 * A path prefix is kept (for AFFiNE served under a sub-path) with trailing
 * slashes removed; query strings, fragments and credentials are rejected.
 */
export function validateAffinePublicUrl(input: string): string {
  const label = "AFFINE_PUBLIC_URL";
  const trimmed = input.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${label} is not a valid URL: ${trimmed}`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`${label} must use https (got ${parsed.protocol}).`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${label} must not contain embedded credentials.`);
  }
  if (trimmed.includes("?") || trimmed.includes("#")) {
    throw new Error(`${label} must not include a query string or fragment.`);
  }
  if (isRemotePlainHttpUrl(parsed)) {
    throw new Error(`${label} must use HTTPS for non-loopback hosts; plain HTTP is accepted only for localhost.`);
  }
  return trimTrailingSlashes(parsed.origin + parsed.pathname);
}

export function affineLinkBaseUrl(endpoint: string, client?: LinkBaseSource): string {
  const candidates = [client?.linkBaseUrl, client?.baseUrl, process.env.AFFINE_BASE_URL];
  for (const candidate of candidates) {
    const trimmed = candidate?.trim();
    if (trimmed) return trimTrailingSlashes(trimmed);
  }
  return trimTrailingSlashes(new URL(endpoint).origin);
}

export function affineWorkspaceUrl(linkBaseUrl: string, workspaceId: string): string {
  return `${trimTrailingSlashes(linkBaseUrl)}/workspace/${encodeURIComponent(workspaceId)}`;
}

export function affineDocUrl(linkBaseUrl: string, workspaceId: string, docId: string): string {
  return `${affineWorkspaceUrl(linkBaseUrl, workspaceId)}/${encodeURIComponent(docId)}`;
}
