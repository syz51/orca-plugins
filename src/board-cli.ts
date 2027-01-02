import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import * as http from 'node:http'
import * as https from 'node:https'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type {
  FleetAsk,
  FleetBoard,
  FleetDevice,
  FleetLease,
  FleetRun,
  FleetRunLogEvent,
  FleetSecretField,
  FleetSecretPrompt,
  FleetSnapshot,
  FleetTask,
  FleetTaskDetail,
  FleetUsage
} from './protocol'
import { isLiveRunState } from './ui/present'

const execFileAsync = promisify(execFile)

export interface CliExecResult {
  stdout: string
  stderr: string
}

export type CliRunner = (
  bin: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal }
) => Promise<CliExecResult>

export const DEFAULT_CLI_TIMEOUT_MS = 30000
export const SNAPSHOT_CLI_CONCURRENCY = 2
export const SNAPSHOT_HTTP_CONCURRENCY = 2
export const ACTIVE_RUNS_LIMIT = 100
export const DEFAULT_RUN_LOGS_LIMIT = 200
export const STATUS_BAR_STALE_FAILURES = 2
export const STATUS_BAR_OFFLINE_FAILURES = 3

const MAX_HTTP_BODY_BYTES = 12 * 1024 * 1024
const DEVICE_NAME_RE = /^[a-zA-Z0-9._-]+$/

const TLS_FALLBACK_ERROR_CODES = new Set([
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY'
])

const RETRYABLE_KEEPALIVE_CODES = new Set(['ECONNRESET', 'EPIPE', 'ERR_SOCKET_CLOSED'])

export interface BoardHttpConfig {
  baseUrl: string
  token: string
  quotaProvider: string
}

export type HttpJsonGetter = (
  url: string,
  options: {
    token: string
    timeoutMs: number
    signal?: AbortSignal
  }
) => Promise<unknown>

export class BoardHttpError extends Error {
  constructor(
    message: string,
    readonly kind: 'http' | 'timeout' | 'abort' | 'tls' | 'network' | 'parse',
    readonly statusCode?: number,
    options?: ErrorOptions
  ) {
    super(message, options)
    this.name = 'BoardHttpError'
  }
}

function readBufferOrString(value: unknown): string {
  if (typeof value === 'string') return value
  if (value instanceof Uint8Array) return new TextDecoder('utf-8').decode(value)
  return ''
}

function cleanCliLines(raw: string): string {
  const lines = raw
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  if (lines.length === 0) return ''
  const strippedFirst = lines[0].replace(/^board:\s*/i, '')
  if (strippedFirst.length > 0) {
    lines[0] = strippedFirst
  }
  return lines.join('\n')
}

export function extractCliErrorMessage(
  err: unknown,
  timeoutMs?: number,
  aborted?: boolean
): string {
  const e = asObj(err)
  if (aborted || e.name === 'AbortError' || e.code === 'ABORT_ERR') {
    return 'Request cancelled'
  }

  const stderrClean = cleanCliLines(readBufferOrString(e.stderr))
  if (stderrClean) return stderrClean

  if (
    e.code === 'ETIMEDOUT' ||
    (e.killed === true && (e.signal === 'SIGTERM' || e.signal === 'SIGKILL'))
  ) {
    if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) {
      return `Command timed out after ${Math.round(timeoutMs / 1000)}s`
    }
    return 'Command timed out'
  }

  const rawMessage = err instanceof Error ? err.message : String(err)
  if (rawMessage.startsWith('Command failed:')) {
    const rest = rawMessage.split('\n').slice(1).join('\n')
    const cleaned = cleanCliLines(rest)
    if (cleaned) return cleaned
  }
  return rawMessage.trim() || 'Board CLI command failed'
}

export function isSurfaceConflictError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  return (
    /\bversion_conflict\b/i.test(msg) ||
    /\bactive_surface_conflict\b/i.test(msg) ||
    /already\s+(?:actively\s+)?surfaced/i.test(msg) ||
    /ownership\s+transitioned\s+during\s+surfacing/i.test(msg)
  )
}

export const defaultCliRunner: CliRunner = async (bin, args, options) => {
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, {
      env: options.env,
      timeout: options.timeoutMs,
      maxBuffer: 12 * 1024 * 1024,
      signal: options.signal
    })
    return { stdout, stderr }
  } catch (err) {
    const message = extractCliErrorMessage(err, options.timeoutMs, options.signal?.aborted)
    throw new Error(message, { cause: err })
  }
}

export function expandHome(inputPath: string, home = homedir()): string {
  const trimmed = inputPath.trim()
  if (trimmed === '~') return home
  if (trimmed.startsWith('~/')) return join(home, trimmed.slice(2))
  return trimmed
}

function boardConfigCandidates(home: string): string[] {
  return [
    join(home, '.local', 'share', 'agent-board', 'config.toml'),
    join(home, '.config', 'board', 'config.toml')
  ]
}

function readTopLevelTomlString(raw: string, key: string): string | null {
  const keyRe = new RegExp(`^\\s*${key}\\s*=\\s*(?:"([^"\\r\\n]+)"|'([^'\\r\\n]+)')\\s*(?:#.*)?$`)
  for (const line of raw.replace(/\r\n/g, '\n').split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    if (trimmed.startsWith('[')) break
    const m = line.match(keyRe)
    if (m) {
      const value = (m[1] ?? m[2] ?? '').trim()
      if (value) return value
    }
  }
  return null
}

const DEFAULT_QUOTA_PROVIDER = 'antigravity'

function mapProviderToQuotaBucket(raw: string): string {
  const lower = raw.toLowerCase()
  if (lower.includes('antigravity') || lower.includes('gemini')) return 'antigravity'
  if (lower.includes('codex') || lower.includes('openai')) return 'openai'
  return DEFAULT_QUOTA_PROVIDER
}

export function detectBoardQuotaProvider(rawToml: string): string {
  let section = ''
  let threadProvider: string | null = null
  let judgeProvider: string | null = null
  let namedJudgeProvider: string | null = null
  let hasAcpRunner = false
  let acpModel = ''

  for (const line of rawToml.replace(/\r\n/g, '\n').split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const secMatch = trimmed.match(/^\[([^\]]+)\]\s*(?:#.*)?$/)
    if (secMatch) {
      section = secMatch[1].trim()
      continue
    }
    const kvMatch = trimmed.match(/^([a-zA-Z0-9_-]+)\s*=\s*(?:"([^"\r\n]*)"|'([^'\r\n]*)')\s*(?:#.*)?$/)
    if (!kvMatch) continue
    const key = kvMatch[1]
    const value = (kvMatch[2] ?? kvMatch[3] ?? '').trim()
    if (!value) continue

    if (key === 'provider') {
      if (section === 'thread_model') threadProvider = value
      else if (section === 'judge_model') judgeProvider = value
      else if (section.startsWith('judge_models.') && !namedJudgeProvider) {
        namedJudgeProvider = value
      }
    } else if (section === 'acp_runner') {
      if (key === 'bin' || key === 'command' || key === 'model') {
        hasAcpRunner = true
      }
      if (key === 'model') {
        acpModel = value
      }
    }
  }

  const explicitProvider = threadProvider ?? judgeProvider ?? namedJudgeProvider
  if (explicitProvider) {
    return mapProviderToQuotaBucket(explicitProvider)
  }
  if (hasAcpRunner) {
    const lower = acpModel.toLowerCase()
    if (lower.includes('gpt') || lower.includes('codex') || lower.includes('openai')) return 'openai'
    return DEFAULT_QUOTA_PROVIDER
  }
  return DEFAULT_QUOTA_PROVIDER
}

function hasProxyForUrl(urlStr: string, env: NodeJS.ProcessEnv): boolean {
  let parsed: URL
  try {
    parsed = new URL(urlStr)
  } catch {
    return false
  }
  const proxy =
    parsed.protocol === 'https:'
      ? env.HTTPS_PROXY || env.https_proxy || env.ALL_PROXY || env.all_proxy
      : env.HTTP_PROXY || env.http_proxy || env.ALL_PROXY || env.all_proxy
  if (!proxy || !proxy.trim()) return false

  const noProxy = (env.NO_PROXY || env.no_proxy || '').trim()
  if (noProxy) {
    const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '')
    const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80')
    const hostPort = `${hostname}:${port}`
    for (const rawEntry of noProxy.split(',')) {
      const rule = rawEntry.trim().toLowerCase()
      if (!rule) continue
      if (rule === '*') return false
      if (rule.startsWith('.')) {
        const bare = rule.slice(1)
        if (hostname === bare || hostname.endsWith(rule)) return false
      } else if (hostname === rule || hostPort === rule || hostname.endsWith(`.${rule}`)) {
        return false
      }
    }
  }
  return true
}

