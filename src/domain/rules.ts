// The heart of the system (LLD §5): pure predicates for "is the incoming
// message strictly newer than what we already hold?". These document intent
// and are unit-tested in isolation. The SAME logic is enforced at the database
// layer (repository.ts) as the actual authority under concurrency — the SQL
// `WHERE` is the source of truth; this file mirrors it for clarity and fast
// unit tests.
import type { CommentaryItem, Snapshot } from './types';

// A snapshot is applied only if STRICTLY newer: compare sequence, then revision.
// Mirrors the row-value comparison (incoming.seq, incoming.rev) > (stored.seq,
// stored.rev) in the conditional upsert.
export const isSnapshotNewer = (incoming: Snapshot, stored: Snapshot | null): boolean => {
  if (!stored) return true;
  if (incoming.sequence !== stored.sequence) return incoming.sequence > stored.sequence;
  return incoming.revision > stored.revision;
};

// Commentary text is replaced only if the revision is strictly greater.
// Sequence is display order, not a newness signal, so it never gates
// replacement (a late ball still inserts; a re-sent ball with equal revision
// is a no-op).
export const isCommentaryNewer = (
  incoming: CommentaryItem,
  stored: CommentaryItem | null
): boolean => {
  if (!stored) return true;
  return incoming.revision > stored.revision;
};
