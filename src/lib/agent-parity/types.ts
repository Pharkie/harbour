// The shapes each area's parity rows take (lib/agent-parity.ts). Client-safe.

import type { McpToolName } from "../mcp-tools.js";

export type ParityPhase = "1" | "2" | "3a" | "3b";
export type KnownGap = { gaps: { tool: string; phase: ParityPhase; widen?: true }[]; partly?: McpToolName[]; note?: string };

/** One area's rows in each of the three tables. */
export type AreaParity = {
  agentTools?: Record<string, McpToolName[]>;
  websiteOnly?: Record<string, string>;
  knownGaps?: Record<string, KnownGap>;
};

export const gap = (tool: string, phase: ParityPhase, more: Omit<KnownGap, "gaps"> = {}): KnownGap => ({ gaps: [{ tool, phase }], ...more });
