import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { literalGateCommand, record, temporaryDirectory } from './merge-gate-test-harness'

export function outputsFrom(path: string): Record<string, string> {
  if (!existsSync(path)) return {}
  const outputs: [string, string][] = []
  const lines = readFileSync(path, 'utf8').split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!line) continue
    const header = /^([^=]+)<<(ghadelimiter_[\w-]+)$/.exec(line)
    if (header) {
      const end = lines.indexOf(header[2], i + 1)
      assert.notEqual(end, -1, 'expected a closing GitHub output delimiter')
      outputs.push([header[1], lines.slice(i + 1, end).join('\n')])
      i = end
    } else {
      const split = line.indexOf('=')
      assert.ok(split > 0, 'expected a GitHub output declaration')
      outputs.push([line.slice(0, split), line.slice(split + 1)])
    }
  }
  return Object.fromEntries(outputs)
}

const bunStub = String.raw`#!/usr/bin/env node
const fs = require('node:fs');
fs.appendFileSync(process.env.GUARD_JOURNAL, JSON.stringify({ event: 'guard-child', argv: process.argv.slice(2), reader: process.env.GITHUB_TOKEN }) + '\n');
const { stdout, stderr, exit, signal, linger } = JSON.parse(fs.readFileSync(process.env.CHILD_FILE, 'utf8'));
try {
  if (stdout) fs.writeFileSync(1, stdout);
  if (stderr) fs.writeFileSync(2, stderr);
} catch (error) {
  // spawnSync closes the pipes on overflow. Do not add an accidental stub stack
  // trace to the diagnostic bytes this fixture was asked to emit.
  if (error.code !== 'EPIPE') throw error;
}
if (signal) process.kill(process.pid, signal);
else if (exit !== undefined) process.exit(exit);
// Keep overflow fixtures alive until spawnSync kills the child. Without this,
// a successful natural exit can race the buffer error and leave status === 0.
else if (linger) setTimeout(() => {}, 1000);
`

// Install only in the wrapper's Node process tree, not in the test runner.
// Delegate the actual write so job routing still consumes the real output file.
const outputAudit = String.raw`
const fs = require('node:fs');
const { resolve } = require('node:path');
const { fileURLToPath } = require('node:url');
const output = process.env.GITHUB_OUTPUT;
const journal = process.env.GUARD_JOURNAL;
const append = fs.appendFileSync;

function isOutput(target) {
  if (typeof target === 'number') {
    try {
      const file = fs.statSync(output);
      const fd = fs.fstatSync(target);
      return file.dev === fd.dev && file.ino === fd.ino;
    } catch {
      return false;
    }
  }
  if (target instanceof URL) target = fileURLToPath(target);
  if (Buffer.isBuffer(target)) target = target.toString();
  return typeof target === 'string' && resolve(target) === output;
}

function bytes(data, encoding) {
  if (typeof data === 'string') return Buffer.from(data, encoding);
  return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
}

let nested = false;
function intercept(owner, name, payload, fileHandle = false) {
  const original = owner[name];
  owner[name] = function (...args) {
    if (nested || !isOutput(fileHandle ? this.fd : args[0])) {
      return Reflect.apply(original, this, args);
    }
    const bytesBase64 = payload(...(fileHandle ? args : args.slice(1))).toString('base64');
    append(journal, JSON.stringify({ event: 'guard-output-write', bytesBase64 }) + '\n');
    nested = true;
    try {
      return Reflect.apply(original, this, args);
    } finally {
      nested = false;
    }
  };
}

const whole = (data, options) => bytes(data, typeof options === 'string' ? options : options?.encoding);
const slice = (data, offset, length) => {
  if (typeof data === 'string') return bytes(data, typeof length === 'string' ? length : undefined);
  if (offset && typeof offset === 'object') ({ offset, length } = offset);
  const start = typeof offset === 'number' ? offset : 0;
  return bytes(data).subarray(start, typeof length === 'number' ? start + length : undefined);
};
const vector = (buffers) => Buffer.concat(buffers.map((buffer) => bytes(buffer)));

for (const name of ['appendFile', 'writeFile']) {
  intercept(fs, name, whole);
  intercept(fs, name + 'Sync', whole);
  intercept(fs.promises, name, whole);
}
for (const suffix of ['', 'Sync']) {
  intercept(fs, 'write' + suffix, slice);
  intercept(fs, 'writev' + suffix, vector);
}
const open = fs.promises.open;
fs.promises.open = async function (...args) {
  const file = await Reflect.apply(open, this, args);
  if (isOutput(file.fd)) {
    intercept(file, 'appendFile', whole, true);
    intercept(file, 'writeFile', whole, true);
    intercept(file, 'write', slice, true);
    intercept(file, 'writev', vector, true);
  }
  return file;
};
require('node:module').syncBuiltinESMExports();
`

type GuardJournalEntry =
  | { event: 'guard-child'; argv: string[]; reader?: string }
  | { event: 'guard-output-write'; bytesBase64: string }

type Child = { stdout?: string; stderr?: string; exit?: number; signal?: string; linger?: boolean }

