import { describe, expect, test } from '../src/test'

describe('Error Handling & Assertion Diagnostics', () => {
  test('surfaces custom withMessage() context on failure', () => {
    expect(() => {
      expect(42).withMessage('User age check failed').toBe(99)
    }).toThrow(/User age check failed/)
  })

  test('fails cleanly when promise resolves instead of rejecting', async () => {
    await expect(
      expect(Promise.resolve('ok')).toReject(),
    ).toRejectWith(/Expected promise to reject/)
  })

  test('fails cleanly when expect.poll() times out', async () => {
    await expect(
      expect.poll(() => false, { timeout: 60, interval: 15, message: 'waiting for flag' }).toBe(true),
    ).toRejectWith(/waiting for flag: expect\.poll\(\) timed out/)
  })
})
