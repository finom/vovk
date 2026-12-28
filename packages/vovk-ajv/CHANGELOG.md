# Changelog

All notable changes to `vovk-ajv` are documented here. This file is the canonical record: noteworthy changes only, one short line each, linked to the pull request or commit that made them. Each GitHub Release copies its version's section from this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## 0.3.3 - 2026-12-28

### Fixed

- Where Ajv can't generate code, as under a Content Security Policy without `'unsafe-eval'`, the console gets the one warning only, not Ajv's "Error compiling schema" too ([#211](https://github.com/finom/vovk/pull/211))

## 0.3.2 - 2026-12-28

### Fixed

- Dates, times and emails that Valibot, ArkType and Zod take pass on the client too: a time without seconds or a time zone, a date alone for `date-time`, an email with non-ASCII letters ([#205](https://github.com/finom/vovk/pull/205))
- An `ArrayBuffer` or a typed array as a body is sent, as a `Blob` is ([#205](https://github.com/finom/vovk/pull/205))

## 0.3.1 - 2026-12-27

### Fixed

- `multipleOf` is checked to six decimal places, so 19.99 passes `multipleOf: 0.01` as it does on the server ([#202](https://github.com/finom/vovk/pull/202))

## 0.3.0 - 2026-12-26

### Removed

- **Breaking:** `ajv-errors` and with it the `errorMessage` keyword. It let a key of an `errorMessage` map in a third-party schema run as code ([#198](https://github.com/finom/vovk/pull/198))

### Fixed

- `libs.ajv.options.allErrors: false` works ([#198](https://github.com/finom/vovk/pull/198))
- A schema that refers to itself as a whole (`"$ref": "#"`) is validated on the client; it was skipped with a warning ([#199](https://github.com/finom/vovk/pull/199))

## 0.2.1 - 2026-10-19

### Changed

- Warnings start with `[[v]]` instead of 🐺 ([#68](https://github.com/finom/vovk/pull/68))
- The README shows setup, a failed check and the options ([#70](https://github.com/finom/vovk/pull/70))

### Fixed

- The `uri` format takes what Zod's `z.url()` takes (IRI hosts, non-ASCII paths, spaces), and `duration` takes a fraction of a second, so the client no longer refuses values the server accepts ([#96](https://github.com/finom/vovk/pull/96))

## 0.2.0 - 2026-10-12

### Removed

- `validateOnClient.configure()`: set the Ajv options and the target draft under `libs.ajv` in `vovk.config` ([#44](https://github.com/finom/vovk/pull/44))

### Changed

- Strict mode is off by default, so `example`, `x-*` and other annotations no longer block the request; options still override it ([#40](https://github.com/finom/vovk/pull/40))
- A schema Ajv can't compile skips client-side validation with a warning; the server still validates ([#40](https://github.com/finom/vovk/pull/40))
- The `vovk` peer range is `^4.0.0-0` ([#40](https://github.com/finom/vovk/pull/40), [#56](https://github.com/finom/vovk/pull/56))

### Fixed

- Where Ajv can't generate code, as under a Content Security Policy without `'unsafe-eval'`, client-side validation is skipped with one warning and the server validates; every call with a schema failed with status 0 and sent no request. An Ajv option error still throws ([#51](https://github.com/finom/vovk/pull/51))
- Params and query values are checked as the strings a URL carries, so `z.coerce.number()` fields pass; the check runs on a copy, so what goes out stays as given, also with `useDefaults` ([#44](https://github.com/finom/vovk/pull/44))
- A falsy body, such as `0`, `''`, `false` or `null`, is validated; only `undefined`, no body, is skipped ([#44](https://github.com/finom/vovk/pull/44))
- Patterns are read with the `u` flag, so `\p{...}` patterns such as `z.emoji()` pass, and without it when the `u` flag refuses them, so escapes such as `\-` compile ([#40](https://github.com/finom/vovk/pull/40), [#44](https://github.com/finom/vovk/pull/44))
- OpenAPI 3.0 boolean `exclusiveMinimum` and `exclusiveMaximum` are converted ([#40](https://github.com/finom/vovk/pull/40))
- `FormData` and `URLSearchParams` bodies are validated with type coercion ([#40](https://github.com/finom/vovk/pull/40))
- Validators are cached by schema text as well, so fresh copies of one schema compile once ([#40](https://github.com/finom/vovk/pull/40))
- Formats Ajv doesn't know, such as Zod's `cuid` or `e164`, no longer fail compilation and block the request ([#35](https://github.com/finom/vovk/pull/35))
- An object body sent as form data is validated before the conversion, so numbers and arrays keep their types ([#35](https://github.com/finom/vovk/pull/35))
- Compiled validators are cached per schema instead of rebuilt on every call ([#35](https://github.com/finom/vovk/pull/35))
- The `types` condition comes first in `exports` ([1e7f9f4](https://github.com/finom/vovk/commit/1e7f9f44))
