# Usage

Besting can be used both as a test library inside `bun test` and via the `besting` CLI.

## Library

```ts
import { expect, test } from 'besting'
import { http } from 'besting/http'

test('fluent assertions and HTTP testing', async () => {
  expect('hello-world')
    .toBeString()
    .and.toBeSlug()
    .and.toStartWith('hello')

  const res = await http(() => Response.json({ ok: true })).get('/health')
  res.assertOk().assertJsonPath('ok', true)
})
```

## CLI

```bash
besting                                 # Run tests
besting test --changed                  # Import-graph affected tests only
besting test --isolated --workers 2     # Isolated per-file processes
besting test --shard 1/4                # Duration-balanced CI sharding
besting test --reporter html            # Self-contained HTML report
besting mutate --changed --min-score 80 # Built-in mutation testing
besting ui                              # Live Web Test Runner UI
besting types                           # Compile-time type tests
besting stress http://127.0.0.1:3000    # HTTP load test
```
