/** Read-only review: repeatable-read snapshot, validated deterministic diff,
 * optional AI narration, and a signed, expiring proposal. No proposal row is
 * written until Apply consumes its unique nonce as the simulation audit ID. */

import { z } from "zod";

import { json, parseJson } from "@/lib/api/http";
import { withTenantGuard, type RouteContext } from "@/lib/api/tenant-guard";
import {
  callFast,
  isAiConfigured,
  SIMULATION_INTERPRET_SYSTEM,
  SIMULATION_NARRATE_SYSTEM,
  streamQuality,
} from "@/lib/ai";
import { Permission } from "@/lib/rbac";
import { simulationRequestSchema } from "@/lib/validators";
import { prisma } from "@/lib/db";
import { readReview, validateReview } from "@/lib/simulation/review";
import { signProposal } from "@/lib/simulation/proposal";
import { runSimulation } from "@/lib/domain/simulation/engine";
import { describeChange } from "@/lib/domain/simulation/describe-change";

// ─── Call 1 output schema (model output is untrusted; validate before use) ───

const interpretResultSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("simulated"),
    interpretedIntent: z.string().trim().min(1).max(400),
  }),
  z.object({
    status: z.literal("needs_clarification"),
    clarificationQuestion: z.string().trim().min(1).max(400),
  }),
]);

// ─── Helper: buffer the quality stream into a string ─────────────────────────

async function collectStream(iterable: AsyncIterable<string>): Promise<string> {
  const parts: string[] = [];
  for await (const chunk of iterable) {
    parts.push(chunk);
  }
  return parts.join("").trim();
}

// ─── Deterministic narration fallback (if Call 2 fails) ──────────────────────

function deterministicNarration(
  interpretedIntent: string,
  changeType: string,
  healthDelta: number,
  severity: string,
  verdict: string,
): string {
  const direction = healthDelta >= 0 ? "improved" : "degraded";
  const abs = Math.abs(Math.round(healthDelta));
  return (
    `Simulation: ${interpretedIntent}. ` +
    `The project health ${direction} by ${abs} points after applying the ${changeType} change. ` +
    `Severity: ${severity}. Verdict: ${verdict}. ` +
    `(Narrative generation was unavailable — this is a deterministic summary.)`
  );
}

// ─── Route handler ────────────────────────────────────────────────────────────

