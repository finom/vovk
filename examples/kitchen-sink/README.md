<p align="center">
  <a href="https://vovk.dev">
    <picture>
      <source width="300" media="(prefers-color-scheme: dark)" srcset="https://vovk.dev/vovk-logo-white.svg">
      <source width="300" media="(prefers-color-scheme: light)" srcset="https://vovk.dev/vovk-logo.svg">
      <img width="300" alt="vovk" src="https://vovk.dev/vovk-logo-auto.svg">
    </picture>
  </a>
  <br>
  <strong>Back-end Framework for Next.js App Router</strong>
  <br />
  <em>One codebase → type-safe clients, OpenAPI, and AI tools</em>
  <br />
  <a href="https://vovk.dev/">Documentation</a>
  &nbsp;&nbsp;
  <a href="https://vovk.dev/quick-install">Quick Start</a>
  &nbsp;&nbsp;
  <a href="https://vovk.dev/performance">Performance</a>
</p>

---

## vovk-examples [![npm version](https://badge.fury.io/js/vovk-examples.svg)](https://www.npmjs.com/package/vovk-examples)

Source code for random examples and proofs of concepts located at [examples.vovk.dev](https://examples.vovk.dev/).

The [vovk-examples NPM package](https://www.npmjs.com/package/vovk-examples) is built and published with `npm run patch` (or `minor`, `BREAKING-major`): it checks for a clean working tree, runs the lint, bumps the version, builds the package with `vovk bundle`, publishes `./dist`, then commits, tags `vovk-examples-v<version>` and pushes.

```sh
npm install vovk-examples
```

Some of the examples are used at [vovk.dev](https://vovk.dev/) to demonstrate various features of Vovk.ts framework.
