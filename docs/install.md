# Installation

Install `besting` as a dev dependency using Bun:

```bash
bun add -d besting
```

Initialize a typed configuration file (`besting.config.ts`):

```bash
bunx besting init
```

Verify your local environment (Bun, Chrome/Chromium, stx, Craft, Stacks):

```bash
bunx besting doctor
```

If you want real headless Chromium for CDP browser tests and Chrome is not installed yet:

```bash
bunx besting setup-browser --download
```

> Virtual DOM testing (`besting/dom`) and `stx` component mounting (`besting/stx`) require zero browser downloads.