export const POST = withTenantGuard<{ projectId: string }>(
  Permission.ProjectsSimulate,
  async (request, tenant, context: RouteContext<{ projectId: string }>) => {
    const { projectId } = await context.params;
    const now = new Date();

    // ── 1. Parse + validate request body ──────────────────────────────────────
    //
    // Any `snapshotToken` the client sends is deliberately ignored. The token
    // this route returns is derived server-side from the snapshot below, so a
    // client cannot claim a state it did not observe.
    const body = await parseJson(request, simulationRequestSchema);
    const { scenario, change } = body;

    // ── 2. Load tenant-scoped snapshot (404 for wrong-tenant project) ─────────
    const review = await prisma.$transaction(async tx => {
      // Enforce preview read-only at PostgreSQL as well as in application code.
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      const loaded = await readReview(tx, tenant.tenantId, projectId, change, now);
      await validateReview(tx, tenant.tenantId, projectId, change, loaded);
      return loaded;
    }, { isolationLevel: "RepeatableRead" });
    const snapshot = review.snapshot;

    // ── 3. AI Call 1 — interpret the scenario ────────────────────────────────
    //
    // The fast model is quick enough to sit on the request path. The model output is
    // Zod-validated before any logic branches on it, so a hallucinated field
    // cannot affect downstream behaviour.
    // The structured change is included, not just its type: without the target
    // identifiers the model could describe a different task than the one the
    // engine computes the diff from and Apply writes, and the user would approve
    // a mutation after reading a sentence about something else.
    const call1UserMessage = JSON.stringify({
      scenario,
      changeType: change.type,
      change: describeChange(change),
      projectContext: {
        name: snapshot.project.name,
        healthScore: snapshot.health.score,
        healthBand: snapshot.health.band,
        openTaskCount: snapshot.health.counts.open,
      },
    });

    let interpretedIntent = `Evaluate the impact of a ${change.type} change.`;
    let interpretationRequestFailed = false;
    const aiProvenance = { interpretation: "fallback", narration: "fallback" };

    if (isAiConfigured()) try {
      const raw = await callFast(SIMULATION_INTERPRET_SYSTEM, call1UserMessage, {
        signal: request.signal,
        simulationInterpretation: true,
      });
      const parsed = interpretResultSchema.safeParse(JSON.parse(raw));

      if (!parsed.success) {
        // Model returned malformed JSON. Treat as a soft failure: proceed with
        // a generic intent rather than blocking the simulation entirely.
        console.warn("[simulate] AI interpretation schema validation failed");
        interpretedIntent = `Evaluate the impact of a ${change.type} change.`;
      } else if (parsed.data.status === "needs_clarification") {
        return json({
          status: "needs_clarification",
          clarificationQuestion: parsed.data.clarificationQuestion,
        });
      } else {
        interpretedIntent = parsed.data.interpretedIntent;
        aiProvenance.interpretation = "gemini";
      }
    } catch (error) {
      // Call 1 failure is non-fatal: we can still run the deterministic engine
      // and return a result with a fallback narration.
      interpretationRequestFailed = !(error instanceof SyntaxError);
      console.error(error instanceof SyntaxError
        ? "[simulate] AI interpretation JSON parse failed"
        : "[simulate] AI interpretation request failed (see Gemini client diagnostic)");
      interpretedIntent = `Evaluate the impact of a ${change.type} change.`;
    }

    // ── 4. Deterministic simulation engine ────────────────────────────────────
    //
    // All numbers produced here. Model output is never used for these.
    const diff = runSimulation(snapshot, change, now);

    // ── 5. AI Call 2 — narrate the diff ──────────────────────────────────────
    //
    // Quality model for prose. Buffered — the client needs the full
    // JSON (diff + narration) before it can render the Decision Center.
    // Falls back to a deterministic summary if the upstream call fails.
    let narration = deterministicNarration(interpretedIntent, change.type, diff.healthDelta, diff.severity, diff.verdict);

    const call2UserMessage = JSON.stringify({
      scenario,
      interpretedIntent,
      changeType: change.type,
      projectName: snapshot.project.name,
      baseline: {
        score: diff.baseline.score,
        band: diff.baseline.band,
      },
      modified: {
        score: diff.modified.score,
        band: diff.modified.band,
      },
      healthDelta: diff.healthDelta,
      severity: diff.severity,
      verdict: diff.verdict,
      bandChanged: diff.bandChanged,
      affectedTaskCount: diff.affectedTaskCount,
      signalChanges: diff.signalChanges,
    });

    if (isAiConfigured() && !interpretationRequestFailed && !request.signal.aborted) try {
      narration = await collectStream(
        streamQuality(SIMULATION_NARRATE_SYSTEM, call2UserMessage, {
          signal: request.signal,
          simulationNarration: true,
        }),
      );
      if (narration) aiProvenance.narration = "gemini";
      if (!narration) {
        narration = deterministicNarration(
          interpretedIntent,
          change.type,
          diff.healthDelta,
          diff.severity,
          diff.verdict,
        );
      }
    } catch {
      // PDF plan: "Narration fallback if Call 2 fails — return deterministic
      // diff with fallback text." Simulation result is still valid and usable.
      console.error("[simulate] AI narration unavailable");
      narration = deterministicNarration(
        interpretedIntent,
        change.type,
        diff.healthDelta,
        diff.severity,
        diff.verdict,
      );
    }

    // ── 6. Return result ──────────────────────────────────────────────────────
    //
    return json({
      status: "simulated",
      aiProvenance,
      interpretedIntent,
      change,
      changeDescription: describeChange(change),
      diff,
      narration,
      snapshotToken: review.token,
      proposalToken: signProposal({ organizationId: tenant.tenantId, projectId, actorUserId: tenant.user.id, change, snapshotToken: review.token, reviewedAt: now.toISOString() }),
      reviewedAt: now.toISOString(),
    });
  },
);
