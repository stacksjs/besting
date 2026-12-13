/**
 * Zero-Dependency Seeded Test Data Generator (`besting/faker`)
 *
 * Deterministic fake data generators with valid Luhn test credit cards,
 * ULIDs, UUIDs, addresses, phone numbers, currencies, IPs, semver, and dates.
 */
import { createSeededRandom } from './faults'

const FIRST_NAMES = ['Ada', 'Linus', 'Grace', 'Ken', 'Margaret', 'Dennis', 'Alan', 'Barbara', 'Chris', 'Taylor', 'Elena', 'Marcus']
const LAST_NAMES = ['Lovelace', 'Torvalds', 'Hopper', 'Thompson', 'Hamilton', 'Ritchie', 'Turing', 'Liskov', 'Breuer', 'Otwell', 'Vance', 'Chen']
const CITIES = ['San Francisco', 'Austin', 'Seattle', 'New York', 'London', 'Berlin', 'Tokyo', 'Toronto', 'Amsterdam', 'Sydney']
const STREETS = ['Oak Ave', 'Market St', 'Cedar Ln', 'Pine Blvd', 'Maple Dr', 'Harbor Way', 'Summit Rd', 'Mission St']
const COUNTRIES = ['US', 'CA', 'GB', 'DE', 'FR', 'JP', 'AU', 'NL']
const CURRENCIES = ['USD', 'EUR', 'GBP', 'CAD', 'AUD', 'JPY']
const WORDS = ['alpha', 'bravo', 'craft', 'stacks', 'signal', 'native', 'swift', 'stream', 'pulse', 'vector', 'pixel', 'orbit', 'beacon', 'forge', 'spark', 'prism']
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

export interface SeededFaker {
  readonly seed: number
  int: (min?: number, max?: number) => number
  float: (min?: number, max?: number, decimals?: number) => number
  boolean: (probability?: number) => boolean
  pick: <T>(items: readonly T[]) => T
  shuffle: <T>(items: readonly T[]) => T[]
  firstName: () => string
  lastName: () => string
  name: () => string
  username: () => string
  email: (domain?: string) => string
  slug: (words?: number) => string
  word: () => string
  sentence: (words?: number) => string
  paragraph: (sentences?: number) => string
  uuid: () => string
  ulid: () => string
  phone: () => string
  streetAddress: () => string
  city: () => string
  country: () => string
  currency: () => string
  amount: (min?: number, max?: number) => number
  ipv4: () => string
  url: (protocol?: 'https' | 'http') => string
  semver: () => string
  creditCard: (prefix?: string) => string
  dateBetween: (from: Date | string, to: Date | string) => Date
}

function luhnCheckDigit(partialDigits: string): number {
  let sum = 0
  let doubleNext = true
  for (let i = partialDigits.length - 1; i >= 0; i--) {
    let d = Number(partialDigits[i])
    if (doubleNext) {
      d *= 2
      if (d > 9)
        d -= 9
    }
    sum += d
    doubleNext = !doubleNext
  }
  return (10 - (sum % 10)) % 10
}

export function createFaker(seed: number = 42): SeededFaker {
  const rand = createSeededRandom(seed)
  let seq = 1

  const int = (min: number = 0, max: number = 1000): number =>
    Math.floor(rand() * (max - min + 1)) + min

  const float = (min: number = 0, max: number = 1000, decimals: number = 2): number =>
    Number((rand() * (max - min) + min).toFixed(decimals))

  const boolean = (probability: number = 0.5): boolean => rand() < probability

  const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)]

  const shuffle = <T>(items: readonly T[]): T[] => {
    const out = [...items]
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1))
      const tmp = out[i]
      out[i] = out[j]
      out[j] = tmp
    }
    return out
  }

  const firstName = (): string => pick(FIRST_NAMES)
  const lastName = (): string => pick(LAST_NAMES)
  const name = (): string => `${firstName()} ${lastName()}`
  const username = (): string => `${firstName().toLowerCase()}_${lastName().toLowerCase()}${seq++}`
  const email = (domain: string = 'stacksjs.test'): string => `${username().replace('_', '.')}@${domain}`
  const word = (): string => pick(WORDS)
  const slug = (words: number = 3): string => Array.from({ length: words }, () => word()).join('-')
  const sentence = (words: number = 7): string => {
    const list = Array.from({ length: words }, () => word())
    return `${list[0][0].toUpperCase()}${list[0].slice(1)} ${list.slice(1).join(' ')}.`
  }
  const paragraph = (sentences: number = 3): string =>
    Array.from({ length: sentences }, () => sentence()).join(' ')

  const uuid = (): string => {
    const hex = (n: number): string => {
      let s = ''
      for (let i = 0; i < n; i++)
        s += Math.floor(rand() * 16).toString(16)
      return s
    }
    return `${hex(8)}-${hex(4)}-4${hex(3)}-a${hex(3)}-${hex(12)}`
  }

  const ulid = (): string => {
    let out = ''
    for (let i = 0; i < 26; i++)
      out += CROCKFORD[Math.floor(rand() * CROCKFORD.length)]
    return out
  }

  const phone = (): string => `+1-${int(200, 999)}-${int(200, 999)}-${String(int(0, 9999)).padStart(4, '0')}`
  const streetAddress = (): string => `${int(100, 9999)} ${pick(STREETS)}`
  const city = (): string => pick(CITIES)
  const country = (): string => pick(COUNTRIES)
  const currency = (): string => pick(CURRENCIES)
  const amount = (min: number = 1, max: number = 500): number => float(min, max, 2)
  const ipv4 = (): string => `${int(10, 223)}.${int(0, 255)}.${int(0, 255)}.${int(1, 254)}`
  const url = (protocol: 'https' | 'http' = 'https'): string => `${protocol}://${word()}.stacksjs.test/${slug(2)}`
  const semver = (): string => `${int(0, 5)}.${int(0, 20)}.${int(0, 50)}`

  const creditCard = (prefix: string = '4242'): string => {
    let digits = prefix.replace(/\D/g, '')
    while (digits.length < 15)
      digits += String(int(0, 9))
    digits = digits.slice(0, 15)
    return `${digits}${luhnCheckDigit(digits)}`
  }

  const dateBetween = (from: Date | string, to: Date | string): Date => {
    const startMs = new Date(from).getTime()
    const endMs = new Date(to).getTime()
    return new Date(startMs + Math.floor(rand() * Math.max(1, endMs - startMs)))
  }

  return {
    seed,
    int,
    float,
    boolean,
    pick,
    shuffle,
    firstName,
    lastName,
    name,
    username,
    email,
    slug,
    word,
    sentence,
    paragraph,
    uuid,
    ulid,
    phone,
    streetAddress,
    city,
    country,
    currency,
    amount,
    ipv4,
    url,
    semver,
    creditCard,
    dateBetween,
  }
}

export const faker: (seed?: number) => SeededFaker = createFaker