export function resolveBoardHttpConfig(
  home = homedir(),
  env?: NodeJS.ProcessEnv
): BoardHttpConfig | null {
  const effectiveEnv = env ?? (home === homedir() ? process.env : {})
  const explicitHome = effectiveEnv.BOARD_HOME?.trim()
  const dirs = explicitHome
    ? [expandHome(explicitHome, home)]
    : [join(home, '.local', 'share', 'agent-board'), join(home, '.config', 'board')]

  const envServer = effectiveEnv.BOARD_SERVER?.trim()
  const envToken = effectiveEnv.BOARD_TOKEN?.trim()

  for (const dir of dirs) {
    const cfgPath = join(dir, 'config.toml')
    const tokenPath = join(dir, 'token')
    let cfgRaw: string | null = null
    if (existsSync(cfgPath)) {
      try {
        cfgRaw = readFileSync(cfgPath, 'utf8')
      } catch {
        cfgRaw = null
      }
    }

    const serverRaw = envServer || (cfgRaw ? readTopLevelTomlString(cfgRaw, 'server') : null)
    if (!serverRaw || !/^https?:\/\//i.test(serverRaw)) continue

    let token = envToken || ''
    if (!token && existsSync(tokenPath)) {
      try {
        token = readFileSync(tokenPath, 'utf8').trim()
      } catch {
        token = ''
      }
    }
    if (!token) return null

    const baseUrl = serverRaw.replace(/\/+$/, '')
    if (hasProxyForUrl(baseUrl, effectiveEnv)) return null

    return {
      baseUrl,
      token,
      quotaProvider: cfgRaw ? detectBoardQuotaProvider(cfgRaw) : DEFAULT_QUOTA_PROVIDER
    }
  }

  return null
}

function shouldFallbackToCli(err: unknown): boolean {
  if (!(err instanceof BoardHttpError)) return false
  if (err.kind === 'abort' || err.kind === 'timeout') return false
  if (err.kind === 'tls') return true
  if (err.kind === 'http') {
    return (
      err.statusCode === 401 ||
      err.statusCode === 403 ||
      err.statusCode === 404 ||
      err.statusCode === 405 ||
      err.statusCode === 501
    )
  }
  return false
}

function extractHttpErrorMessage(statusCode: number, bodyText: string): string {
  const trimmed = bodyText.trim()
  if (trimmed) {
    try {
      const parsed = asObj(JSON.parse(trimmed))
      const msg = asOptStr(parsed.error) ?? asOptStr(parsed.message)
      if (msg) return msg
    } catch {
      const firstLine = trimmed.split('\n')[0]?.trim()
      if (firstLine) return firstLine.slice(0, 200)
    }
  }
  return `Board server returned HTTP ${statusCode}`
}

function createKeepAliveHttpTransport(maxSockets: number): {
  get: HttpJsonGetter
  close: () => void
} {
  let httpAgent: http.Agent | null = null
  let httpsAgent: https.Agent | null = null

  const getHttpAgent = (): http.Agent => {
    if (!httpAgent) {
      httpAgent = new http.Agent({
        keepAlive: true,
        keepAliveMsecs: 15000,
        maxSockets,
        maxFreeSockets: maxSockets
      })
    }
    return httpAgent
  }

  const getHttpsAgent = (): https.Agent => {
    if (!httpsAgent) {
      httpsAgent = new https.Agent({
        keepAlive: true,
        keepAliveMsecs: 15000,
        maxSockets,
        maxFreeSockets: maxSockets
      })
    }
    return httpsAgent
  }

  const requestOnce = (
    urlStr: string,
    options: { token: string; timeoutMs: number; signal?: AbortSignal }
  ): Promise<{ value: unknown } | { retryable: true; err: unknown }> => {
    return new Promise((resolve, reject) => {
      if (options.signal?.aborted) {
        reject(new BoardHttpError('Request cancelled', 'abort'))
        return
      }

      let parsed: URL
      try {
        parsed = new URL(urlStr)
      } catch (err) {
        reject(new BoardHttpError(`Invalid board server URL: ${urlStr}`, 'network', undefined, { cause: err }))
        return
      }

      const isHttps = parsed.protocol === 'https:'
      const transport = isHttps ? https : http
      const agent = isHttps ? getHttpsAgent() : getHttpAgent()

      let settled = false
      let timedOut = false
      let aborted = false
      let timer: ReturnType<typeof setTimeout> | null = null

      const finish = (fn: () => void) => {
        if (settled) return
        settled = true
        if (timer) {
          clearTimeout(timer)
          timer = null
        }
        options.signal?.removeEventListener('abort', onAbort)
        fn()
      }

      const req = transport.request(
        parsed,
        {
          method: 'GET',
          agent,
          headers: {
            Accept: 'application/json',
            Authorization: `Bearer ${options.token}`,
            Connection: 'keep-alive'
          }
        },
        (res) => {
          const statusCode = res.statusCode ?? 0
          const isOk = statusCode >= 200 && statusCode < 300
          const chunks: Buffer[] = []
          let totalBytes = 0
          let bodyOverflow = false

          res.on('data', (chunk: Buffer | string) => {
            if (bodyOverflow) return
            const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
            totalBytes += buf.length
            if (isOk && totalBytes > MAX_HTTP_BODY_BYTES) {
              bodyOverflow = true
              req.destroy()
              finish(() =>
                reject(new BoardHttpError('Board server response exceeded size limit', 'network'))
              )
              return
            }
            if (isOk || totalBytes <= 4096) {
              chunks.push(buf)
            }
          })

          res.on('end', () => {
            if (settled) return
            const rawText = Buffer.concat(chunks).toString('utf8')
            if (!isOk) {
              finish(() =>
                reject(
                  new BoardHttpError(extractHttpErrorMessage(statusCode, rawText), 'http', statusCode)
                )
              )
              return
            }
            const trimmed = rawText.trim()
            if (!trimmed) {
              finish(() => resolve({ value: null }))
              return
            }
            try {
              const parsedJson = JSON.parse(trimmed)
              finish(() => resolve({ value: parsedJson }))
            } catch (err) {
              finish(() =>
                reject(
                  new BoardHttpError('Invalid JSON response from board server', 'parse', statusCode, {
                    cause: err
                  })
                )
              )
            }
          })

          res.on('error', (err) => {
            if (settled) return
            finish(() =>
              reject(
                new BoardHttpError(
                  err instanceof Error ? err.message : String(err),
                  'network',
                  undefined,
                  { cause: err }
                )
              )
            )
          })
        }
      )

      const onAbort = () => {
        aborted = true
        req.destroy()
        finish(() => reject(new BoardHttpError('Request cancelled', 'abort')))
      }

      options.signal?.addEventListener('abort', onAbort, { once: true })

      if (options.timeoutMs > 0 && Number.isFinite(options.timeoutMs)) {
        timer = setTimeout(() => {
          timedOut = true
          req.destroy()
          finish(() =>
            reject(
              new BoardHttpError(
                `Request timed out after ${Math.round(options.timeoutMs / 1000)}s`,
                'timeout'
              )
            )
          )
        }, options.timeoutMs)
      }

      req.on('error', (err) => {
        if (settled) return
        if (aborted || options.signal?.aborted) {
          finish(() => reject(new BoardHttpError('Request cancelled', 'abort', undefined, { cause: err })))
          return
        }
        if (timedOut) {
          finish(() =>
            reject(
              new BoardHttpError(
                `Request timed out after ${Math.round(options.timeoutMs / 1000)}s`,
                'timeout',
                undefined,
                { cause: err }
              )
            )
          )
          return
        }
        const code = typeof (err as NodeJS.ErrnoException)?.code === 'string'
          ? (err as NodeJS.ErrnoException).code!
          : ''
        if (
          req.reusedSocket &&
          (RETRYABLE_KEEPALIVE_CODES.has(code) || /socket hang up/i.test(err.message ?? ''))
        ) {
          finish(() => resolve({ retryable: true, err }))
          return
        }
        const kind =
          code === 'ETIMEDOUT'
            ? 'timeout'
            : TLS_FALLBACK_ERROR_CODES.has(code)
              ? 'tls'
              : 'network'
        const msg =
          kind === 'timeout'
            ? `Request timed out after ${Math.round(options.timeoutMs / 1000)}s`
            : err instanceof Error && err.message
              ? err.message
              : 'Board HTTP request failed'
        finish(() => reject(new BoardHttpError(msg, kind, undefined, { cause: err })))
      })

      req.end()
    })
  }

  const get: HttpJsonGetter = async (urlStr, options) => {
    const first = await requestOnce(urlStr, options)
    if ('value' in first) return first.value
    const retry = await requestOnce(urlStr, options)
    if ('value' in retry) return retry.value
    const err = retry.err
    throw new BoardHttpError(
      err instanceof Error && err.message ? err.message : 'Board HTTP request failed',
      'network',
      undefined,
      { cause: err }
    )
  }

  const close = () => {
    if (httpAgent) {
      httpAgent.destroy()
      httpAgent = null
    }
    if (httpsAgent) {
      httpsAgent.destroy()
      httpsAgent = null
    }
  }

  return { get, close }
}

async function runBounded<T>(
  tasks: readonly (() => Promise<T>)[],
  concurrency: number,
  onFirstError?: () => void
): Promise<T[]> {
  const results = new Array<T>(tasks.length)
  let nextIndex = 0
  let firstError: unknown = null
  let hasError = false
  const workerCount = Math.max(1, Math.min(concurrency, tasks.length))

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (!hasError) {
        const idx = nextIndex
        if (idx >= tasks.length) return
        nextIndex += 1
        try {
          results[idx] = await tasks[idx]()
        } catch (err) {
          if (!hasError) {
            hasError = true
            firstError = err
            onFirstError?.()
          }
          return
        }
      }
    })
  )

  if (hasError) throw firstError
  return results
}

