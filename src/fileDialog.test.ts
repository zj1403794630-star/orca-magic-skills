// Worker tests for the native path pickers. The PowerShell spawn is mocked so no real dialog
// ever opens during tests.
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { base64ToBytes } from './core/base64'
import { buildDialogScript, type SpawnFn } from './core/fileDialog'
import * as worker from './worker'

type FakeStream = {
  setEncoding: (encoding: 'utf8') => void
  on: (event: 'data', listener: (chunk: string) => void) => FakeStream
  emit: (chunk: string) => void
}

type FakeChild = {
  stdout: FakeStream
  stderr: FakeStream
  on: (event: string, listener: (...args: unknown[]) => void) => FakeChild
  kill: (signal?: string) => boolean
  killed: boolean
  emitError: (error: Error) => void
  emitClose: (code: number | null) => void
}

function createFakeStream(): FakeStream {
  let listener: ((chunk: string) => void) | null = null
  const stream: FakeStream = {
    setEncoding: () => undefined,
    on: (_event, callback) => {
      listener = callback
      return stream
    },
    emit: (chunk) => {
      listener?.(chunk)
    }
  }
  return stream
}

function createFakeChild(): FakeChild {
  const listeners = new Map<string, ((...args: unknown[]) => void)[]>()
  const child: FakeChild = {
    stdout: createFakeStream(),
    stderr: createFakeStream(),
    on: (event, callback) => {
      const list = listeners.get(event) ?? []
      list.push(callback)
      listeners.set(event, list)
      return child
    },
    kill: () => {
      child.killed = true
      return true
    },
    killed: false,
    emitError: (error) => {
      for (const callback of listeners.get('error') ?? []) callback(error)
    },
    emitClose: (code) => {
      for (const callback of listeners.get('close') ?? []) callback(code)
    }
  }
  return child
}

function createFakeSpawn() {
  const calls: { command: string; args: readonly string[]; options?: SpawnOptions }[] = []
  const children: FakeChild[] = []
  const spawn: SpawnFn = (command, args, options) => {
    calls.push({ command, args, options })
    const child = createFakeChild()
    children.push(child)
    return child as unknown as ChildProcess
  }
  return { spawn, calls, children }
}

