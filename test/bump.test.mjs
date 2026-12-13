// Unit tests for scripts/bump.mjs: the bundle's own version moves with upstream.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { newer, nextBundleVersion } from '../scripts/bump.mjs';

describe('bump', () => {
  it('compares upstream release versions', () => {
    assert.equal(newer('0.1.17', '0.1.16'), true);
    assert.equal(newer('0.1.16', '0.1.16'), false);
    assert.equal(newer('0.1.9', '0.1.16'), false);
  });

  it('raises the bundle minor version for a new upstream version', () => {
    assert.equal(nextBundleVersion('1.0.0'), '1.1.0');
    assert.equal(nextBundleVersion('1.4.2'), '1.5.0');
    assert.throws(() => nextBundleVersion('1.0'), /not a release version/);
  });
});
