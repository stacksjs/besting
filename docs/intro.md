<p align="center"><img src="https://github.com/stacksjs/besting/blob/main/.github/art/cover.jpg?raw=true" alt="Social Card of this repo"></p>

# Besting

Besting is a fluent, Pest + Playwright + Laravel-inspired testing framework built natively for **Bun** — covering **JavaScript**, **TypeScript**, **STX**, **Craft**, and **Stacks**.

## Quick Install

```bash
bun add -d besting
bunx besting init
bunx besting doctor
bunx besting test
```

## What's Included

- **Core DSL & Assertions (`besting`)**: Fluent `test` modifiers, typed fixtures (`test.extend`), datasets (`.with`), `cartesian()`, 55+ chainable matchers (`.and`, `.not`, `expect.soft`, `expect.poll`, Standard Schema `toMatchSchema`), and compile-time `expectTypeOf<T>()`.
- **Full-Stack Primitives**: `besting/http`, `besting/db`, `besting/auth`, `besting/fakes`, `besting/time`, `besting/faults`, `besting/command`, `besting/isolated`, `besting/arch`, `besting/prop`, `besting/bench`, `besting/a11y`, `besting/snapshots`, and `besting/stress`.
- **Browser & Virtual DOM**: `besting/browser` (CDP + Playwright-style locators + `Fetch` route interception + WCAG a11y + visual snapshots) and `besting/dom` (`VirtualPage` + `very-happy-dom` + STX shims).
- **Ecosystem Suites**: `besting/stx`, `besting/craft`, and `besting/stacks`.

## Community

- [Discussions on GitHub](https://github.com/stacksjs/stacks/discussions)
- [Join the Stacks Discord Server](https://stacksjs.com/discord)

## License

The MIT License (MIT). Please see [LICENSE.md](https://github.com/stacksjs/besting/blob/main/LICENSE.md) for more information.
