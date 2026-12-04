import type { APIRoute } from "astro";

import { handleMcpRequest } from "../../services/mcp.js";

// The MCP endpoint for AI agents (services/mcp.ts): streamable HTTP, stateless,
// JSON answers. An API key only, `Authorization: Bearer <key>`: the middleware
// has authenticated it and built the key's actor, and never reads the session
// cookie for it. A signed-in browser gets nothing here.
export const prerender = false;

const NEEDS_KEY = "Use an API key: send it as Authorization: Bearer <key>.";

export const POST: APIRoute = async ({ request, locals }) => {
  const { actor, member } = locals;
  if (!actor?.viaKey || !member) return Response.json({ error: NEEDS_KEY }, { status: 401 });
  return handleMcpRequest(request, { actor, key: { id: actor.viaKey.id, name: actor.viaKey.name, memberId: member.id, ownerName: member.name } });
};

// Stateless: no stream to open and no session to end.
const notHere: APIRoute = () => new Response(null, { status: 405, headers: { allow: "POST" } });
export const GET: APIRoute = notHere;
export const DELETE: APIRoute = notHere;
