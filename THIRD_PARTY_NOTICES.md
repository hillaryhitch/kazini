# Third-party notices

Kazini runs third-party agent harnesses as separate processes. They are installed in the runtime image, not bundled into
Kazini's own code. Kazini is independent of these projects; their names are used only to say what is installed. No endorsement by,
or affiliation with, any of the copyright holders is stated or implied.

## Freehand (used as the "Handsfree" harness)

- Project: Freehand, package `freehand-ai`, pinned to version 0.1.3 and the commit set in `infra/docker/node-service.Dockerfile`
  (`FREEHAND_COMMIT`).
- Source: https://github.com/microsoft/FreeHand
- Licence: MIT

```
MIT License

Copyright (c) Microsoft Corporation.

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

## OpenCode (the "OpenCode" harness)

- Package `opencode-ai`, version pinned in the Dockerfile (`OPENCODE_VERSION`). Licensed under its own licence (MIT); see the
  package's LICENSE in the installed image.
