import assert from 'node:assert/strict'
import test from 'node:test'
import { copyMarkdown, translate, translateWithModel } from '../lib/actions.js'

function intact(actual, expected, size) {
  assert.equal(actual, expected)
  assert.equal([...actual].length, size)
  assert.equal(Buffer.from(actual, 'utf8').toString('utf8'), actual)
}

test('clipboard translation preserves a whole code point at the insertion limit', () => {
  const head = 'Translate this into English. Reply with the translation only:\n\n'
  const short = 'Hello 𠀀'
  assert.deepEqual(translate({ clipboard: short }, 'en'), { insert: head + short })

  const room = 2000 - [...head].length
  const prefix = '字'.repeat(room - 1) + '🙂'
  const result = translate({ clipboard: prefix + '余文' }, 'en')
  intact(result.insert, head + prefix, 2000)
  assert.equal(result.toast, `Too long; kept ${room} characters`)
})

test('a deferred translation clips the returned text at whole code points', async () => {
  // The complete callback supplies text only; this test does not call a model.
  const answer = async reply => {
    const pending = translateWithModel({ clipboard: '你好' }, 'en', {
      complete: async () => reply,
    })
    return pending.result(new AbortController().signal)
  }
  assert.deepEqual(await answer('Hello 🙂'), { insert: 'Hello 🙂' })

  const prefix = 'a'.repeat(1999) + '𠀀'
  const result = await answer(prefix + 'remaining')
  intact(result.insert, prefix, 2000)
  assert.equal(result.toast, 'Too long; kept 2000 characters')
})

test('Markdown copying keeps a short reply and a whole code point at its limit', () => {
  assert.deepEqual(copyMarkdown({ message: '  # Hello 𠀀  ' }, 'en'), {
    copy: '# Hello 𠀀', toast: 'Copied',
  })

  const prefix = 'a'.repeat(7999) + '🙂'
  const result = copyMarkdown({ message: prefix + 'remaining' }, 'en')
  intact(result.copy, prefix, 8000)
  assert.equal(result.toast, 'Copied')
})
