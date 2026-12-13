/**
 * Compile-Time TypeScript Type Assertions (`expectTypeOf`)
 *
 * Zero-dependency, zero-runtime-overhead type assertions checked directly by `tsc`.
 */

type Equal<X, Y> =
  (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2)
    ? true
    : false

type Not<T extends boolean> = T extends true ? false : true

type Check<Cond extends boolean, Inverted extends boolean> =
  (Inverted extends true ? Not<Cond> : Cond) extends true ? [] : [never]

type IsAny<T> = 0 extends (1 & T) ? true : false
type IsNever<T> = [T] extends [never] ? true : false
type IsNullable<T> = null extends T ? true : undefined extends T ? true : false

export interface TypeAssertion<Actual, Inverted extends boolean = false> {
  not: TypeAssertion<Actual, Not<Inverted>>
  toEqualTypeOf: <Expected>(...args: Check<Equal<Actual, Expected>, Inverted>) => void
  toExtend: <Expected>(...args: Check<Actual extends Expected ? true : false, Inverted>) => void
  toMatchObjectType: <Expected extends Record<string, unknown>>(...args: Check<Actual extends Expected ? true : false, Inverted>) => void
  toBeAny: (...args: Check<IsAny<Actual>, Inverted>) => void
  toBeUnknown: (...args: Check<Equal<Actual, unknown>, Inverted>) => void
  toBeNever: (...args: Check<IsNever<Actual>, Inverted>) => void
  toBeString: (...args: Check<Equal<Actual, string>, Inverted>) => void
  toBeNumber: (...args: Check<Equal<Actual, number>, Inverted>) => void
  toBeBoolean: (...args: Check<Equal<Actual, boolean>, Inverted>) => void
  toBeNull: (...args: Check<Equal<Actual, null>, Inverted>) => void
  toBeUndefined: (...args: Check<Equal<Actual, undefined>, Inverted>) => void
  toBeVoid: (...args: Check<Equal<Actual, void>, Inverted>) => void
  toBeFunction: (...args: Check<Actual extends (...args: any[]) => any ? true : false, Inverted>) => void
  toBeArray: (...args: Check<Actual extends readonly any[] ? true : false, Inverted>) => void
  toBeNullable: (...args: Check<IsNullable<Actual>, Inverted>) => void
  toHaveProperty: <K extends PropertyKey>(key: K) => TypeAssertion<K extends keyof Actual ? Actual[K] : never, Inverted>
  returns: Actual extends (...args: any[]) => infer R ? TypeAssertion<R, Inverted> : TypeAssertion<never, Inverted>
  parameters: Actual extends (...args: infer P) => any ? TypeAssertion<P, Inverted> : TypeAssertion<never, Inverted>
  resolves: TypeAssertion<Awaited<Actual>, Inverted>
  items: Actual extends readonly (infer U)[] ? TypeAssertion<U, Inverted> : TypeAssertion<never, Inverted>
}

function createTypeAssertion(): any {
  const noop = (): void => {}
  const assertion: any = {
    toEqualTypeOf: noop,
    toExtend: noop,
    toMatchObjectType: noop,
    toBeAny: noop,
    toBeUnknown: noop,
    toBeNever: noop,
    toBeString: noop,
    toBeNumber: noop,
    toBeBoolean: noop,
    toBeNull: noop,
    toBeUndefined: noop,
    toBeVoid: noop,
    toBeFunction: noop,
    toBeArray: noop,
    toBeNullable: noop,
    toHaveProperty: () => createTypeAssertion(),
  }

  Object.defineProperty(assertion, 'not', { get: () => createTypeAssertion() })
  Object.defineProperty(assertion, 'returns', { get: () => createTypeAssertion() })
  Object.defineProperty(assertion, 'parameters', { get: () => createTypeAssertion() })
  Object.defineProperty(assertion, 'resolves', { get: () => createTypeAssertion() })
  Object.defineProperty(assertion, 'items', { get: () => createTypeAssertion() })

  return assertion
}

/**
 * Make compile-time TypeScript assertions on values or explicit type parameters.
 */
// eslint-disable-next-line pickier/no-unused-vars
export function expectTypeOf<Actual = unknown>(actual?: Actual): TypeAssertion<Actual> {
  return createTypeAssertion() as TypeAssertion<Actual>
}
