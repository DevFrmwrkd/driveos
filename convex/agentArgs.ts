// Arguments for the internal functions behind the agent HTTP routes. This
// module registers no functions and imports nothing, so http.ts and the test
// loaders share the exact same scoping.

/**
 * Arguments only the server may pass. The agent routes copy the request body
 * into internal calls, so these are removed from every body first:
 * - fileSnapshot: file rows the route itself read from Turso (cleanup jobs).
 *   An agent-made copy would replace the real rows in the quarantine checks.
 * - filesMirrorProtocol: comes only from the X-DriveOS-Files-Mirror-Protocol
 *   header, after http.ts validated it.
 */
export const SERVER_ONLY_AGENT_ARGS = ["fileSnapshot", "filesMirrorProtocol"] as const;

/**
 * The agent's body as internal-call arguments: server-only arguments removed
 * and the workspace stamped from the authenticated machine, so a token for one
 * workspace can never touch another's data.
 */
export function scopedAgentArgs(body: any, machine: { tenantId: string }): Record<string, any> {
  const args: Record<string, any> = { ...body };
  for (const key of SERVER_ONLY_AGENT_ARGS) delete args[key];
  return { ...args, tenantId: machine.tenantId };
}
