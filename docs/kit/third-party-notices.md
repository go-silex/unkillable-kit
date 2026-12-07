# Third-party source notices

Kit-owned code is under the [MIT License](licenses/MIT.txt). Third-party source below retains its own licenses and copyright notices; preserve them when redistributing. These notices do not replace dependency licenses.

## Product dependencies under EPL-2.0

The [dependency policy](../../.license-policy.json) permits EPL-2.0, including an
`EPL-2.0 OR GPL-3.0-or-later` dependency used under EPL-2.0. Products distributing
EPL-covered code, including in client bundles, must preserve existing notices, make
the corresponding source available even when unmodified, and tell recipients how
to obtain it. The source, including distributed modifications, remains under EPL-2.0:
include the license text with it and verify it matches the distributed code. See
[EPL-2.0 §§3.1–3.3](https://www.eclipse.org/legal/epl/epl-v20.html#3-requirements).

## shadcn UI

The Base Nova primitives in `packages/ui/src/components/ui/` and sidebar-07-derived components,
including `packages/ui/src/components/nav-user.tsx`, adapt [shadcn/ui](https://github.com/shadcn-ui/ui) source.
The upstream license is MIT; snapshots: [Base Nova](https://github.com/shadcn-ui/ui/blob/3cdaa6eb2f0da27aca8598cb752c32d840e06940/LICENSE.md)
and [sidebar-07](https://github.com/shadcn-ui/ui/blob/cb2bcd88d93b2f9bddb030e9136f1f8773e7eac4/LICENSE.md).
These document notices, not registry response pins. The Kit adapts imports, styling and behavior.

```text
MIT License

Copyright (c) 2023 shadcn

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Dependency license checker

`scripts/kit/licenseChecker.ts` adapts `tools/licenseChecker.ts` from `roxabi-boilerplate`:
[MIT-licensed source](https://github.com/Roxabi/roxabi-boilerplate/blob/caa64a8ace084fb9c456cbf92e14bb85a7c7c497/tools/licenseChecker.ts)
and [license notice](https://github.com/Roxabi/roxabi-boilerplate/blob/caa64a8ace084fb9c456cbf92e14bb85a7c7c497/LICENSE).
This attributes upstream portions, not subsequent Kit changes.

```text
MIT License

Copyright (c) 2025 Roxabi SAS, Mickael Bouly

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Generated Worker runtime declarations

Generated `apps/*/src/worker-configuration.d.ts` declarations retain these upstream notices:

```text
Copyright (c) Cloudflare. All rights reserved.
Copyright (c) Microsoft Corporation. All rights reserved.
```

The declarations identify Apache License 2.0; a [copy](licenses/Apache-2.0.txt) is included.
Preserve the additional notices and disclaimers in the generated files.
