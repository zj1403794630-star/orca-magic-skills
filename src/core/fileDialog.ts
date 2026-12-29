// Native Windows folder / .zip file picker for the import flow. The panel host offers no local
// file dialog, so the trusted worker spawns PowerShell (-STA) to show a WinForms dialog and
// returns the chosen absolute path. The spawn and platform are injectable so tests never open a
// real dialog.
import {
  spawn as nodeSpawn,
  type ChildProcess,
  type SpawnOptions
} from 'node:child_process'
import type { PickPathResult } from '../types'
import { bytesToBase64 } from './base64'
import { errorMessage, SkillPanelError } from './errors'

export type PickKind = 'folder' | 'zip'

export type SpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions
) => ChildProcess

export type FileDialogDeps = {
  platform?: string
  spawn?: SpawnFn
  timeoutMs?: number
}

export type PickDialogOptions = {
  kind: PickKind
  title?: string
  defaultPath?: string
}

export const DEFAULT_FILE_DIALOG_TIMEOUT_MS = 110_000

const MAX_OUTPUT_CHARS = 65_536
const MAX_TITLE_LENGTH = 200
const MAX_DEFAULT_PATH_LENGTH = 32_767
const POWERSHELL_COMMAND = 'powershell.exe'

function utf8Base64(text: string): string {
  return bytesToBase64(new TextEncoder().encode(text))
}

function utf16LeBase64(text: string): string {
  const bytes = new Uint8Array(text.length * 2)
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    bytes[i * 2] = code & 0xff
    bytes[i * 2 + 1] = (code >> 8) & 0xff
  }
  return bytesToBase64(bytes)
}

function sanitizeTitle(raw: string | undefined, kind: PickKind): string {
  const fallback = kind === 'folder' ? '选择技能文件夹' : '选择 ZIP 压缩包'
  if (typeof raw !== 'string') return fallback
  const cleaned = raw.replace(/[\r\n\0]/g, ' ').trim()
  if (cleaned === '') return fallback
  return cleaned.length > MAX_TITLE_LENGTH ? cleaned.slice(0, MAX_TITLE_LENGTH) : cleaned
}

function sanitizeDefaultPath(raw: string | undefined): string {
  if (typeof raw !== 'string') return ''
  const cleaned = raw.replace(/\0/g, '').trim()
  return cleaned.length > MAX_DEFAULT_PATH_LENGTH ? cleaned.slice(0, MAX_DEFAULT_PATH_LENGTH) : cleaned
}

/** Builds the PowerShell script. User strings are embedded as base64 UTF-8 data, never quoted inline. */
export function buildDialogScript(
  kind: PickKind,
  rawTitle?: string,
  rawDefaultPath?: string
): string {
  const title = sanitizeTitle(rawTitle, kind)
  const defaultPath = sanitizeDefaultPath(rawDefaultPath)
  const titleData = utf8Base64(title)
  const pathData = utf8Base64(defaultPath)
  const dialogBlock =
    kind === 'folder'
      ? [
          '  $dialog = New-Object System.Windows.Forms.FolderBrowserDialog',
          '  $dialog.Description = $title',
          '  $dialog.ShowNewFolderButton = $true',
          "  if ($defaultPath -ne '' -and (Test-Path -LiteralPath $defaultPath -PathType Container)) {",
          '    $dialog.SelectedPath = $defaultPath',
          '  }',
          '  $result = $dialog.ShowDialog($owner)',
          '  if ($result -eq [System.Windows.Forms.DialogResult]::OK) {',
          '    [Console]::Out.Write($dialog.SelectedPath)',
          '  }',
          '  $dialog.Dispose()'
        ].join('\n')
      : [
          '  $dialog = New-Object System.Windows.Forms.OpenFileDialog',
          '  $dialog.Title = $title',
          "  $dialog.Filter = 'ZIP 压缩包 (*.zip)|*.zip|所有文件 (*.*)|*.*'",
          '  $dialog.CheckFileExists = $true',
          '  $dialog.Multiselect = $false',
          '  $dialog.RestoreDirectory = $true',
          "  if ($defaultPath -ne '') {",
          '    if (Test-Path -LiteralPath $defaultPath -PathType Container) { $dialog.InitialDirectory = $defaultPath }',
          '    elseif (Test-Path -LiteralPath $defaultPath -PathType Leaf) { $dialog.InitialDirectory = [System.IO.Path]::GetDirectoryName($defaultPath) }',
          '  }',
          '  $result = $dialog.ShowDialog($owner)',
          '  if ($result -eq [System.Windows.Forms.DialogResult]::OK) {',
          '    [Console]::Out.Write($dialog.FileName)',
          '  }',
          '  $dialog.Dispose()'
        ].join('\n')
  return [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.Windows.Forms',
    'Add-Type -AssemblyName System.Drawing',
    '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)',
    `$title = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${titleData}'))`,
    `$defaultPath = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${pathData}'))`,
    '$owner = New-Object System.Windows.Forms.Form',
    '$owner.TopMost = $true',
    '$owner.ShowInTaskbar = $false',
    '$owner.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual',
    '$owner.Location = New-Object System.Drawing.Point(-32000, -32000)',
    '$owner.Size = New-Object System.Drawing.Size(1, 1)',
    '$owner.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None',
    '$owner.Show()',
    '$owner.Activate()',
    'try {',
    dialogBlock,
    '} finally {',
    '  $owner.Close()',
    '  $owner.Dispose()',
    '}'
  ].join('\n')
}