function diagnosticTrace(stderr: string) {
  // Keep the failure class, not the engine-specific source excerpt or stack.
  if (/(?:^|\n)(?:SyntaxError|(?:Error: )?Invalid guard result)/.test(stderr))
    return stderr.includes('Invalid guard result') ? 'Invalid guard result' : 'SyntaxError'
  if (stderr.length <= 1024) return stderr
  return {
    prefix: stderr.slice(0, 64),
    bytes: Buffer.byteLength(stderr),
    sha256: new Bun.CryptoHasher('sha256').update(stderr).digest('hex'),
  }
}

export function runGuard(
  script: string,
  cwd: string,
  repo: string,
  snapshot: string,
  child: Child,
  credential?: string,
) {
  const dir = temporaryDirectory('kit-deps-guard-')
  try {
    const executable = join(dir.path, 'bun')
    const journalFile = join(dir.path, 'journal')
    const outputFile = join(dir.path, 'output')
    const childFile = join(dir.path, 'child')
    const preloadFile = join(dir.path, 'output-audit.cjs')
    writeFileSync(executable, bunStub, { mode: 0o700 })
    writeFileSync(childFile, JSON.stringify(child))
    writeFileSync(preloadFile, outputAudit)
    const literal = literalGateCommand(script)
    if (literal) assert.equal(literal.command, 'deps-evaluate')
    const argvToRun = literal ? [process.execPath, ...literal.argv] : ['bash', '-e', '-c', script]
    const result = Bun.spawnSync(argvToRun, {
      cwd,
      env: {
        PATH: `${dir.path}${delimiter}${process.env.PATH ?? ''}`,
        ...(literal
          ? { BUN_OPTIONS: `--preload=${preloadFile}` }
          : { NODE_OPTIONS: `--require ${JSON.stringify(preloadFile)}` }),
        GITHUB_OUTPUT: outputFile,
        REPO: repo,
        GITHUB_TOKEN: credential,
        SNAPSHOT: snapshot,
        GUARD_JOURNAL: journalFile,
        CHILD_FILE: childFile,
      },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const outputs = outputsFrom(outputFile)
    const outputBytes = existsSync(outputFile) ? readFileSync(outputFile).toString('base64') : null
    const journal = existsSync(journalFile)
      ? readFileSync(journalFile, 'utf8')
          .trimEnd()
          .split('\n')
          .map((line) => JSON.parse(line) as GuardJournalEntry)
      : []
    const invocations = journal.filter((entry) => entry.event === 'guard-child')
    assert.equal(invocations.length, 1, 'the guard must invoke its Bun child exactly once')
    assert.equal(invocations[0].reader, credential, 'guard child must inherit the read credential')
    const argv = invocations[0]?.argv
    if (literal) assert.equal(argv[2], '--no-install', 'the shipped Bun guard forbids auto-install')
    // Runtime policy is checked above; compare the actual guard script/arguments
    // and its I/O without treating that Bun-only launch flag as a decision.
    const comparableArgv = literal ? [...argv.slice(0, 2), ...argv.slice(3)] : argv
    for (const { event, ...fields } of journal)
      record(event, event === 'guard-child' ? { ...fields, argv: comparableArgv } : fields)
    record('guard-output-file', { bytesBase64: outputBytes })
    const stderr = result.stderr.toString()
    // Keep large diagnostic streams comparable without bloating the trace.
    record('process', {
      argv: comparableArgv,
      exitCode: result.exitCode,
      signal: result.signalCode,
      stdout: result.stdout.toString(),
      stderr: diagnosticTrace(stderr),
    })
    return { outputs, argv, journal, outputBytes, exitCode: result.exitCode, stderr }
  } finally {
    dir.dispose()
  }
}

export function assertGuardJournalIsolation() {
  const script = String.raw`node -e '
    const fs = require("node:fs");
    const output = process.env.GITHUB_OUTPUT;
    fs.writeFileSync(output + ".unrelated", "ignored\n");
    fs.appendFileSync(output, "result=transient\n");
    require("node:child_process").spawnSync("bun", ["guard", "once"]);
    fs.writeFileSync(output, Buffer.from("result=final\n"));
  '`
  const result = runGuard(script, tmpdir(), 'kit/fixture', '{}', {})
  assert.equal(result.exitCode, 0)
  assert.deepEqual(result.outputs, { result: 'final' })
  assert.deepEqual(result.argv, ['guard', 'once'])
  assert.deepEqual(result.journal, [
    {
      event: 'guard-output-write',
      bytesBase64: Buffer.from('result=transient\n').toString('base64'),
    },
    { event: 'guard-child', argv: ['guard', 'once'] },
    { event: 'guard-output-write', bytesBase64: Buffer.from('result=final\n').toString('base64') },
  ])

  const next = runGuard('bun next', tmpdir(), 'kit/fixture', '{}', {})
  assert.deepEqual(next.outputs, {})
  assert.deepEqual(next.journal, [{ event: 'guard-child', argv: ['next'] }])
  assert.throws(
    () => runGuard('bun one; bun two', tmpdir(), 'kit/fixture', '{}', {}),
    /must invoke its Bun child exactly once/,
  )
}
