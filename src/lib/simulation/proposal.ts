import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { ApiError } from "@/lib/api/http";
import { canonical } from "@/lib/domain/simulation/snapshot-token";
import type { SimulationChange } from "@/lib/validators";

export const PROPOSAL_TTL_MS = 15 * 60 * 1000;
type Proposal = { version: 1; id: string; organizationId: string; projectId: string; actorUserId: string; change: SimulationChange; snapshotToken: string; reviewedAt: string; expiresAt: number };
function signature(payload: string) {
  const key = process.env.SESSION_SECRET;
  if (!key || key.length < 32) throw new Error("SESSION_SECRET must be configured to sign simulation proposals.");
  return createHmac("sha256", key).update(`projectos-simulation-v1:${payload}`).digest();
}
export function signProposal(input: Omit<Proposal, "version" | "id" | "expiresAt">): string {
  const payload = Buffer.from(canonical({ ...input, version: 1, id: `simulation_${randomUUID()}`, expiresAt: new Date(input.reviewedAt).getTime() + PROPOSAL_TTL_MS })).toString("base64url");
  return `${payload}.${signature(payload).toString("base64url")}`;
}
export function verifyProposal(token: string, expected: Pick<Proposal, "organizationId" | "projectId" | "actorUserId" | "change" | "snapshotToken">): Proposal {
  const invalid = () => new ApiError(409, "proposal_invalid", "The reviewed proposal is invalid or changed. Run a new simulation.");
  const [payload, mac, extra] = token.split(".");
  if (!payload || !mac || extra) throw invalid();
  const received = Buffer.from(mac, "base64url"), wanted = signature(payload);
  if (received.length !== wanted.length || !timingSafeEqual(received, wanted)) throw invalid();
  let proposal: Proposal;
  try { proposal = JSON.parse(Buffer.from(payload, "base64url").toString()); } catch { throw invalid(); }
  if (proposal.version !== 1 || !proposal.id?.startsWith("simulation_") || !Number.isFinite(new Date(proposal.reviewedAt).getTime()) || !Number.isFinite(proposal.expiresAt)) throw invalid();
  for (const field of ["organizationId", "projectId", "actorUserId", "change", "snapshotToken"] as const) {
    if (canonical(proposal[field]) !== canonical(expected[field])) throw invalid();
  }
  if (Date.now() > proposal.expiresAt) throw new ApiError(409, "proposal_expired", "This proposal expired. Run a new simulation.");
  return proposal;
}
