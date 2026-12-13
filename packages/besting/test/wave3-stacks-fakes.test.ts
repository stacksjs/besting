import { dynamodb } from '../src/dynamodb'
import { chat, mail, push, queue, redis, search, sms } from '../src/fakes'
import { describe, expect, test } from '../src/test'
import { clock } from '../src/time'

describe('Wave 3 Stacks Fakes: DynamoDB, Redis, Search, SMS/Push/Chat, Email Linter & Queue DLQ', () => {
  test('simulates DynamoDB single-table PK/SK, GSIs, conditional puts, and queries', () => {
    using ddb = dynamodb.fake()
    ddb.createTable('AppTable', {
      pk: 'PK',
      sk: 'SK',
      gsis: { GSI1: { pk: 'GSI1PK', sk: 'GSI1SK' } },
    })

    ddb.putItem('AppTable', { PK: 'ORG#1', SK: 'USER#1', GSI1PK: 'EMAIL#ada@test', GSI1SK: 'USER#1', name: 'Ada' }, { conditionNotExists: true })
    ddb.putItem('AppTable', { PK: 'ORG#1', SK: 'USER#2', GSI1PK: 'EMAIL#bob@test', GSI1SK: 'USER#2', name: 'Bob' })
    ddb.putItem('AppTable', { PK: 'ORG#1', SK: 'ORDER#9', total: 49 })

    expect(() => ddb.putItem('AppTable', { PK: 'ORG#1', SK: 'USER#1' }, { conditionNotExists: true })).toThrow(/ConditionalCheckFailed/)

    const users = ddb.query<{ name: string }>('AppTable', { pk: 'ORG#1', skBeginsWith: 'USER#' })
    expect(users.map(u => u.name)).toEqual(['Ada', 'Bob'])

    const byEmail = ddb.query<{ name: string }>('AppTable', { pk: 'EMAIL#ada@test', indexName: 'GSI1' })
    expect(byEmail[0].name).toBe('Ada')

    ddb.assertItemExists('AppTable', { PK: 'ORG#1', SK: 'ORDER#9' }).assertItemCount('AppTable', 3)
    ddb.deleteItem('AppTable', { PK: 'ORG#1', SK: 'ORDER#9' })
    ddb.assertItemMissing('AppTable', { PK: 'ORG#1', SK: 'ORDER#9' })
  })

  test('supports FakeRedis TTL synced with clock.travel(), hashes, lists, zsets & PubSub', () => {
    clock.freeze('2026-06-01T12:00:00Z')
    using r = redis.fake()
    r.set('rate:ip1', '1', { exSec: 60 })
    expect(r.incr('rate:ip1')).toBe(2)
    r.assertHas('rate:ip1', '2')

    clock.travel(65).seconds()
    r.assertMissing('rate:ip1')

    r.hset('sess:1', 'role', 'admin')
    expect(r.hget('sess:1', 'role')).toBe('admin')
    r.lpush('jobs', 'a', 'b')
    expect(r.lrange('jobs', 0, -1)).toEqual(['b', 'a'])
    r.zadd('leaders', 100, 'ada')
    r.zadd('leaders', 50, 'bob')
    expect(r.zrange('leaders')).toEqual(['bob', 'ada'])

    const seen: string[] = []
    r.subscribe('events', msg => seen.push(msg))
    r.publish('events', 'invoice.paid')
    expect(seen).toEqual(['invoice.paid'])
  })

  test('supports SMS, Push, Chat, Search, Email Linter & Queue DLQ assertions', () => {
    using s = sms.fake()
    s.send({ to: '+15550100', body: 'Your code is 482910' })
    s.assertSentTo('+15550100', /482910/)

    using p = push.fake()
    p.send({ token: 'apns_tok_1', title: 'New Order', body: 'Order #42 paid', platform: 'apns' })
    p.assertSentTo('apns_tok_1', 'Order #42')

    using c = chat.fake()
    c.send({ channel: '#deploys', text: 'v1.0 deployed!' })
    c.assertPostedTo('#deploys', /deployed/)

    using idx = search.fake()
    idx.index('products', { id: 1, title: 'Mechanical Keyboard', category: 'hardware' })
    idx.index('products', { id: 2, title: 'USB-C Cable', category: 'accessories' })
    idx.assertIndexed('products', 1)
    expect(idx.search('products', 'keyboard', { filter: { category: 'hardware' } })).toHaveLength(1)

    using mailer = mail.fake()
    mailer.send({
      to: 'ada@stacksjs.test',
      subject: 'Welcome Ada',
      html: '<h1>Hello Ada</h1><img src="logo.png" alt="Logo" />',
      text: 'Hello Ada',
    })
    mailer.assertNoUnrenderedVariables().assertAllImagesHaveAlt().assertHasPlainTextAlternative()

    mailer.send({ to: 'bad@test', subject: 'Oops {{ name }}', html: '<img src="x.png" />' })
    expect(() => mailer.assertNoUnrenderedVariables()).toThrow(/\{\{ name \}\}/)
    expect(() => mailer.assertAllImagesHaveAlt()).toThrow(/missing alt/)

    using q = queue.fake()
    q.moveToDeadLetter('ChargeCard', 'Stripe timeout', { orderId: 9 })
    q.assertMovedToDeadLetter('ChargeCard', /timeout/)
  })
})