function normalizeBoardWebUrl(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim()
  if (!trimmed || /\s/.test(trimmed) || !/^https?:\/\//i.test(trimmed)) return null
  try {
    const parsed = new URL(trimmed)
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
      return null
    }
  } catch {
    return null
  }
  return trimmed.replace(/\/+$/, '')
}

export function detectBoardWebUrl(home = homedir(), env?: NodeJS.ProcessEnv): string | null {
  const effectiveEnv = env ?? (home === homedir() ? process.env : {})
  const envServer = normalizeBoardWebUrl(effectiveEnv.BOARD_SERVER)
  if (envServer) return envServer

  const explicitHome = effectiveEnv.BOARD_HOME?.trim()
  const candidates = explicitHome
    ? [join(expandHome(explicitHome, home), 'config.toml')]
    : boardConfigCandidates(home)

  for (const cfg of candidates) {
    if (!existsSync(cfg)) continue
    try {
      const raw = readFileSync(cfg, 'utf8')
      const value = normalizeBoardWebUrl(readTopLevelTomlString(raw, 'server'))
      if (value) return value
    } catch {
      // Ignore unreadable config file; user can set boardWebUrl override.
    }
  }
  return null
}

export type BoardUserAuthMode = 'user' | 'approver' | 'none'

export const APPROVAL_SAID_MAX_CHARS = 500

const AGENT_SESSION_ENV_VARS = [
  'T3CODE_THREAD_ID',
  'ORCA_AGENT_SESSION_ID',
  'BOARD_AGENT',
  'BOARD_PARENT_AGENT',
  'CLAUDE_CODE_SESSION_ID',
  'OPENCODE_SESSION_ID',
  'ANTIGRAVITY_CONVERSATION_ID',
  'ACP_SESSION_ID',
  'PI_SESSION_ID',
  'HERDER_SESSION_ID'
] as const

function readBoardConfigField(configPath: string, key: string): string | null {
  if (!existsSync(configPath)) return null
  try {
    return readTopLevelTomlString(readFileSync(configPath, 'utf8'), key)
  } catch {
    return null
  }
}

export function detectBoardDevice(home = homedir(), boardHome?: string): string | null {
  const candidates: string[] = []
  const explicitHome =
    boardHome?.trim() || (home === homedir() ? process.env.BOARD_HOME?.trim() : undefined)
  if (explicitHome) {
    candidates.push(join(expandHome(explicitHome, home), 'config.toml'))
  }
  candidates.push(...boardConfigCandidates(home))
  for (const cfg of candidates) {
    const value = readBoardConfigField(cfg, 'device')
    if (value && DEVICE_NAME_RE.test(value)) {
      return value
    }
  }
  return null
}

export function resolvePluginAgentId(home = homedir(), boardHome?: string): string {
  const device = detectBoardDevice(home, boardHome)
  if (!device) return 'script:orca-agent-fleet'
  const safe = device.replace(/[^A-Za-z0-9._-]/g, '-').replace(/^-+|-+$/g, '')
  return safe ? `script:orca-agent-fleet-${safe}` : 'script:orca-agent-fleet'
}

export function detectBoardUserAuthMode(
  userHomePath: string,
  home = homedir()
): BoardUserAuthMode {
  const resolved = expandHome(userHomePath, home)
  if (!resolved) return 'none'
  const tokenPath = join(resolved, 'token')
  if (!existsSync(tokenPath)) return 'none'
  try {
    if (!readFileSync(tokenPath, 'utf8').trim()) return 'none'
  } catch {
    return 'none'
  }
  const device = readBoardConfigField(join(resolved, 'config.toml'), 'device')
  if (device && /(?:^|-)approver$/i.test(device)) {
    return 'approver'
  }
  return 'user'
}

export function hasBoardUserToken(userHomePath: string, home = homedir()): boolean {
  return detectBoardUserAuthMode(userHomePath, home) === 'user'
}

export function truncateApprovalSaid(text: string, maxChars = APPROVAL_SAID_MAX_CHARS): string {
  const trimmed = text.trim()
  const chars = Array.from(trimmed)
  if (chars.length <= maxChars) return trimmed
  if (maxChars <= 1) return chars.slice(0, Math.max(0, maxChars)).join('')
  return `${chars.slice(0, maxChars - 1).join('')}…`
}

