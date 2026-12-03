export type CycleReadinessNotificationKeyResolution =
  | { kind: "NOT_CYCLE_READINESS" }
  | { kind: "UNCHANGED"; idempotencyKey: string }
  | { kind: "TRANSITION"; idempotencyKey: string };

/**
 * Turn a content digest into an event idempotency key.
 *
 * Repeated scans of the current state reuse the latest notification. A state
 * that returns after an intervening state gets a new monotonically increasing
 * transition key (A -> B -> A), so a previously-read A notification cannot
 * swallow the new transition back to A.
 */
export function resolveCycleReadinessNotificationKey(input: {
  sourceType?: string;
  audience: string;
  sourceId?: string;
  idempotencyKey?: string;
  existingKeys: string[];
}): CycleReadinessNotificationKeyResolution {
  const cycleId = input.sourceId;
  const key = input.idempotencyKey;
  if (
    input.sourceType !== "EVALUATION_CYCLE" ||
    input.audience !== "MANAGER" ||
    !cycleId ||
    !key
  ) {
    return { kind: "NOT_CYCLE_READINESS" };
  }

  const prefix = `cycle-readiness:${cycleId}:`;
  if (!key.startsWith(prefix)) return { kind: "NOT_CYCLE_READINESS" };
  const currentDigest = key.slice(prefix.length);
  if (!/^[a-f0-9]{32}$/.test(currentDigest)) {
    return { kind: "NOT_CYCLE_READINESS" };
  }

  const states = input.existingKeys.flatMap((existingKey) => {
    if (!existingKey.startsWith(prefix)) return [];
    const suffix = existingKey.slice(prefix.length);
    const match = /^(?:transition:(\d+):)?([a-f0-9]{32})$/.exec(suffix);
    if (!match) return [];
    return [{
      idempotencyKey: existingKey,
      transition: Number(match[1] ?? 0),
      digest: match[2]!,
    }];
  });

  // Prefer transition sequence numbers once present. Before the first new
  // transition key, the stores supply legacy keys newest-first.
  const latest = states.some((state) => state.transition > 0)
    ? states.reduce((current, candidate) =>
        candidate.transition > current.transition ? candidate : current,
      )
    : states[0];

  if (latest?.digest === currentDigest) {
    return { kind: "UNCHANGED", idempotencyKey: latest.idempotencyKey };
  }

  // Legacy digest-only keys have no sequence number. Continue after their
  // distinct historical states so the first transition after A -> B is 3,
  // not 1; thereafter the monotonic sequence wins over the row count.
  const highestTransition = states.reduce(
    (highest, state) => Math.max(highest, state.transition),
    0,
  );
  const nextTransition = Math.max(highestTransition, states.length) + 1;
  return {
    kind: "TRANSITION",
    idempotencyKey: `cycle-readiness:${cycleId}:transition:${nextTransition}:${currentDigest}`,
  };
}
