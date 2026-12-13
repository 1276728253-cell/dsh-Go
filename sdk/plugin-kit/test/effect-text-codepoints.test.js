import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkEffects } from '../lib/index.js'

for (const [type, limit] of [['copy', 8000], ['insert', 2000]]) {
  test(`${type} accepts supplementary characters at its code point budget`, () => {
    const text = '🐳'.repeat(limit)
    assert.deepEqual(checkEffects({ [type]: text }), {
      effects: [{ type, text }], issues: [], violation: false,
    })
  })

  test(`${type} rejects one code point beyond its budget`, () => {
    const result = checkEffects({ [type]: '🐳'.repeat(limit) + 'x' })
    assert.deepEqual(result.effects, [])
    assert.equal(result.violation, true)
    assert.equal(result.issues.length, 1)
    assert.equal(result.issues[0].code, 'bad-effect')
  })
}