function asObj(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function asStr(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function asOptStr(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function asNum(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function asOptNum(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function asStrArr(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((x): x is string => typeof x === 'string') : []
}

function asSafeHttpUrl(value: unknown): string | null {
  const s = asOptStr(value)?.trim()
  return s && /^https?:\/\//i.test(s) ? s : null
}

function parseSecretFields(raw: unknown): FleetSecretField[] {
  if (!Array.isArray(raw)) return []
  return raw
    .map((item) => {
      const o = asObj(item)
      const name = asStr(o.name).trim()
      const label = asStr(o.label, name).trim()
      return {
        name,
        label: label || name,
        optional: Boolean(o.optional)
      }
    })
    .filter((f) => f.name.length > 0 || f.label.length > 0)
}

export function parseSecrets(raw: unknown): FleetSecretPrompt[] {
  if (!Array.isArray(raw)) return []
  return raw
    .map((item) => {
      const o = asObj(item)
      return {
        requestId: asStr(o.request_id).trim(),
        device: asStr(o.device, 'unknown').trim() || 'unknown',
        agent: asOptStr(o.agent),
        label: asStr(o.label).trim(),
        reason: asStr(o.reason).trim(),
        fields: parseSecretFields(o.fields),
        url: asSafeHttpUrl(o.url),
        sudoScope: asOptStr(o.sudo_scope),
        ttlSecs: asNum(o.ttl_secs, 900),
        status: asStr(o.status, 'pending').trim().toLowerCase() || 'pending',
        createdAt: asStr(o.created_at),
        expiresAt: asStr(o.expires_at),
        webUrl: asSafeHttpUrl(o.web_url)
      }
    })
    .filter((s) => s.requestId.length > 0 && s.status === 'pending')
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.requestId.localeCompare(b.requestId))
}

export function parseRuns(raw: unknown): FleetRun[] {
  if (!Array.isArray(raw)) return []
  return raw.map((item) => {
    const o = asObj(item)
    const rawLocks = Array.isArray(o.conflict_locks) ? o.conflict_locks : []
    const locks = rawLocks
      .map((l) => asStr(asObj(l).key))
      .filter((k) => k.length > 0 && !k.endsWith(':write'))
    return {
      id: asStr(o.id),
      board: asOptStr(o.board),
      taskId: asOptStr(o.task_id),
      title: asStr(o.title, asStr(o.id)),
      kind: asStr(o.kind, 'worker'),
      origin: asStr(o.origin, 'managed'),
      runner: asStr(o.runner, 'acp'),
      device: asStr(o.device, 'unknown'),
      state: asStr(o.state, 'unknown'),
      startedAt: asOptStr(o.started_at) ?? asOptStr(o.created_at),
      updatedAt: asOptStr(o.updated_at),
      cwd: asOptStr(o.cwd),
      attachHint: asOptStr(o.attach_hint),
      locks
    }
  })
}

export function mergeRuns(
  recent: readonly FleetRun[],
  active: readonly FleetRun[]
): FleetRun[] {
  const merged: FleetRun[] = []
  const indexById = new Map<string, number>()

  for (const run of recent) {
    if (run.id) {
      if (indexById.has(run.id)) continue
      indexById.set(run.id, merged.length)
    }
    merged.push(run)
  }

  for (const run of active) {
    if (run.id) {
      const existingIdx = indexById.get(run.id)
      if (existingIdx !== undefined) {
        const existing = merged[existingIdx]
        const existingTs = existing.updatedAt ?? existing.startedAt ?? ''
        const nextTs = run.updatedAt ?? run.startedAt ?? ''
        if (nextTs > existingTs) {
          merged[existingIdx] = run
        }
        continue
      }
      indexById.set(run.id, merged.length)
    }
    merged.push(run)
  }

  return merged
}

export function parseAsks(raw: unknown): FleetAsk[] {
  if (!Array.isArray(raw)) return []
  return raw
    .map((item) => {
      const o = asObj(item)
      return {
        id: asNum(o.id),
        board: asStr(o.board),
        task: asOptStr(o.task),
        kind: asStr(o.kind, 'decision'),
        status: asStr(o.status, 'open'),
        question: asStr(o.question),
        options: asStrArr(o.options),
        agent: asStr(o.agent),
        createdAt: asStr(o.created_at),
        answer: asOptStr(o.answer),
        answeredAt: asOptStr(o.answered_at),
        answeredVia: asOptStr(o.answered_via)
      }
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
}

function parseSingleBoard(item: unknown): FleetBoard {
  const o = asObj(item)
  const c = asObj(o.counts)
  return {
    slug: asStr(o.slug),
    title: asStr(o.title, asStr(o.slug)),
    goal: asStr(o.goal),
    kind: asStr(o.kind, 'project'),
    status: asStr(o.status, 'active'),
    autopilot: Boolean(o.autopilot),
    parallelTasks: asNum(o.parallel_tasks, 1),
    usageStopAt: asNum(o.usage_stop_at, 90),
    deployMode: asStr(o.deploy_mode, 'auto'),
    goalReviewEverySecs: asOptNum(o.goal_review_every_secs),
    homeDevices: asStrArr(o.home_devices),
    openAsks: asNum(o.open_asks, 0),
    repos: asStrArr(o.repos),
    counts: {
      open: asNum(c.open),
      doing: asNum(c.doing),
      review: asNum(c.review),
      blocked: asNum(c.blocked),
      done: asNum(c.done),
      dropped: asNum(c.dropped),
      ready: asNum(c.ready),
      readyAuto: asNum(c.ready_auto)
    }
  }
}

function boardStatusRank(status: string): number {
  if (status === 'active') return 0
  if (status === 'paused') return 1
  if (status === 'closed') return 2
  return 3
}

export function parseBoards(raw: unknown): FleetBoard[] {
  if (!Array.isArray(raw)) return []
  return raw
    .map(parseSingleBoard)
    .filter((b) => b.slug.length > 0 && b.slug !== 'board-feedback')
    .sort((a, b) => {
      const aRank = boardStatusRank(a.status)
      const bRank = boardStatusRank(b.status)
      if (aRank !== bRank) return aRank - bRank
      const aHot = a.counts.doing + a.counts.review + a.openAsks
      const bHot = b.counts.doing + b.counts.review + b.openAsks
      if (aHot !== bHot) return bHot - aHot
      return a.slug.localeCompare(b.slug)
    })
}

export function parseFeedbackBoard(raw: unknown): FleetBoard | null {
  if (!Array.isArray(raw)) return null
  for (const item of raw) {
    const b = parseSingleBoard(item)
    if (b.slug === 'board-feedback') return b
  }
  return null
}

export function parseTasks(raw: unknown): FleetTask[] {
  if (!Array.isArray(raw)) return []
  return raw.map((item) => {
    const o = asObj(item)
    const fb = asObj(o.feedback)
    const reportCount = Math.max(asNum(o.report_count, 0), asNum(fb.reports, 0))
    return {
      id: asStr(o.id),
      board: asStr(o.board),
      title: asStr(o.title),
      status: asStr(o.status, 'open'),
      priority: asStr(o.effective_priority, asStr(o.priority, 'p3')),
      size: asOptStr(o.size),
      auto: Boolean(o.auto),
      ready: Boolean(o.ready),
      isProposal: typeof o.proposal === 'boolean' ? o.proposal : Boolean(o.is_proposal),
      expedited: Boolean(o.expedited),
      rank: asOptNum(o.rank),
      reportCount,
      notBefore: asOptStr(o.not_before),
      cooledAt: asOptStr(o.cooled_at),
      parent: asOptStr(o.parent),
      ownerHandle: asOptStr(o.owner_handle) ?? asOptStr(o.owner),
      blockers: asStrArr(o.blockers),
      blockedReason: asOptStr(o.blocked_reason),
      prUrl: asSafeHttpUrl(o.pr_url),
      snippet: asOptStr(o.snippet),
      createdAt: asStr(o.created_at),
      updatedAt: asStr(o.updated_at)
    }
  })
}

export function parseLeases(raw: unknown): FleetLease[] {
  if (!Array.isArray(raw)) return []
  return raw
    .map((item) => {
      const o = asObj(item)
      return {
        id: asNum(o.id),
        agent: asStr(o.agent),
        task: asOptStr(o.task),
        repo: asStr(o.repo),
        glob: asStr(o.glob),
        createdAt: asStr(o.created_at),
        expiresAt: asStr(o.expires_at)
      }
    })
    .filter((l) => l.glob.length > 0)
    .sort((a, b) => a.repo.localeCompare(b.repo) || a.glob.localeCompare(b.glob))
}

export function parseRunLogs(raw: unknown): FleetRunLogEvent[] {
  if (!Array.isArray(raw)) return []
  return raw
    .map((item) => {
      const o = asObj(item)
      return {
        seq: asNum(o.seq),
        runId: asStr(o.run_id),
        kind: asStr(o.kind, 'event'),
        at: asStr(o.at),
        summary: asStr(o.summary),
        meta: asObj(o.meta)
      }
    })
    .sort((a, b) => a.seq - b.seq)
}

export function parseTaskDetail(raw: unknown): FleetTaskDetail | null {
  const root = asObj(raw)
  const t = asObj(root.task)
  const id = asStr(t.id)
  if (!id) return null

  const handles = asObj(root.handles)
  const resolveHandle = (agentId: string): string => {
    const mapped = handles[agentId]
    return typeof mapped === 'string' && mapped.length > 0 ? mapped : agentId
  }

  const rawEvidence = Array.isArray(root.evidence) ? root.evidence : []
  const evidence = rawEvidence.map((item) => {
    const e = asObj(item)
    return {
      kind: asStr(e.kind, 'note'),
      value: asStr(e.value),
      exitCode: asOptNum(e.exit_code),
      at: asStr(e.at),
      agent: resolveHandle(asStr(e.agent))
    }
  })

  const rawNotes = Array.isArray(root.notes) ? root.notes : []
  const notes = rawNotes
    .map((item) => {
      const n = asObj(item)
      return {
        id: asNum(n.id),
        kind: asStr(n.kind, 'note'),
        agent: resolveHandle(asStr(n.agent)),
        at: asStr(n.at),
        text: asStr(n.text)
      }
    })
    .sort((a, b) => b.at.localeCompare(a.at))

  const prEvidence = evidence.find((e) => e.kind === 'pr' && asSafeHttpUrl(e.value) !== null)
  const fb = asObj(t.feedback)
  const reportCount = Math.max(asNum(t.report_count, 0), asNum(fb.reports, 0))

  return {
    id,
    board: asStr(t.board),
    title: asStr(t.title),
    body: asOptStr(t.body),
    acceptance: asOptStr(t.acceptance),
    summary: asOptStr(t.summary),
    status: asStr(t.status, 'open'),
    priority: asStr(t.effective_priority, asStr(t.priority, 'p3')),
    size: asOptStr(t.size),
    auto: Boolean(t.auto),
    ready: Boolean(t.ready),
    isProposal: typeof t.proposal === 'boolean' ? t.proposal : Boolean(t.is_proposal),
    expedited: Boolean(t.expedited),
    rank: asOptNum(t.rank),
    reportCount,
    notBefore: asOptStr(t.not_before),
    cooledAt: asOptStr(t.cooled_at),
    origin: asOptStr(t.origin),
    ownerHandle:
      asOptStr(t.owner_handle) ?? (asOptStr(t.owner) ? resolveHandle(asStr(t.owner)) : null),
    parent: asOptStr(t.parent),
    blockers: asStrArr(t.blockers),
    blocks: asStrArr(root.blocks),
    children: asStrArr(root.children),
    blockedReason: asOptStr(t.blocked_reason),
    prUrl: asSafeHttpUrl(t.pr_url) ?? (prEvidence ? asSafeHttpUrl(prEvidence.value) : null),
    createdAt: asStr(t.created_at),
    updatedAt: asStr(t.updated_at),
    notes,
    evidence
  }
}

export function parseUsage(raw: unknown): FleetUsage | null {
  const o = asObj(raw)
  const fh = asObj(o.five_hour)
  const sd = asObj(o.seven_day)
  const fiveHour =
    typeof fh.percent === 'number' &&
    Number.isFinite(fh.percent) &&
    typeof fh.resets_at === 'string'
      ? { percent: fh.percent, resetsAt: fh.resets_at }
      : null
  const sevenDay =
    typeof sd.percent === 'number' &&
    Number.isFinite(sd.percent) &&
    typeof sd.resets_at === 'string'
      ? { percent: sd.percent, resetsAt: sd.resets_at }
      : null
  if (!fiveHour && !sevenDay) return null
  return {
    device: asOptStr(o.device),
    readAt: asOptStr(o.read_at),
    fiveHour,
    sevenDay
  }
}

export function parseDevices(raw: unknown): FleetDevice[] {
  if (!Array.isArray(raw)) return []
  return raw
    .map((item) => {
      const o = asObj(item)
      const cap = asObj(o.capacity)
      const rawTaints = Array.isArray(o.taints) ? o.taints : []
      const taints = rawTaints
        .map((t) => {
          const to = asObj(t)
          return `${asStr(to.key)}=${asStr(to.value)}`
        })
        .filter((s) => s !== '=')
      return {
        name: asStr(o.name),
        role: asStr(o.role, 'runner'),
        status: asStr(o.status, 'offline'),
        preference: asNum(o.preference, 0),
        runners: asStrArr(o.runners),
        capabilities: asStrArr(o.capabilities),
        repos: asStrArr(o.repos),
        freeUnits: asOptNum(o.free_units) ?? asOptNum(cap.free_units),
        totalUnits:
          asOptNum(o.total_units) ?? asOptNum(cap.weight_units) ?? asOptNum(cap.total_units),
        telemetryAt: asOptStr(o.telemetry_at),
        taints
      }
    })
    .filter((d) => d.name.length > 0 && !d.name.endsWith('-approver') && d.name !== 'mcp-http')
    .sort((a, b) => {
      const aRun = a.role === 'runner' ? 0 : 1
      const bRun = b.role === 'runner' ? 0 : 1
      if (aRun !== bRun) return aRun - bRun
      return b.preference - a.preference || a.name.localeCompare(b.name)
    })
}

export function matchBoardForWorkspace(
  workspacePath: string | null | undefined,
  workspaceName: string | null | undefined,
  boards: FleetBoard[]
): string | null {
  const candidates = new Set<string>()
  if (workspacePath) {
    const clean = workspacePath.replace(/\/+$/, '')
    const base = clean.split('/').pop()
    if (base) candidates.add(base.toLowerCase())
    if (clean.endsWith('/.config')) candidates.add('dotfiles')
  }
  if (workspaceName) {
    candidates.add(workspaceName.toLowerCase())
  }
  if (candidates.size === 0) return null

  for (const board of boards) {
    if (candidates.has(board.slug.toLowerCase())) return board.slug
    for (const repo of board.repos) {
      const repoName = repo.split('/').pop()?.toLowerCase()
      if (repoName && candidates.has(repoName)) return board.slug
    }
  }
  return null
}

export function formatCountdown(isoDate: string | null | undefined, nowMs = Date.now()): string {
  if (!isoDate) return ''
  const target = Date.parse(isoDate)
  if (!Number.isFinite(target)) return ''
  const diffSec = Math.max(0, Math.floor((target - nowMs) / 1000))
  if (diffSec < 60) return '<1m'
  const hours = Math.floor(diffSec / 3600)
  const mins = Math.floor((diffSec % 3600) / 60)
  if (hours >= 24) {
    const days = Math.floor(hours / 24)
    return `${days}d${hours % 24}h`
  }
  if (hours > 0) return `${hours}h${mins > 0 ? `${mins}m` : ''}`
  return `${mins}m`
}

export interface StatusBarPresentation {
  fleet: { text: string; tone: 'neutral' | 'accent' | 'warning' | 'danger'; tooltip: string }
  quota: { text: string; tone: 'neutral' | 'accent' | 'warning' | 'danger'; tooltip: string }
}

export interface StatusBarOptions {
  consecutiveFailures?: number
}

export function computeStatusBar(
  snapshot: FleetSnapshot | null,
  error: string | null,
  nowMs = Date.now(),
  opts: StatusBarOptions = {}
): StatusBarPresentation {
  const failureCount = error ? Math.max(1, Math.floor(opts.consecutiveFailures ?? 1)) : 0
  if (!snapshot || failureCount >= STATUS_BAR_OFFLINE_FAILURES) {
    const offlinePrefix =
      failureCount >= STATUS_BAR_OFFLINE_FAILURES
        ? `Agent Fleet offline (${failureCount} failed polls)`
        : 'Agent Fleet error'
    return {
      fleet: {
        text: 'Fleet offline',
        tone: 'danger',
        tooltip: error ? `${offlinePrefix}: ${error.slice(0, 180)}` : 'Board server unreachable'
      },
      quota: {
        text: 'Quota --',
        tone: 'neutral',
        tooltip: 'Waiting for board usage reading'
      }
    }
  }

  const isStale = failureCount >= STATUS_BAR_STALE_FAILURES
  const running = snapshot.runs.filter((r) => isLiveRunState(r.state))
  const openAsks = snapshot.asks.length
  const pendingSecrets = (snapshot.secrets ?? []).length
  const parts: string[] = []
  if (pendingSecrets > 0) {
    parts.push(`${pendingSecrets} ${pendingSecrets === 1 ? 'secret' : 'secrets'}`)
  }
  if (running.length > 0) parts.push(`${running.length} active`)
  if (openAsks > 0) parts.push(`${openAsks} ${openAsks === 1 ? 'ask' : 'asks'}`)
  const baseFleetText = parts.length > 0 ? parts.join(' · ') : 'Fleet idle'
  const fleetText = isStale ? `${baseFleetText} · stale` : baseFleetText

  let fleetTone: 'neutral' | 'accent' | 'warning' | 'danger' = 'neutral'
  if (pendingSecrets > 0) fleetTone = 'danger'
  else if (isStale || openAsks > 0) fleetTone = 'warning'
  else if (running.length > 0) fleetTone = 'accent'

  const doingTotal = snapshot.boards.reduce((s, b) => s + b.counts.doing, 0)
  const reviewTotal = snapshot.boards.reduce((s, b) => s + b.counts.review, 0)
  const secretTooltipPart =
    pendingSecrets > 0
      ? `${pendingSecrets} pending ${pendingSecrets === 1 ? 'secret' : 'secrets'}, `
      : ''
  const baseFleetTooltip = `Agent Fleet: ${secretTooltipPart}${running.length} active runs, ${doingTotal} doing, ${reviewTotal} review, ${openAsks} open asks`
  const fleetTooltip = !error
    ? baseFleetTooltip
    : isStale
      ? `${baseFleetTooltip} · stale (${failureCount} failed polls): ${error.slice(0, 140)}`
      : `${baseFleetTooltip} · last poll failed: ${error.slice(0, 140)}`

  const u = snapshot.usage
  if (!u || (!u.fiveHour && !u.sevenDay)) {
    return {
      fleet: { text: fleetText, tone: fleetTone, tooltip: fleetTooltip },
      quota: { text: 'Quota --', tone: 'neutral', tooltip: 'No Antigravity usage reading yet' }
    }
  }

  const fhPct = u.fiveHour ? Math.round(u.fiveHour.percent) : null
  const sdPct = u.sevenDay ? Math.round(u.sevenDay.percent) : null
  const showFiveHour = fhPct !== null && (fhPct >= 50 || sdPct === null)
  const primaryPct = showFiveHour ? fhPct! : sdPct!
  const primaryReset = showFiveHour
    ? formatCountdown(u.fiveHour?.resetsAt, nowMs)
    : formatCountdown(u.sevenDay?.resetsAt, nowMs)
  const primaryLabel = showFiveHour ? '5h' : 'wk'

  let quotaTone: 'neutral' | 'accent' | 'warning' | 'danger' = 'neutral'
  if (primaryPct >= 90) quotaTone = 'danger'
  else if (primaryPct >= 75) quotaTone = 'warning'

  const quotaText = `${primaryPct}% ${primaryLabel}${primaryReset ? ` · ${primaryReset}` : ''}`
  const formatWindowTooltip = (
    label: string,
    win: { percent: number; resetsAt: string } | null
  ): string | null => {
    if (!win) return null
    const reset = formatCountdown(win.resetsAt, nowMs)
    return `${label}: ${Math.round(win.percent)}%${reset ? ` (resets ${reset})` : ''}`
  }
  const baseQuotaTooltip = [
    formatWindowTooltip('5h', u.fiveHour),
    formatWindowTooltip('7d', u.sevenDay)
  ]
    .filter(Boolean)
    .join(' · ')
  const quotaTooltip = isStale ? `${baseQuotaTooltip} · stale` : baseQuotaTooltip

  return {
    fleet: { text: fleetText, tone: fleetTone, tooltip: fleetTooltip },
    quota: { text: quotaText, tone: quotaTone, tooltip: quotaTooltip }
  }
}

export interface BoardClientOptions {
  httpGet?: HttpJsonGetter
  httpConfig?: BoardHttpConfig | null
  env?: NodeJS.ProcessEnv
  defaultTimeoutMs?: number
  cliConcurrency?: number
  httpConcurrency?: number
  now?: () => number
}

export class BoardClient {
  private readonly httpGetOverride?: HttpJsonGetter
  private readonly explicitHttpConfig?: BoardHttpConfig | null
  private readonly env?: NodeJS.ProcessEnv
  private readonly defaultTimeoutMs: number
  private readonly cliConcurrency: number
  private readonly httpConcurrency: number
  private readonly now: () => number
  private keepAliveTransport: { get: HttpJsonGetter; close: () => void } | null = null

  constructor(
    private readonly runner: CliRunner = defaultCliRunner,
    private readonly home: string = homedir(),
    options: BoardClientOptions = {}
  ) {
    this.httpGetOverride = options.httpGet
    this.explicitHttpConfig = options.httpConfig
    this.env = options.env
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_CLI_TIMEOUT_MS
    this.cliConcurrency = Math.max(1, options.cliConcurrency ?? SNAPSHOT_CLI_CONCURRENCY)
    this.httpConcurrency = Math.max(1, options.httpConcurrency ?? SNAPSHOT_HTTP_CONCURRENCY)
    this.now = options.now ?? Date.now
  }

  close(): void {
    if (this.keepAliveTransport) {
      this.keepAliveTransport.close()
      this.keepAliveTransport = null
    }
  }

  private getHttpGetter(): HttpJsonGetter | null {
    if (this.httpGetOverride) return this.httpGetOverride
    if (this.runner !== defaultCliRunner) return null
    if (!this.keepAliveTransport) {
      this.keepAliveTransport = createKeepAliveHttpTransport(this.httpConcurrency)
    }
    return this.keepAliveTransport.get
  }

  private resolveHttpTransport(): { httpGet: HttpJsonGetter; config: BoardHttpConfig } | null {
    const canUseHttp = Boolean(this.httpGetOverride) || this.runner === defaultCliRunner
    if (!canUseHttp) return null
    const config =
      this.explicitHttpConfig !== undefined
        ? this.explicitHttpConfig
        : resolveBoardHttpConfig(this.home, this.env)
    if (!config) return null
    const httpGet = this.getHttpGetter()
    if (!httpGet) return null
    return { httpGet, config }
  }

  private async withHttpFallback<T>(
    httpFn: (httpGet: HttpJsonGetter, config: BoardHttpConfig) => Promise<T>,
    cliFn: () => Promise<T>,
    signal?: AbortSignal
  ): Promise<T> {
    const transport = this.resolveHttpTransport()
    if (transport) {
      try {
        return await httpFn(transport.httpGet, transport.config)
      } catch (err) {
        if (!signal?.aborted && shouldFallbackToCli(err)) {
          return cliFn()
        }
        throw err
      }
    }
    return cliFn()
  }

  private linkAbortController(signal?: AbortSignal): {
    controller: AbortController
    cleanup: () => void
  } {
    const controller = new AbortController()
    const onParentAbort = () => controller.abort()
    if (signal?.aborted) {
      controller.abort()
    } else {
      signal?.addEventListener('abort', onParentAbort, { once: true })
    }
    return {
      controller,
      cleanup: () => signal?.removeEventListener('abort', onParentAbort)
    }
  }

  async runJson(
    binPath: string,
    args: string[],
    opts: {
      boardHome?: string
      boardUserHome?: string
      isolateAgentEnv?: boolean
      timeoutMs?: number
      signal?: AbortSignal
      positionalArgs?: string[]
    } = {}
  ): Promise<unknown> {
    const bin = expandHome(binPath || '~/.cargo/bin/board', this.home)
    const env: NodeJS.ProcessEnv = { ...process.env }
    if (opts.boardHome) {
      env.BOARD_HOME = expandHome(opts.boardHome, this.home)
      delete env.BOARD_TOKEN
    }
    if (opts.boardUserHome) {
      env.BOARD_USER_HOME = expandHome(opts.boardUserHome, this.home)
    }
    if (opts.isolateAgentEnv) {
      for (const key of AGENT_SESSION_ENV_VARS) {
        delete env[key]
      }
    }
    const sepIdx = args.indexOf('--')
    const optionArgs = sepIdx === -1 ? args : args.slice(0, sepIdx)
    const trailingPositional = [
      ...(sepIdx === -1 ? [] : args.slice(sepIdx + 1)),
      ...(opts.positionalArgs ?? [])
    ]
    const cliArgs = optionArgs.includes('--json') ? [...optionArgs] : [...optionArgs, '--json']
    if (sepIdx !== -1 || trailingPositional.length > 0) {
      cliArgs.push('--', ...trailingPositional)
    }
    const { stdout } = await this.runner(bin, cliArgs, {
      env,
      timeoutMs: opts.timeoutMs ?? this.defaultTimeoutMs,
      signal: opts.signal
    })
    const trimmed = stdout.trim()
    if (!trimmed) return null
    return JSON.parse(trimmed)
  }

  private async fetchUsageViaHttp(
    httpGet: HttpJsonGetter,
    config: BoardHttpConfig,
    signal?: AbortSignal
  ): Promise<unknown> {
    const reqOpts = {
      token: config.token,
      timeoutMs: this.defaultTimeoutMs,
      signal
    }
    try {
      const bucketsRaw = await httpGet(`${config.baseUrl}/v1/usage/buckets`, reqOpts)
      if (Array.isArray(bucketsRaw)) {
        const matched = bucketsRaw.find((item) => {
          const o = asObj(item)
          return asStr(o.provider) === config.quotaProvider && asStr(o.account) === 'default'
        })
        if (matched) {
          const parsed = parseUsage(matched)
          if (parsed) return matched
          return null
        }
      }
    } catch (err) {
      if (signal?.aborted) throw err
      if (!(err instanceof BoardHttpError && err.kind === 'http' && (err.statusCode === 404 || err.statusCode === 405 || err.statusCode === 501))) {
        throw err
      }
    }
    return httpGet(`${config.baseUrl}/v1/usage`, reqOpts)
  }

  private async fetchSnapshotViaHttp(
    httpGet: HttpJsonGetter,
    config: BoardHttpConfig,
    signal?: AbortSignal
  ): Promise<FleetSnapshot> {
    const { controller: pollController, cleanup } = this.linkAbortController(signal)

    const reqOpts = {
      token: config.token,
      timeoutMs: this.defaultTimeoutMs,
      signal: pollController.signal
    }

    const requiredGet = (path: string): Promise<unknown> =>
      httpGet(`${config.baseUrl}${path}`, reqOpts)

    const optionalGet = async <T>(path: string, fallback: T): Promise<unknown | T> => {
      if (pollController.signal.aborted) return fallback
      try {
        return await httpGet(`${config.baseUrl}${path}`, reqOpts)
      } catch {
        return fallback
      }
    }

    try {
      const [
        runsRaw,
        asksRaw,
        boardsRaw,
        activeRunsRaw,
        activeTasksRaw,
        leasesRaw,
        usageRaw,
        devicesRaw
      ] = await runBounded<unknown>(
        [
          () => requiredGet('/v1/runs?limit=40'),
          () => requiredGet('/v1/asks?status=open&limit=40'),
          () => requiredGet('/v1/boards'),
          () => optionalGet(`/v1/runs?active=true&limit=${ACTIVE_RUNS_LIMIT}`, []),
          () => optionalGet('/v1/tasks?status=doing,review&limit=40', []),
          () => optionalGet('/v1/leases', []),
          () =>
            pollController.signal.aborted
              ? Promise.resolve(null)
              : this.fetchUsageViaHttp(httpGet, config, pollController.signal).catch(() => null),
          () => optionalGet('/v1/devices', [])
        ],
        this.httpConcurrency,
        () => pollController.abort()
      )

      return {
        runs: mergeRuns(parseRuns(runsRaw), parseRuns(activeRunsRaw)),
        asks: parseAsks(asksRaw),
        secrets: [],
        boards: parseBoards(boardsRaw),
        feedbackBoard: parseFeedbackBoard(boardsRaw),
        activeTasks: parseTasks(activeTasksRaw),
        leases: parseLeases(leasesRaw),
        usage: parseUsage(usageRaw),
        devices: parseDevices(devicesRaw)
      }
    } finally {
      cleanup()
    }
  }

  private async fetchSnapshotViaCli(binPath: string, signal?: AbortSignal): Promise<FleetSnapshot> {
    const { controller: pollController, cleanup } = this.linkAbortController(signal)

    const requiredCli = (args: string[]): Promise<unknown> =>
      this.runJson(binPath, args, { signal: pollController.signal })

    const optionalCli = async <T>(args: string[], fallback: T): Promise<unknown | T> => {
      if (pollController.signal.aborted) return fallback
      try {
        return await this.runJson(binPath, args, { signal: pollController.signal })
      } catch {
        return fallback
      }
    }

    try {
      const [
        runsRaw,
        asksRaw,
        boardsRaw,
        activeRunsRaw,
        activeTasksRaw,
        leasesRaw,
        usageRaw,
        devicesRaw
      ] = await runBounded<unknown>(
        [
          () => requiredCli(['runs', '--limit', '40']),
          () => requiredCli(['asks', '--status', 'open', '--limit', '40']),
          () => requiredCli(['boards']),
          () => optionalCli(['runs', '--active', '--limit', String(ACTIVE_RUNS_LIMIT)], []),
          () => optionalCli(['ls', '--status', 'doing,review', '--limit', '40'], []),
          () => optionalCli(['leases'], []),
          () => optionalCli(['usage'], null),
          () => optionalCli(['devices'], [])
        ],
        this.cliConcurrency,
        () => pollController.abort()
      )

      return {
        runs: mergeRuns(parseRuns(runsRaw), parseRuns(activeRunsRaw)),
        asks: parseAsks(asksRaw),
        secrets: [],
        boards: parseBoards(boardsRaw),
        feedbackBoard: parseFeedbackBoard(boardsRaw),
        activeTasks: parseTasks(activeTasksRaw),
        leases: parseLeases(leasesRaw),
        usage: parseUsage(usageRaw),
        devices: parseDevices(devicesRaw)
      }
    } finally {
      cleanup()
    }
  }

  async fetchSnapshot(binPath: string, signal?: AbortSignal): Promise<FleetSnapshot> {
    return this.withHttpFallback(
      (httpGet, config) => this.fetchSnapshotViaHttp(httpGet, config, signal),
      () => this.fetchSnapshotViaCli(binPath, signal),
      signal
    )
  }

  async fetchSecrets(
    binPath: string,
    opts: { boardHome: string; signal?: AbortSignal }
  ): Promise<FleetSecretPrompt[]> {
    const raw = await this.runJson(binPath, ['secrets'], {
      boardHome: opts.boardHome,
      isolateAgentEnv: true,
      signal: opts.signal
    })
    return parseSecrets(raw)
  }

  private async fetchBoardDetailViaHttp(
    httpGet: HttpJsonGetter,
    config: BoardHttpConfig,
    board: string,
    signal?: AbortSignal
  ): Promise<{
    tasks: FleetTask[]
    iceboxTasks: FleetTask[]
    recentDone: FleetTask[]
    recentDropped: FleetTask[]
  }> {
    const { controller, cleanup } = this.linkAbortController(signal)
    const reqOpts = {
      token: config.token,
      timeoutMs: this.defaultTimeoutMs,
      signal: controller.signal
    }
    const sinceIso = new Date(this.now() - 30 * 24 * 60 * 60 * 1000).toISOString()

    const openQuery = new URLSearchParams({ board, closed: 'false', limit: '500' }).toString()
    const iceboxQuery = new URLSearchParams({ board, icebox: 'true', limit: '500' }).toString()
    const doneQuery = new URLSearchParams({
      board,
      status: 'done',
      since: sinceIso,
      limit: '200'
    }).toString()
    const droppedQuery = new URLSearchParams({
      board,
      status: 'dropped',
      since: sinceIso,
      limit: '100'
    }).toString()

    const optionalGet = async (path: string): Promise<unknown> => {
      if (controller.signal.aborted) return []
      try {
        return await httpGet(`${config.baseUrl}${path}`, reqOpts)
      } catch {
        return []
      }
    }

    try {
      const [openRaw, iceboxRaw, doneRaw, droppedRaw] = await runBounded<unknown>(
        [
          () => httpGet(`${config.baseUrl}/v1/tasks?${openQuery}`, reqOpts),
          () => optionalGet(`/v1/tasks?${iceboxQuery}`),
          () => optionalGet(`/v1/tasks?${doneQuery}`),
          () => optionalGet(`/v1/tasks?${droppedQuery}`)
        ],
        this.httpConcurrency,
        () => controller.abort()
      )
      return {
        tasks: parseTasks(openRaw),
        iceboxTasks: parseTasks(iceboxRaw),
        recentDone: parseTasks(doneRaw),
        recentDropped: parseTasks(droppedRaw)
      }
    } finally {
      cleanup()
    }
  }

  private async fetchBoardDetailViaCli(
    binPath: string,
    board: string,
    signal?: AbortSignal
  ): Promise<{
    tasks: FleetTask[]
    iceboxTasks: FleetTask[]
    recentDone: FleetTask[]
    recentDropped: FleetTask[]
  }> {
    const { controller, cleanup } = this.linkAbortController(signal)
    const optionalCli = async (args: string[]): Promise<unknown> => {
      if (controller.signal.aborted) return []
      try {
        return await this.runJson(binPath, args, { signal: controller.signal })
      } catch {
        return []
      }
    }

    try {
      const [openRaw, iceboxRaw, doneRaw, droppedRaw] = await runBounded<unknown>(
        [
          () =>
            this.runJson(binPath, ['ls', '--board', board, '--open', '--limit', '500'], {
              signal: controller.signal
            }),
          () => optionalCli(['ls', '--board', board, '--icebox', '--limit', '500']),
          () =>
            optionalCli([
              'ls',
              '--board',
              board,
              '--status',
              'done',
              '--since',
              '30d',
              '--limit',
              '200'
            ]),
          () =>
            optionalCli([
              'ls',
              '--board',
              board,
              '--status',
              'dropped',
              '--since',
              '30d',
              '--limit',
              '100'
            ])
        ],
        this.cliConcurrency,
        () => controller.abort()
      )
      return {
        tasks: parseTasks(openRaw),
        iceboxTasks: parseTasks(iceboxRaw),
        recentDone: parseTasks(doneRaw),
        recentDropped: parseTasks(droppedRaw)
      }
    } finally {
      cleanup()
    }
  }

  async fetchBoardDetail(
    binPath: string,
    board: string,
    signal?: AbortSignal
  ): Promise<{
    tasks: FleetTask[]
    iceboxTasks: FleetTask[]
    recentDone: FleetTask[]
    recentDropped: FleetTask[]
  }> {
    return this.withHttpFallback(
      (httpGet, config) => this.fetchBoardDetailViaHttp(httpGet, config, board, signal),
      () => this.fetchBoardDetailViaCli(binPath, board, signal),
      signal
    )
  }

  private async searchTasksViaHttp(
    httpGet: HttpJsonGetter,
    config: BoardHttpConfig,
    query: string,
    board: string | undefined,
    includeIcebox: boolean,
    limit: string,
    signal?: AbortSignal
  ): Promise<[unknown, unknown]> {
    const mainParams = new URLSearchParams({ q: query, limit })
    if (board) mainParams.set('board', board)

    if (!includeIcebox) {
      const mainRaw = await httpGet(`${config.baseUrl}/v1/tasks?${mainParams.toString()}`, {
        token: config.token,
        timeoutMs: this.defaultTimeoutMs,
        signal
      })
      return [mainRaw, []]
    }

    const iceboxParams = new URLSearchParams(mainParams)
    iceboxParams.set('icebox', 'true')

    const { controller, cleanup } = this.linkAbortController(signal)
    const reqOpts = {
      token: config.token,
      timeoutMs: this.defaultTimeoutMs,
      signal: controller.signal
    }

    try {
      const [mainRaw, iceboxRaw] = await runBounded<unknown>(
        [
          () => httpGet(`${config.baseUrl}/v1/tasks?${mainParams.toString()}`, reqOpts),
          async () => {
            if (controller.signal.aborted) return []
            try {
              return await httpGet(`${config.baseUrl}/v1/tasks?${iceboxParams.toString()}`, reqOpts)
            } catch {
              return []
            }
          }
        ],
        this.httpConcurrency,
        () => controller.abort()
      )
      return [mainRaw, iceboxRaw]
    } finally {
      cleanup()
    }
  }

  private async searchTasksViaCli(
    binPath: string,
    query: string,
    board: string | undefined,
    includeIcebox: boolean,
    limit: string,
    signal?: AbortSignal
  ): Promise<[unknown, unknown]> {
    const baseArgs = ['ls', '--search', query, '--limit', limit]
    if (board) baseArgs.push('--board', board)

    if (!includeIcebox) {
      const mainRaw = await this.runJson(binPath, baseArgs, { signal })
      return [mainRaw, []]
    }

    const iceboxArgs = [...baseArgs, '--icebox']
    const { controller, cleanup } = this.linkAbortController(signal)

    try {
      const [mainRaw, iceboxRaw] = await runBounded<unknown>(
        [
          () => this.runJson(binPath, baseArgs, { signal: controller.signal }),
          async () => {
            if (controller.signal.aborted) return []
            try {
              return await this.runJson(binPath, iceboxArgs, { signal: controller.signal })
            } catch {
              return []
            }
          }
        ],
        this.cliConcurrency,
        () => controller.abort()
      )
      return [mainRaw, iceboxRaw]
    } finally {
      cleanup()
    }
  }

  async searchTasks(
    binPath: string,
    opts: { query: string; board?: string; includeIcebox?: boolean; limit?: number },
    signal?: AbortSignal
  ): Promise<FleetTask[]> {
    const query = opts.query.trim()
    if (!query) return []
    const limit = String(opts.limit ?? 60)
    const includeIcebox = opts.includeIcebox !== false

    const [mainRaw, iceboxRaw] = await this.withHttpFallback(
      (httpGet, config) =>
        this.searchTasksViaHttp(httpGet, config, query, opts.board, includeIcebox, limit, signal),
      () => this.searchTasksViaCli(binPath, query, opts.board, includeIcebox, limit, signal),
      signal
    )

    const seen = new Set<string>()
    const merged: FleetTask[] = []
    for (const task of [...parseTasks(mainRaw), ...parseTasks(iceboxRaw)]) {
      if (!task.id || seen.has(task.id)) continue
      seen.add(task.id)
      merged.push(task)
    }
    return merged
  }

  async fetchAsks(
    binPath: string,
    opts: { status?: string; board?: string; limit?: number } = {},
    signal?: AbortSignal
  ): Promise<FleetAsk[]> {
    const status = opts.status ?? 'open'
    const limit = String(opts.limit ?? 60)
    const raw = await this.withHttpFallback(
      (httpGet, config) => {
        const params = new URLSearchParams()
        if (status && status !== 'all') params.set('status', status)
        if (opts.board) params.set('board', opts.board)
        params.set('limit', limit)
        return httpGet(`${config.baseUrl}/v1/asks?${params.toString()}`, {
          token: config.token,
          timeoutMs: this.defaultTimeoutMs,
          signal
        })
      },
      () => {
        const args = ['asks', '--status', status, '--limit', limit]
        if (opts.board) args.push('--board', opts.board)
        return this.runJson(binPath, args, { signal })
      },
      signal
    )
    return parseAsks(raw)
  }

  private async fetchRunsViaHttp(
    httpGet: HttpJsonGetter,
    config: BoardHttpConfig,
    opts: { board?: string; taskId?: string; limit: string },
    signal?: AbortSignal
  ): Promise<[unknown, unknown]> {
    const { controller, cleanup } = this.linkAbortController(signal)
    const reqOpts = {
      token: config.token,
      timeoutMs: this.defaultTimeoutMs,
      signal: controller.signal
    }
    const recentParams = new URLSearchParams({ limit: opts.limit })
    const activeParams = new URLSearchParams({ active: 'true', limit: String(ACTIVE_RUNS_LIMIT) })
    if (opts.board) {
      recentParams.set('board', opts.board)
      activeParams.set('board', opts.board)
    }
    if (opts.taskId) {
      recentParams.set('task', opts.taskId)
      activeParams.set('task', opts.taskId)
    }

    try {
      const [recentRaw, activeRaw] = await runBounded<unknown>(
        [
          () => httpGet(`${config.baseUrl}/v1/runs?${recentParams.toString()}`, reqOpts),
          async () => {
            if (controller.signal.aborted) return []
            try {
              return await httpGet(`${config.baseUrl}/v1/runs?${activeParams.toString()}`, reqOpts)
            } catch {
              return []
            }
          }
        ],
        this.httpConcurrency,
        () => controller.abort()
      )
      return [recentRaw, activeRaw]
    } finally {
      cleanup()
    }
  }

  private async fetchRunsViaCli(
    binPath: string,
    opts: { board?: string; taskId?: string; limit: string },
    signal?: AbortSignal
  ): Promise<[unknown, unknown]> {
    const recentArgs = ['runs', '--limit', opts.limit]
    const activeArgs = ['runs', '--active', '--limit', String(ACTIVE_RUNS_LIMIT)]
    if (opts.board) {
      recentArgs.push('--board', opts.board)
      activeArgs.push('--board', opts.board)
    }
    if (opts.taskId) {
      recentArgs.push('--task', opts.taskId)
      activeArgs.push('--task', opts.taskId)
    }
    const { controller, cleanup } = this.linkAbortController(signal)

    try {
      const [recentRaw, activeRaw] = await runBounded<unknown>(
        [
          () => this.runJson(binPath, recentArgs, { signal: controller.signal }),
          async () => {
            if (controller.signal.aborted) return []
            try {
              return await this.runJson(binPath, activeArgs, { signal: controller.signal })
            } catch {
              return []
            }
          }
        ],
        this.cliConcurrency,
        () => controller.abort()
      )
      return [recentRaw, activeRaw]
    } finally {
      cleanup()
    }
  }

  async fetchRuns(
    binPath: string,
    opts: { board?: string; taskId?: string; limit?: number } = {},
    signal?: AbortSignal
  ): Promise<FleetRun[]> {
    const limit = String(opts.limit ?? 100)
    const [recentRaw, activeRaw] = await this.withHttpFallback(
      (httpGet, config) =>
        this.fetchRunsViaHttp(
          httpGet,
          config,
          { board: opts.board, taskId: opts.taskId, limit },
          signal
        ),
      () =>
        this.fetchRunsViaCli(
          binPath,
          { board: opts.board, taskId: opts.taskId, limit },
          signal
        ),
      signal
    )
    return mergeRuns(parseRuns(recentRaw), parseRuns(activeRaw))
  }

  async fetchRunLogs(
    binPath: string,
    runId: string,
    limit = DEFAULT_RUN_LOGS_LIMIT,
    signal?: AbortSignal
  ): Promise<FleetRunLogEvent[]> {
    const raw = await this.withHttpFallback(
      (httpGet, config) => {
        const params = new URLSearchParams({ limit: String(limit) })
        return httpGet(
          `${config.baseUrl}/v1/runs/${encodeURIComponent(runId)}/events?${params.toString()}`,
          {
            token: config.token,
            timeoutMs: this.defaultTimeoutMs,
            signal
          }
        )
      },
      () => this.runJson(binPath, ['logs', runId, '--limit', String(limit)], { signal }),
      signal
    )
    return parseRunLogs(raw)
  }

  async fetchTaskDetail(
    binPath: string,
    taskId: string,
    signal?: AbortSignal
  ): Promise<FleetTaskDetail | null> {
    const raw = await this.withHttpFallback(
      (httpGet, config) =>
        httpGet(`${config.baseUrl}/v1/tasks/${encodeURIComponent(taskId)}`, {
          token: config.token,
          timeoutMs: this.defaultTimeoutMs,
          signal
        }),
      () => this.runJson(binPath, ['show', taskId], { signal }),
      signal
    )
    return parseTaskDetail(raw)
  }
}