async function waitFor(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (condition()) return
    await new Promise<void>((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('waitFor timed out')
}

function decodeEncodedCommand(args: readonly string[]): string {
  const index = args.indexOf('-EncodedCommand')
  assert.ok(index >= 0 && index + 1 < args.length)
  const bytes = base64ToBytes(args[index + 1])
  let script = ''
  for (let i = 0; i + 1 < bytes.length; i += 2) {
    script += String.fromCharCode(bytes[i] | (bytes[i + 1] << 8))
  }
  return script
}

test('worker import.pickFolder returns the chosen path and embeds options safely', async () => {
  const fake = createFakeSpawn()
  worker.setFileDialogDepsForTests({ platform: 'win32', spawn: fake.spawn, timeoutMs: 2000 })
  const host = mockHost()
  const instance = await mountWorker(worker, { host })
  try {
    const title = "选择'; Write-Host pwned; '\" 文件夹"
    const pending = instance.request('import.pickFolder', {
      title,
      defaultPath: "C:\\Skills\\it's"
    })
    await waitFor(() => fake.children.length === 1)
    fake.children[0].stdout.emit('C:\\Skills\\我的技能\r\n')
    fake.children[0].emitClose(0)
    const result = await pending
    assert.deepEqual(result, { path: 'C:\\Skills\\我的技能' })

    assert.equal(fake.calls.length, 1)
    assert.equal(fake.calls[0].command, 'powershell.exe')
    const args = fake.calls[0].args
    assert.ok(args.includes('-STA'))
    assert.ok(args.includes('-NoProfile'))
    assert.ok(args.includes('-NonInteractive'))
    assert.ok(args.includes('-EncodedCommand'))
    assert.equal(fake.calls[0].options?.windowsHide, true)
    const script = decodeEncodedCommand(args)
    assert.match(script, /FolderBrowserDialog/)
    assert.match(script, /TopMost = \$true/)
    assert.match(script, /ShowDialog\(\$owner\)/)
    assert.match(script, /FromBase64String/)
    assert.equal(script.includes('Write-Host pwned'), false)
    assert.equal(script.includes("it's"), false)
  } finally {
    worker.setFileDialogDepsForTests(null)
    await instance.deactivate()
  }
})

test('worker import.pickFolder returns an empty path when cancelled', async () => {
  const fake = createFakeSpawn()
  worker.setFileDialogDepsForTests({ platform: 'win32', spawn: fake.spawn, timeoutMs: 2000 })
  const host = mockHost()
  const instance = await mountWorker(worker, { host })
  try {
    const pending = instance.request('import.pickFolder', {})
    await waitFor(() => fake.children.length === 1)
    fake.children[0].emitClose(0)
    assert.deepEqual(await pending, { path: '' })
  } finally {
    worker.setFileDialogDepsForTests(null)
    await instance.deactivate()
  }
})

test('worker import.pickZip uses OpenFileDialog and returns the selected archive', async () => {
  const fake = createFakeSpawn()
  worker.setFileDialogDepsForTests({ platform: 'win32', spawn: fake.spawn, timeoutMs: 2000 })
  const host = mockHost()
  const instance = await mountWorker(worker, { host })
  try {
    const pending = instance.request('import.pickZip', { title: '选择 ZIP' })
    await waitFor(() => fake.children.length === 1)
    fake.children[0].stdout.emit('D:\\incoming\\demo-skill.zip')
    fake.children[0].emitClose(0)
    assert.deepEqual(await pending, { path: 'D:\\incoming\\demo-skill.zip' })
    const script = decodeEncodedCommand(fake.calls[0].args)
    assert.match(script, /OpenFileDialog/)
    assert.match(script, /\*\.zip/)
  } finally {
    worker.setFileDialogDepsForTests(null)
    await instance.deactivate()
  }
})

test('worker import.pickFolder times out, kills the dialog process and keeps other requests responsive', async () => {
  const fake = createFakeSpawn()
  worker.setFileDialogDepsForTests({ platform: 'win32', spawn: fake.spawn, timeoutMs: 150 })
  const host = mockHost()
  const instance = await mountWorker(worker, { host })
  try {
    const pending = instance.request('import.pickFolder', {})
    await waitFor(() => fake.children.length === 1)
    // A second request can start while the first dialog is still waiting (spawn is not blocking).
    const second = instance.request('import.pickFolder', {})
    await waitFor(() => fake.children.length === 2)
    fake.children[1].emitClose(0)
    assert.deepEqual(await second, { path: '' })

    await assert.rejects(pending, (error: unknown) => {
      const typed = error as { code?: string; message?: string }
      return typed.code === 'timeout' && /超时/.test(typed.message ?? '')
    })
    assert.equal(fake.children[0].killed, true)
  } finally {
    worker.setFileDialogDepsForTests(null)
    await instance.deactivate()
  }
})

test('worker pickers report clear errors off Windows and on spawn/exit failures', async () => {
  const fake = createFakeSpawn()
  worker.setFileDialogDepsForTests({ platform: 'darwin', spawn: fake.spawn, timeoutMs: 500 })
  const host = mockHost()
  const instance = await mountWorker(worker, { host })
  try {
    await assert.rejects(instance.request('import.pickFolder', {}), (error: unknown) => {
      const typed = error as { code?: string; message?: string }
      return typed.code === 'unavailable' && /仅支持 Windows/.test(typed.message ?? '')
    })
    assert.equal(fake.calls.length, 0)

    worker.setFileDialogDepsForTests({ platform: 'win32', spawn: fake.spawn, timeoutMs: 500 })
    const spawnFailed = instance.request('import.pickFolder', {})
    await waitFor(() => fake.children.length === 1)
    fake.children[0].emitError(new Error('powershell missing'))
    await assert.rejects(spawnFailed, (error: unknown) => {
      const typed = error as { code?: string; message?: string }
      return typed.code === 'action_failed' && /无法打开系统文件夹选择框/.test(typed.message ?? '')
    })

    const exited = instance.request('import.pickZip', {})
    await waitFor(() => fake.children.length === 2)
    fake.children[1].stderr.emit('boom detail')
    fake.children[1].emitClose(1)
    await assert.rejects(exited, (error: unknown) => {
      const typed = error as { code?: string; message?: string }
      return (
        typed.code === 'action_failed' &&
        /退出码 1/.test(typed.message ?? '') &&
        /boom detail/.test(typed.message ?? '')
      )
    })
  } finally {
    worker.setFileDialogDepsForTests(null)
    await instance.deactivate()
  }
})

test('buildDialogScript never interpolates raw user text into PowerShell', () => {
  const script = buildDialogScript(
    'folder',
    "x'); Remove-Item -Recurse C:\\; '",
    "C:\\a'b"
  )
  assert.match(script, /FromBase64String/)
  assert.equal(script.includes('Remove-Item'), false)
  assert.equal(script.includes("a'b"), false)
})
