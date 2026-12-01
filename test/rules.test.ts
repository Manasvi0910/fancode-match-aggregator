// Pure rule unit tests (LLD §5). No DB — these pin the truth table that the
// conditional upserts in repository.ts mirror in SQL.
import { describe, expect, test } from 'bun:test';
import { isCommentaryNewer, isSnapshotNewer } from '../src/domain/rules';
import type { CommentaryItem, Snapshot } from '../src/domain/types';

const snap = (sequence: number, revision: number): Snapshot => ({
  sequence,
  revision,
  status: 'live',
  innings: 1,
  runs: 0,
  wickets: 0,
  overs: '0.0',
  occurredAt: null,
});

const ball = (revision: number): CommentaryItem => ({
  ballId: 'b1',
  sequence: 1,
  revision,
  innings: 1,
  over: 0,
  ball: 1,
  text: 't',
});

describe('isSnapshotNewer', () => {
  test('no stored → always newer', () => {
    expect(isSnapshotNewer(snap(1, 1), null)).toBe(true);
  });

  // Truth table pinned by LLD §5.
  test.each([
    [snap(5, 1), snap(4, 9), true], // newer sequence wins even with lower revision
    [snap(4, 2), snap(4, 1), true], // same sequence, higher revision wins
    [snap(4, 1), snap(4, 1), false], // identical → not strictly newer
    [snap(4, 1), snap(4, 2), false], // lower revision loses
    [snap(3, 9), snap(4, 1), false], // lower sequence loses
  ])('%o vs %o → %p', (incoming, stored, expected) => {
    expect(isSnapshotNewer(incoming, stored)).toBe(expected);
  });
});

describe('isCommentaryNewer', () => {
  test('no stored → always newer', () => {
    expect(isCommentaryNewer(ball(1), null)).toBe(true);
  });

  test('strictly greater revision replaces', () => {
    expect(isCommentaryNewer(ball(2), ball(1))).toBe(true);
  });

  test('equal revision does not replace', () => {
    expect(isCommentaryNewer(ball(1), ball(1))).toBe(false);
  });

  test('lower revision does not replace', () => {
    expect(isCommentaryNewer(ball(1), ball(2))).toBe(false);
  });
});
