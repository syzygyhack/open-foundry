/**
 * Compiles the Go module to dist/rules.wasm.
 *
 * The Go version is the `toolchain` of go.mod, whichever `go` is installed, so that
 * every build has the same standard library. Where there is no Go, as in the Node stage
 * of an image, RULES_WASM names a file that was built elsewhere with the same command.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const output = `${here}dist/rules.wasm`;
/** In pages of 64 KiB: 128 MiB. Go declares no limit, and Node cannot set one from outside. */
const MAX_PAGES = 2048;

mkdirSync(`${here}dist`, { recursive: true });
let built = process.env.RULES_WASM;
if (!built) {
  const toolchain = /^toolchain (go[\d.]+)$/m.exec(readFileSync(`${here}go.mod`, 'utf8'))?.[1];
  if (!toolchain) throw new Error('go.mod names no toolchain');
  built = output;
  try {
    execFileSync('go', ['build', '-buildmode=c-shared', '-trimpath', '-buildvcs=false', '-ldflags=-s', '-o', output, './wasm'], {
      cwd: here, stdio: 'inherit', env: { ...process.env, GOTOOLCHAIN: toolchain, GOOS: 'wasip1', GOARCH: 'wasm', GOFLAGS: '' },
    });
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    console.error('Building the rule evaluator needs Go (https://go.dev/dl/). Any version from 1.21 on fetches the right one.');
    process.exit(1);
  }
}
writeFileSync(output, limitMemory(readFileSync(built)));

/** Sets the maximum of the module's one memory. */
function limitMemory(wasm) {
  const size = (at) => {
    let value = 0;
    for (let shift = 0, next = at; ; shift += 7) {
      const byte = wasm[next++];
      if (byte === undefined || shift > 28) throw new Error('the module is damaged');
      value += (byte & 127) * 2 ** shift;
      if (byte < 128) return { value, next };
    }
  };
  const encode = (value) => {
    const bytes = [];
    for (; value > 127; value = Math.floor(value / 128)) bytes.push((value % 128) | 128);
    return Buffer.from([...bytes, value]);
  };
  for (let at = 8; at < wasm.length;) {
    const { value: length, next: start } = size(at + 1);
    if (start + length > wasm.length) throw new Error('the module is damaged');
    if (wasm[at] === 5) {
      const count = size(start);
      const initial = size(count.next + 1);
      if (count.value !== 1 || wasm[count.next] > 1) throw new Error('expected one memory of the usual kind');
      if (initial.value > MAX_PAGES) throw new Error(`the module starts with ${initial.value} pages of memory`);
      const section = Buffer.concat([Buffer.from([1, 1]), encode(initial.value), encode(MAX_PAGES)]);
      return Buffer.concat([wasm.subarray(0, at + 1), encode(section.length), section, wasm.subarray(start + length)]);
    }
    at = start + length;
  }
  throw new Error('the module has no memory');
}
