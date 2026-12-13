import { events } from '../src/event'
import { mail, notifications, queue, storage } from '../src/fakes'
import { describe, expect, test } from '../src/test'

describe('Events & Unified Fakes (`besting/event` + `besting/fakes`)', () => {
  test('fakes, records, and asserts dispatched events in order', async () => {
    const bus = events.fake()
    await bus.dispatch('user.registered', { email: 'ada@stacksjs.org' })
    await bus.dispatch('welcome.queued', { userId: 1 })
    await bus.dispatch('user.registered', { email: 'linus@stacksjs.org' })

    bus
      .assertDispatched('user.registered', 2)
      .assertDispatched<{ email: string }>('user.registered', e => e.email === 'ada@stacksjs.org')
      .assertDispatchedInOrder(['user.registered', 'welcome.queued', 'user.registered'])
      .assertNotDispatched('user.deleted')
  })

  test('fakes mail, queue, storage, and notifications cleanly', () => {
    const mailer = mail.fake()
    mailer.send({
      to: 'chris@stacksjs.org',
      subject: 'Welcome to Besting',
      html: '<h1>Welcome</h1>',
      mailable: 'WelcomeMail',
    })
    mailer.assertSent('WelcomeMail', m => m.hasTo('chris@stacksjs.org') && m.seeInHtml('Welcome')).assertSentCount(1)

    const q = queue.fake()
    q.push('SendInvoice', { id: 9 }, { queue: 'billing' })
    q.chain(['ResizeImage', 'UploadCdn'])
    q.assertPushed('SendInvoice', 1).assertPushedOn('billing', 'SendInvoice').assertChained(['ResizeImage', 'UploadCdn'])

    const disk = storage.fake('s3')
    disk.put('avatars/1.txt', 'hello')
    disk.assertExists('avatars/1.txt').assertContains('avatars/1.txt', 'hello').assertSize('avatars/1.txt', 5)
    expect(disk.allFiles()).toEqual(['avatars/1.txt'])

    const notify = notifications.fake()
    const user = { id: 7 }
    notify.send(user, 'InvoicePaid', ['mail', 'slack'])
    notify.assertSentTo(user, 'InvoicePaid', ['mail', 'slack'])
  })
})
