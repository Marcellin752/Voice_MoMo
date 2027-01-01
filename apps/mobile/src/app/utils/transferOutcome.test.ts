import assert from 'node:assert/strict';
import { test } from 'node:test';
import { unknownOutcome } from './transferOutcome.ts';

test('sans SMS : ni succès, ni invitation à réessayer', () => {
  const r = unknownOutcome();
  assert.equal(r.success, false);
  assert.match(r.message, /vérifiez votre solde/i);
  assert.doesNotMatch(r.message, /réessay|réussi|pas été envoyé/i);
});