export function buildPowerShellArgs(script: string): string[] {
  return [
    '-NoLogo',
    '-NoProfile',
    '-STA',
    '-NonInteractive',
    '-WindowStyle',
    'Hidden',
    '-EncodedCommand',
    utf16LeBase64(script)
  ]
}

function kindLabel(kind: PickKind): string {
  return kind === 'folder' ? '文件夹选择框' : 'ZIP 文件选择框'
}

/**
 * Shows a native Windows picker on the host and resolves with the chosen absolute path, or an
 * empty path when the person cancels. Runs asynchronously (never blocks other worker requests)
 * and kills the dialog process after `timeoutMs`.
 */
export function pickPathDialog(
  options: PickDialogOptions,
  deps: FileDialogDeps = {}
): Promise<PickPathResult> {
  const platform = deps.platform ?? process.platform
  const label = kindLabel(options.kind)
  if (platform !== 'win32') {
    return Promise.reject(
      new SkillPanelError(
        'unavailable',
        `系统${label}目前仅支持 Windows（当前平台：${platform}）。请展开「手动输入 / 粘贴路径（备用）」直接填写本地路径。`
      )
    )
  }
  const timeoutMs =
    typeof deps.timeoutMs === 'number' && Number.isFinite(deps.timeoutMs) && deps.timeoutMs > 0
      ? deps.timeoutMs
      : DEFAULT_FILE_DIALOG_TIMEOUT_MS
  const spawnFn = deps.spawn ?? nodeSpawn
  const script = buildDialogScript(options.kind, options.title, options.defaultPath)
  const args = buildPowerShellArgs(script)

  let child: ChildProcess
  try {
    child = spawnFn(POWERSHELL_COMMAND, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    })
  } catch (error) {
    return Promise.reject(
      new SkillPanelError(
        'action_failed',
        `无法打开系统${label}：${errorMessage(error)}。请展开「手动输入 / 粘贴路径（备用）」填写本地路径。`
      )
    )
  }

  return new Promise<PickPathResult>((resolve, reject) => {
    let settled = false
    let stdout = ''
    let stderr = ''
    let timer: ReturnType<typeof setTimeout> | null = null

    const finish = (action: () => void): void => {
      if (settled) return
      settled = true
      if (timer !== null) clearTimeout(timer)
      action()
    }

    timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        // The process may already have exited.
      }
      finish(() =>
        reject(
          new SkillPanelError(
            'timeout',
            `系统${label}等待超时（${Math.max(1, Math.round(timeoutMs / 1000))} 秒），已关闭。请重试，或展开「手动输入 / 粘贴路径（备用）」填写本地路径。`
          )
        )
      )
    }, timeoutMs)

    if (child.stdout) {
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (chunk) => {
        if (stdout.length < MAX_OUTPUT_CHARS) stdout += chunk
      })
    }
    if (child.stderr) {
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', (chunk) => {
        if (stderr.length < MAX_OUTPUT_CHARS) stderr += chunk
      })
    }
    child.on('error', (error) => {
      finish(() =>
        reject(
          new SkillPanelError(
            'action_failed',
            `无法打开系统${label}：${errorMessage(error)}。请展开「手动输入 / 粘贴路径（备用）」填写本地路径。`
          )
        )
      )
    })
    child.on('close', (code) => {
      if (settled) return
      if (code === 0) {
        const picked = stdout.replace(/^\uFEFF/, '').replace(/[\r\n]+$/, '')
        finish(() => resolve({ path: picked }))
        return
      }
      const detail = stderr.trim()
      finish(() =>
        reject(
          new SkillPanelError(
            'action_failed',
            `系统${label}失败${code === null ? '' : `（退出码 ${code}）`}${detail === '' ? '。' : `：${detail}`}请展开「手动输入 / 粘贴路径（备用）」填写本地路径。`
          )
        )
      )
    })
  })
}
