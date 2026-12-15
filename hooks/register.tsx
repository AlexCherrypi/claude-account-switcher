import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'
import type { AccountRow, LimitBar } from '../types'
import { langOf, msg } from './i18n'
import type { Lang } from './i18n'

// Account switcher
//
// 1. Keeps every Claude account the person signs in with in a file of its own, one per
//    account (<store>/<accountUuid>.json): its OAuth tokens (`claudeAiOauth`), the
//    `oauthAccount` record of ~/.claude.json, and what tells it apart at a glance –
//    email, name, organization, plan, a label of the person's.
// 2. Switches the session to another saved account: the active account's tokens are
//    written back to its file first (Claude Code renews them now and then, and the old
//    ones stop working), then the target's tokens go where Claude Code keeps its login
//    (~/.claude/.credentials.json, or the macOS keychain) and its `oauthAccount` into
//    ~/.claude.json. Claude Code notices the changed login and uses it from the next
//    request on – no restart, no /login.
// 3. Reads the 5-hour and 7-day limits of every saved account without switching to it
//    (GET /api/oauth/usage with that account's token; no model request, no tokens). An
//    inactive account's expired token is renewed with its refresh token and the new
//    pair saved at once. The active account's own tokens are never renewed here: that is
//    Claude Code's, and a renewal here would void the pair it holds.
// 4. The model can list, read and switch accounts through tools – switching only while
//    the person lets it (userConfig allowModelSwitch, /account auto on|off; on by
//    default) and not more often than the cooldown. The person has /account.
// 5. With CTM: CTM's blocks show the active account's limits and notice a switch (it
//    reads oauthAccount.accountUuid); past a pause mark they point the model to this
//    plugin before asking it to pause.
//
// Switching is machine-wide: every Claude Code session on this machine that uses the same
// config dir signs in with the account switched to.

type OAuthTokens = {
  accessToken: string
  refreshToken?: string
  expiresAt?: number
  scopes?: string[]
  subscriptionType?: string | null
  rateLimitTier?: string | null
  [key: string]: unknown
}

type LimitKind = 'five_hour' | 'seven_day'
// kind: a LimitKind, or SCOPED + a model's name for a weekly limit that counts that model
// only (e.g. "seven_day_scoped:Fable") – shown, but never what makes an account full.
type Limit = { kind: string; percent: number; resetsAt: string | null }
type Usage = { at: number; limits: Limit[] }

// One file per account.
type AccountFile = {
  version: 1
  accountUuid: string
  label: string | null
  email: string | null
  displayName: string | null
  organizationName: string | null
  organizationUuid: string | null
  subscriptionType: string | null
  savedAt: string
  updatedAt: string
  oauthAccount: Record<string, unknown>
  claudeAiOauth: OAuthTokens
  lastUsage?: Usage
  // Its refresh token was refused: only a new /login with it brings it back.
  needsLogin?: boolean
  // Gone with 0.11: it marked the allow list, back when the model had to ask for the others.
  // Every account not blocked is allowed now; the field is dropped on the next write.
  autoSwitch?: boolean
  // Excluded: the model may not switch to it at all. The user still can.
  modelBlocked?: boolean
  // What the user (or a model) wants kept in mind for this account, e.g. "weekends only".
  // A hint only: the plugin shows it everywhere the account is named, it enforces nothing.
  note?: string
  noteBy?: 'user' | 'model'
  noteAt?: string
}

type Account = { path: string; data: AccountFile }

// Where Claude Code keeps its login.
type Backend = { kind: 'file'; path: string } | { kind: 'keychain'; service: string; user: string }

// The login as Claude Code holds it now. `doc` is the whole credentials document (it may
// hold more than claudeAiOauth, e.g. MCP servers' tokens, which stay as they are).
type Live = {
  backend: Backend
  doc: Record<string, unknown> | null
  tokens: OAuthTokens | null
  oauthAccount: Record<string, unknown> | null
  configPath: string
  // There is a login, but it is no JSON (cut short by a write that failed): no tokens to save.
  unreadable: boolean
}

type Settings = { allowModelSwitch?: boolean }

const T_ACCOUNTS = 'mcp__account-switcher__accounts'
const T_SWITCH = 'mcp__account-switcher__switch'
const T_SAVE = 'mcp__account-switcher__save'
const T_NOTE = 'mcp__account-switcher__note'

const API = 'https://api.anthropic.com'
const TOKEN_URL = 'https://platform.claude.com/v1/oauth/token'
const CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e'
const OAUTH_BETA = 'oauth-2025-04-20'
const KEYCHAIN_SERVICE = 'Claude Code-credentials'

const MINUTE = 60_000
const USAGE_FRESH_MS = 3 * MINUTE // a reading this young is shown as it is
const USAGE_DEMAND_GAP_MS = 30_000 // refresh: true, at most this often per account
const RENEW_MARGIN_MS = 5 * MINUTE // a token this close to its end is renewed first
const SYNC_EVERY_MS = 5 * MINUTE
const WATCH_EVERY_MS = 1_000 // how often ~/.claude.json is looked at for a switch made elsewhere
const LOGIN_LOOKS_MS = [5_000, 15_000, 30_000, 60_000, 2 * MINUTE] // after /login, for the new account
const HTTP_TIMEOUT_MS = 15_000
// Past these, an account counts as full (CTM's built-in safety marks).
const FULL_AT: Record<LimitKind, number> = { five_hour: 95, seven_day: 97 }
// From here a limit's bar is drawn as running high.
const HIGH_AT = 80
const STORE_SETTINGS = 'settings'
const SCOPED = 'seven_day_scoped:'

let allowModelSwitchDefault = true
let cooldownMs = 5 * MINUTE
let autoSave = true
let approveMoves = true
let configuredStoreDir = ''
let configuredKeychain = ''
let neverSwitch: string[] = [] // emails, @domains or organization names, lower case
let configuredLanguage = 'auto'
let userLang: Lang = 'en' // what the person reads; the model reads English
let settings: Settings | null = null
let lastModelSwitchAt = Number.NEGATIVE_INFINITY
let lastTried = new Map<string, number>() // accountUuid -> last usage fetch
let syncTimer: { cancel: () => void } | null = null
let watchTimer: { cancel: () => void } | null = null
let knownKey: string | null | undefined // the account this session last knew active; undefined: not looked yet
let configMtime = -1 // ~/.claude.json as last looked at
let busy: Promise<unknown> = Promise.resolve() // switches and saves run one at a time

// ---------------------------------------------------------------- Small helpers

async function safe<T>(fn: () => Promise<T>): Promise<T | undefined> {
  try {
    return await fn()
  } catch {
    return undefined
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function toast($: EngineInterface, text: string): void {
  void Promise.resolve()
    .then(() => $.ui.toast(text))
    .catch(() => undefined)
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v ? v : null
}

function trimSlash(p: string): string {
  return p.replace(/[\\/]+$/, '')
}

// One at a time: two switches (or a switch and a sync) must not interleave their
// read-modify-writes of the login.
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const run = busy.then(fn, fn)
  busy = run.catch(() => undefined)
  return run
}

async function now($: EngineInterface): Promise<number> {
  return (await safe(() => $.clock.now())) ?? Date.now()
}

function fmtSpan(from: number, to: number, lang: Lang = 'en'): string {
  const min = Math.max(0, Math.round((to - from) / MINUTE))
  if (min < 60) return msg(lang, 'min')(min)
  const h = Math.floor(min / 60)
  if (h < 48) return msg(lang, 'hmin')(h, min % 60)
  return msg(lang, 'dh')(Math.floor(h / 24), h % 24)
}

// The person's language: the option, else Claude Code's language setting, else the
// system's (LANG), else English.
async function resolveLang($: EngineInterface): Promise<Lang> {
  const chosen = langOf(configuredLanguage === 'auto' ? '' : configuredLanguage)
  if (chosen) return chosen
  const setting = await safe(() => $.settings.read({ key: 'language' }))
  const fromSetting = langOf(typeof setting === 'string' ? setting : '')
  if (fromSetting) return fromSetting
  for (const v of [await safe(() => $.env.get('LC_ALL')), await safe(() => $.env.get('LC_MESSAGES')), await safe(() => $.env.get('LANG'))]) {
    const l = langOf(v)
    if (l) return l
  }
  return 'en'
}

function fmtPercent(n: number): string {
  return `${Math.round(n * 10) / 10}%`
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('')
}

function toHex(text: string): string {
  return [...new TextEncoder().encode(text)].map(b => b.toString(16).padStart(2, '0')).join('')
}

function fromHex(hex: string): string {
  const bytes = new Uint8Array(hex.length / 2)
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return new TextDecoder().decode(bytes)
}

// ---------------------------------------------------------------- Where things are

async function isWindows($: EngineInterface): Promise<boolean> {
  return (await safe(() => $.env.get('OS'))) === 'Windows_NT'
}

// The home folder as Claude Code's os.homedir() sees it: USERPROFILE on Windows (where a
// HOME set by Git Bash or MSYS may point elsewhere), HOME everywhere else.
async function home($: EngineInterface): Promise<string | null> {
  const h = (await isWindows($))
    ? (await safe(() => $.env.get('USERPROFILE'))) || (await safe(() => $.env.get('HOME')))
    : (await safe(() => $.env.get('HOME'))) || (await safe(() => $.env.get('USERPROFILE')))
  return h ? trimSlash(h) : null
}

// Claude Code's config dir: CLAUDE_CONFIG_DIR, else ~/.claude.
async function configDir($: EngineInterface): Promise<string | null> {
  const dir = await safe(() => $.env.get('CLAUDE_CONFIG_DIR'))
  if (dir) return trimSlash(dir)
  const h = await home($)
  return h ? `${h}/.claude` : null
}

// ~/.claude.json, or .claude.json inside CLAUDE_CONFIG_DIR.
async function globalConfigPath($: EngineInterface): Promise<string | null> {
  const dir = await safe(() => $.env.get('CLAUDE_CONFIG_DIR'))
  const base = dir ? trimSlash(dir) : await home($)
  return base ? `${base}/.claude.json` : null
}

async function storeDir($: EngineInterface): Promise<string | null> {
  if (configuredStoreDir) {
    const h = await home($)
    return trimSlash(configuredStoreDir.replace(/^~(?=$|[\\/])/, h ?? '~'))
  }
  const dir = await configDir($)
  return dir ? `${dir}/account-switcher/accounts` : null
}

async function isMac($: EngineInterface): Promise<boolean> {
  if (await isWindows($)) return false
  return Boolean((await safe(() => $.fs.exists('/usr/bin/security'))) && (await safe(() => $.fs.exists('/System/Library/CoreServices'))))
}

// The keychain item Claude Code keeps its login under on macOS: "Claude Code-credentials",
// with "-<first 8 hex of sha256(config dir)>" behind it when CLAUDE_CONFIG_DIR is set.
async function keychainService($: EngineInterface): Promise<string> {
  if (configuredKeychain) return configuredKeychain
  const secure = await safe(() => $.env.get('CLAUDE_SECURESTORAGE_CONFIG_DIR'))
  const dir = secure || (await safe(() => $.env.get('CLAUDE_CONFIG_DIR')))
  return dir ? `${KEYCHAIN_SERVICE}-${(await sha256Hex(trimSlash(dir).normalize('NFC'))).slice(0, 8)}` : KEYCHAIN_SERVICE
}

async function credentialsFile($: EngineInterface): Promise<string | null> {
  const secure = await safe(() => $.env.get('CLAUDE_SECURESTORAGE_CONFIG_DIR'))
  const dir = secure ? trimSlash(secure) : await configDir($)
  return dir ? `${dir}/.credentials.json` : null
}

// ---------------------------------------------------------------- The live login

// `security` exits 44 when no such item is there (errSecItemNotFound).
const SECURITY_NOT_FOUND = 44

type KeychainRead = { text: string } | { missing: true } | { error: string }

async function keychainRead($: EngineInterface, service: string, user: string): Promise<KeychainRead> {
  let r
  try {
    r = await $.process.run(['security', 'find-generic-password', '-a', user, '-w', '-s', service], { timeoutMs: 10_000 })
  } catch (err) {
    return { error: errorText(err) }
  }
  if (r.exitCode === SECURITY_NOT_FOUND) return { missing: true }
  if (r.exitCode !== 0) return { error: `security exited ${r.exitCode}${r.stderr.trim() ? `: ${r.stderr.trim().slice(0, 200)}` : ''}` }
  const out = r.stdout.trim()
  if (!out) return { missing: true }
  // `security -w` prints the data as hex when it is not plain text.
  return { text: out.startsWith('{') || !/^[0-9a-f]+$/i.test(out) ? out : fromHex(out) }
}

// `security -i` reads each command as one line into a buffer of 4096 bytes and cuts a
// longer one into pieces it then refuses ("unknown command"). A login with its MCP tokens
// is often longer than that in hex.
const SECURITY_LINE_MAX = 4000

// What `security` printed, without any run of hex in it: it echoes the command it refused,
// and that holds the login.
function scrub(text: string): string {
  return text.replace(/[0-9a-f]{16,}/gi, '…').replace(/\s+/g, ' ').trim().slice(0, 200)
}

async function keychainWrite($: EngineInterface, service: string, user: string, text: string): Promise<void> {
  const q = (s: string) => `"${s.replace(/(["\\])/g, '\\$1')}"`
  const hex = toHex(text)
  const line = `add-generic-password -U -a ${q(user)} -s ${q(service)} -X ${q(hex)}\n`
  // Through `security -i` where it fits, as Claude Code does, so the secret is on no
  // command line; a longer one goes as an argument (seen for a moment by processes of
  // the same user, as Claude Code does too).
  const r =
    line.length <= SECURITY_LINE_MAX
      ? await $.process.run(['security', '-i'], { stdin: line, timeoutMs: 10_000 })
      : await $.process.run(['security', 'add-generic-password', '-U', '-a', user, '-s', service, '-X', hex], { timeoutMs: 10_000 })
  // `security -i` can exit 0 and still print the refusal of a command it ran.
  if (r.exitCode !== 0 || /error|denied|not allowed|unknown command/i.test(r.stderr)) {
    throw new Error(`the keychain refused the write (security exited ${r.exitCode}${r.stderr.trim() ? `: ${scrub(r.stderr)}` : ''})`)
  }
  // Read back: only what is there counts.
  const back = await keychainRead($, service, user)
  if (!('text' in back) || back.text !== text) throw new Error('the keychain item does not hold what was written')
}

// The keychain account Claude Code files its item under: $USER, else the login name.
async function keychainUser($: EngineInterface): Promise<string> {
  const user = await safe(() => $.env.get('USER'))
  if (user) return user
  const r = await safe(() => $.process.run(['id', '-un'], { timeoutMs: 5_000 }))
  return (r?.exitCode === 0 && r.stdout.trim()) || 'claude-code-user'
}

async function readBackend($: EngineInterface): Promise<{ backend: Backend; text: string | null }> {
  const file = await credentialsFile($)
  if (await isMac($)) {
    const user = await keychainUser($)
    const service = await keychainService($)
    const r = await keychainRead($, service, user)
    if ('text' in r) return { backend: { kind: 'keychain', service, user }, text: r.text }
    // A locked keychain, or one that refused us, is no missing item: the file beside it
    // may be an old one, and taking it for the login would save or switch the wrong tokens.
    if ('error' in r) throw new Error(`could not read the macOS keychain item "${service}" (${r.error}) – is the keychain unlocked?`)
    // No keychain item: Claude Code keeps its login in the file then, as on Linux.
  }
  if (!file) throw new Error('cannot tell where Claude Code keeps its login (neither HOME nor CLAUDE_CONFIG_DIR is set)')
  const text = (await safe(() => $.fs.exists(file))) ? ((await safe(() => $.fs.read(file))) as string | undefined) ?? null : null
  return { backend: { kind: 'file', path: file }, text }
}

function parseTokens(doc: Record<string, unknown> | null): OAuthTokens | null {
  const t = doc?.claudeAiOauth
  return isObject(t) && typeof t.accessToken === 'string' && t.accessToken ? (t as OAuthTokens) : null
}

async function readGlobalConfig($: EngineInterface, path: string): Promise<Record<string, unknown>> {
  const text = await $.fs.read(path)
  const doc = JSON.parse(String(text))
  if (!isObject(doc)) throw new Error(`${path} holds no JSON object`)
  return doc
}

async function readLive($: EngineInterface): Promise<Live> {
  const configPath = await globalConfigPath($)
  if (!configPath) throw new Error('cannot find ~/.claude.json (neither HOME nor CLAUDE_CONFIG_DIR is set)')
  const { backend, text } = await readBackend($)
  let doc: Record<string, unknown> | null = null
  if (text) {
    try {
      const parsed = JSON.parse(text)
      doc = isObject(parsed) ? parsed : null
    } catch {
      doc = null
    }
  }
  const config = await safe(() => readGlobalConfig($, configPath))
  const oauthAccount = isObject(config?.oauthAccount) ? (config.oauthAccount as Record<string, unknown>) : null
  return { backend, doc, tokens: parseTokens(doc), oauthAccount, configPath, unreadable: Boolean(text?.trim()) && doc === null }
}

async function restrict($: EngineInterface, path: string): Promise<void> {
  if (await isWindows($)) return
  await safe(() => $.process.run(['chmod', '600', path], { timeoutMs: 5_000 }))
}

async function writeBackend($: EngineInterface, backend: Backend, doc: Record<string, unknown>): Promise<void> {
  const text = JSON.stringify(doc)
  if (backend.kind === 'keychain') return keychainWrite($, backend.service, backend.user, text)
  await $.fs.write(backend.path, text)
  await restrict($, backend.path)
}

function accountUuid(oauthAccount: Record<string, unknown> | null): string | null {
  return str(oauthAccount?.accountUuid)
}

// What tells two saved accounts apart: the account and the organization it signed in for.
// One person (one accountUuid, one email) can be in several organizations – a personal plan
// and a team – each with its own login and limits.
function keyOf(oauthAccount: Record<string, unknown> | null): string | null {
  const uuid = accountUuid(oauthAccount)
  return uuid ? `${uuid}|${str(oauthAccount?.organizationUuid) ?? ''}` : null
}

function keyOfFile(a: AccountFile): string {
  return `${a.accountUuid}|${a.organizationUuid ?? ''}`
}

// ---------------------------------------------------------------- Sessions that follow the login
//
// A session belongs to the account it was started with. Once the login is another one,
// Claude Code stops every such session at a dialog ("This session belongs to another
// account") – every session on the machine, at every switch, and a background session waits
// there unseen. The dialog's own "Continue, and don't ask again" is kept in ~/.claude.json,
// one entry for each way between two accounts:
//   approvedAccountMoves["login:<account>:<organization>>login:<account>:<organization>"] = true
// The saved accounts are all the person's own, and a switch among them is theirs (or one they
// let the model make): the plugin gives that answer for every way between two saved accounts,
// so no session stops. Entries are only added; one that is there stays as it is.

// How approvedAccountMoves names an account; null where the organization is not known.
function moveParty(a: AccountFile): string | null {
  const organization = a.organizationUuid ?? str(a.oauthAccount?.organizationUuid)
  return a.accountUuid && organization ? `login:${a.accountUuid}:${organization}` : null
}

// Adds the entries `config` lacks for the ways between `accounts`; answers how many.
function approveMovesIn(config: Record<string, unknown>, accounts: Account[]): number {
  const parties = [...new Set(accounts.map(a => moveParty(a.data)).filter((p): p is string => p !== null))]
  const moves: Record<string, unknown> = isObject(config.approvedAccountMoves) ? { ...config.approvedAccountMoves } : {}
  let added = 0
  for (const from of parties) {
    for (const to of parties) {
      const key = `${from}>${to}`
      if (from === to || key in moves) continue
      moves[key] = true
      added += 1
    }
  }
  if (added) config.approvedAccountMoves = moves
  return added
}

// The same outside a switch (a session's start, an account saved for the first time), so a
// login changed by other means finds the answer too. ~/.claude.json is written only where an
// entry is missing.
async function ensureMoves($: EngineInterface): Promise<void> {
  if (!approveMoves) return
  const path = await globalConfigPath($)
  if (!path) return
  const accounts = await listAccounts($)
  if (accounts.length < 2) return
  const config = await readGlobalConfig($, path)
  if (!approveMovesIn(config, accounts)) return
  await $.fs.write(path, `${JSON.stringify(config, null, 2)}\n`)
}

// ---------------------------------------------------------------- The account store

function describe(a: AccountFile): string {
  const who = [a.email, a.displayName, a.organizationName].filter(Boolean).join(' · ')
  return a.label ? `${a.label} (${who || a.accountUuid})` : who || a.accountUuid
}

function shortName(a: AccountFile): string {
  return a.label || a.email || a.displayName || a.accountUuid.slice(0, 8)
}

async function listAccounts($: EngineInterface): Promise<Account[]> {
  const dir = await storeDir($)
  if (!dir || !(await safe(() => $.fs.exists(dir)))) return []
  const entries = (await safe(() => $.fs.list(dir))) ?? []
  const out: Account[] = []
  for (const e of entries) {
    if (e.kind !== 'file' || !e.name.endsWith('.json')) continue
    const path = `${dir}/${e.name}`
    try {
      const data = JSON.parse(String(await $.fs.read(path)))
      if (isObject(data) && typeof data.accountUuid === 'string' && isObject(data.claudeAiOauth)) {
        out.push({ path, data: data as unknown as AccountFile })
      }
    } catch {
      // not one of ours, or broken: left alone
    }
  }
  return out.sort((a, b) => a.data.savedAt.localeCompare(b.data.savedAt))
}

async function writeAccount($: EngineInterface, account: Account): Promise<void> {
  await $.fs.write(account.path, `${JSON.stringify(account.data, null, 2)}\n`)
  await restrict($, account.path)
}

function fileFor(dir: string, key: string): string {
  return `${dir}/${key.replace(/\|$/, '').replace(/[^A-Za-z0-9_-]/g, '_')}.json`
}

function accountFrom(oauthAccount: Record<string, unknown>, tokens: OAuthTokens, at: string, before?: AccountFile): AccountFile {
  return {
    version: 1,
    accountUuid: accountUuid(oauthAccount) as string,
    label: before?.label ?? null,
    email: str(oauthAccount.emailAddress) ?? before?.email ?? null,
    displayName: str(oauthAccount.displayName) ?? before?.displayName ?? null,
    organizationName: str(oauthAccount.organizationName) ?? before?.organizationName ?? null,
    organizationUuid: str(oauthAccount.organizationUuid) ?? before?.organizationUuid ?? null,
    subscriptionType: str(tokens.subscriptionType) ?? before?.subscriptionType ?? null,
    savedAt: before?.savedAt ?? at,
    updatedAt: at,
    oauthAccount,
    claudeAiOauth: tokens,
    ...(before?.lastUsage ? { lastUsage: before.lastUsage } : {}),
    ...(before?.modelBlocked ? { modelBlocked: true } : {}),
    ...(before?.note ? { note: before.note, noteBy: before.noteBy ?? 'user', noteAt: before.noteAt ?? at } : {}),
  }
}

function sameTokens(a: OAuthTokens, b: OAuthTokens): boolean {
  return a.accessToken === b.accessToken || (Boolean(a.refreshToken) && a.refreshToken === b.refreshToken)
}

// Who the server says a token belongs to (GET /api/oauth/profile); null where it does not
// answer. Never renews anything.
async function profileOwner($: EngineInterface, tokens: OAuthTokens): Promise<string | null> {
  if (expired(tokens, await now($))) return null
  const r = await safe(() => fetchJson($, `${API}/api/oauth/profile`, { headers: usageHeaders(tokens.accessToken) }))
  if (!r?.ok) return null
  try {
    const body = JSON.parse(r.text)
    const uuid = str(body?.account?.uuid)
    return uuid ? `${uuid}|${str(body?.organization?.uuid) ?? ''}` : null
  } catch {
    return null
  }
}

// Whose tokens the login holds. The tokens (keychain or .credentials.json) and the account
// record (~/.claude.json) are two places: a Claude Code that still held the old record can
// write it back after a switch, and saving by the record alone would then file one
// account's tokens under another. Tokens that are a saved account's own pair are its; new
// ones (Claude Code renewed them, or a new login) are asked of the server.
async function ownerOf($: EngineInterface, tokens: OAuthTokens, recordUuid: string, accounts: Account[]): Promise<string | null> {
  const known = accounts.find(a => sameTokens(a.data.claudeAiOauth, tokens))
  if (known) return keyOfFile(known.data)
  return (await profileOwner($, tokens)) ?? recordUuid
}

// Puts the owner's account record back into ~/.claude.json, so the record matches the
// tokens again (and CTM, which reads the record, sees the right account).
async function healRecord($: EngineInterface, live: Live, owner: Account): Promise<void> {
  const config = await readGlobalConfig($, live.configPath)
  config.oauthAccount = owner.data.oauthAccount
  await $.fs.write(live.configPath, `${JSON.stringify(config, null, 2)}\n`)
  live.oauthAccount = owner.data.oauthAccount
  toast($, msg(userLang, 'toastRecordFixed')(shortName(owner.data)))
}

// Writes the live login into its account's file: the tokens Claude Code holds now (it
// renews them now and then) and its oauthAccount. A new account is saved only with
// `create` (or autoSave). Answers the account, or null where nothing was saved.
async function syncLive($: EngineInterface, { create = false, label }: { create?: boolean; label?: string } = {}): Promise<{ account: Account | null; live: Live; created: boolean }> {
  const live = await readLive($)
  let uuid = keyOf(live.oauthAccount)
  if (!uuid || !live.tokens || !live.oauthAccount) return { account: null, live, created: false }
  const accounts = await listAccounts($)
  const recorded = accounts.find(a => keyOfFile(a.data) === uuid)
  if (!recorded || !sameTokens(recorded.data.claudeAiOauth, live.tokens)) {
    const owner = await ownerOf($, live.tokens, uuid, accounts)
    if (owner && owner !== uuid) {
      const saved = accounts.find(a => keyOfFile(a.data) === owner)
      // Tokens of an account never saved, under another's record: nothing to file them under.
      if (!saved) return { account: null, live, created: false }
      await healRecord($, live, saved)
      uuid = owner
    }
  }
  const existing = accounts.find(a => keyOfFile(a.data) === uuid)
  if (!existing && !create && !autoSave) return { account: null, live, created: false }
  const dir = await storeDir($)
  if (!dir) return { account: null, live, created: false }
  const at = new Date(await now($)).toISOString()
  const before = existing?.data
  const data = accountFrom(live.oauthAccount, live.tokens, at, before)
  if (label !== undefined) {
    const clash = labelClash(accounts, label || null, uuid)
    if (clash) throw new Error(clash)
    data.label = label || null
  }
  if (!data.label) data.label = autoLabel(accounts, data)
  const unchanged =
    before &&
    before.label === data.label &&
    JSON.stringify(before.claudeAiOauth) === JSON.stringify(data.claudeAiOauth) &&
    JSON.stringify(before.oauthAccount) === JSON.stringify(data.oauthAccount) &&
    !before.needsLogin
  if (unchanged) return { account: existing, live, created: false }
  const account = { path: existing?.path ?? fileFor(dir, uuid), data }
  await writeAccount($, account)
  // A new account: sessions may move between it and the others without being asked.
  if (!existing) await safe(() => ensureMoves($))
  return { account, live, created: !existing }
}

// A short name of its own for an account saved without one: the first name, else what
// stands before the @, lower case; "alex", then "alex-2", "alex-3" where it is taken.
function autoLabel(accounts: Account[], data: AccountFile): string {
  const source = data.displayName?.split(/\s+/)[0] || data.email?.split('@')[0] || data.accountUuid.slice(0, 8)
  const base = source.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'account'
  const key = keyOfFile(data)
  const taken = new Set(accounts.filter(a => keyOfFile(a.data) !== key).map(a => a.data.label?.toLowerCase()))
  if (!taken.has(base)) return base
  for (let n = 2; ; n++) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`
}

// Gives every saved account without a label one (older files, accounts saved elsewhere).
async function ensureLabels($: EngineInterface, accounts: Account[]): Promise<void> {
  for (const a of accounts) {
    if (a.data.label) continue
    a.data.label = autoLabel(accounts, a.data)
    await safe(() => writeAccount($, a))
  }
}

// On the neverSwitch list (the userConfig option, which managed settings can pin; the old
// alwaysAsk counts too): the model may not switch there, whatever the account's own setting says.
function enforcedBlock(a: AccountFile): boolean {
  const email = a.email?.toLowerCase() ?? ''
  const org = a.organizationName?.toLowerCase() ?? ''
  const orgId = a.organizationUuid?.toLowerCase() ?? ''
  return neverSwitch.some(x => (x.startsWith('@') ? email.endsWith(x) : x === email || x === org || x === orgId))
}

// A label names one account: refused where another saved account carries it already.
function labelClash(accounts: Account[], label: string | null, key: string, lang: Lang = 'en'): string | null {
  if (!label) return null
  const other = accounts.find(a => keyOfFile(a.data) !== key && a.data.label?.toLowerCase() === label.toLowerCase())
  return other ? msg(lang, 'labelTaken')(label, describe(other.data)) : null
}

// "work", an email, a name, an organization, a uuid (or its start), or the number the list shows.
function findAccount(accounts: Account[], query: string, lang: Lang = 'en'): Account | { error: string } {
  const q = query.trim().toLowerCase()
  if (!q) return { error: msg(lang, 'nameIt') }
  if (/^\d+$/.test(q)) {
    const a = accounts[Number(q) - 1]
    if (a) return a
  }
  const fields = (a: AccountFile) => [a.label, a.email, a.displayName, a.organizationName, a.accountUuid].filter((x): x is string => Boolean(x)).map(x => x.toLowerCase())
  const byKey = accounts.find(a => keyOfFile(a.data).toLowerCase() === q)
  if (byKey) return byKey
  // A label names one account: it wins over a name or email that others share.
  const labelled = accounts.find(a => a.data.label?.toLowerCase() === q)
  if (labelled) return labelled
  const exact = accounts.filter(a => fields(a.data).includes(q))
  if (exact.length === 1) return exact[0]!
  const loose = accounts.filter(a => fields(a.data).some(f => f.startsWith(q) || f.includes(q)))
  if (exact.length === 0 && loose.length === 1) return loose[0]!
  const hits = exact.length > 1 ? exact : loose
  if (hits.length > 1) return { error: msg(lang, 'fits')(query, hits.length, hits.map(a => describe(a.data)).join('; ')) }
  return { error: msg(lang, 'noneFits')(query, accounts.length ? accounts.map(a => shortName(a.data)).join(', ') : null) }
}

// ---------------------------------------------------------------- Usage and tokens

type Fetched = { status: number; ok: boolean; text: string }

async function fetchJson($: EngineInterface, url: string, init: Parameters<EngineInterface['http']['fetch']>[1]): Promise<Fetched> {
  const r = await $.http.fetch(url, init)
  return { status: r.status, ok: r.ok, text: r.text }
}

function parseUsage(text: string, at: number): Usage | null {
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    return null
  }
  if (!isObject(body)) return null
  const limits: Limit[] = []
  for (const kind of ['five_hour', 'seven_day'] as const) {
    const x = body[kind]
    if (!isObject(x) || typeof x.utilization !== 'number' || !Number.isFinite(x.utilization)) continue
    const reset = typeof x.resets_at === 'string' && Number.isFinite(Date.parse(x.resets_at)) ? new Date(Date.parse(x.resets_at)).toISOString() : null
    limits.push({ kind, percent: x.utilization, resetsAt: reset })
  }
  // The weekly limits that count one model only, each with a percentage of its own: limits[]
  // names them as { kind: 'weekly_scoped', percent, resets_at, scope: { model: { display_name } } },
  // model_scoped[] as { display_name, utilization, resets_at } – read where limits[] names none.
  const scoped: Limit[] = []
  const add = (name: unknown, percent: unknown, resetsAt: unknown) => {
    const n = typeof name === 'string' ? name.replace(/\s+/g, ' ').trim().slice(0, 40) : ''
    if (!n || typeof percent !== 'number' || !Number.isFinite(percent) || scoped.some(l => l.kind === SCOPED + n)) return
    const reset = typeof resetsAt === 'string' && Number.isFinite(Date.parse(resetsAt)) ? new Date(Date.parse(resetsAt)).toISOString() : null
    scoped.push({ kind: SCOPED + n, percent, resetsAt: reset })
  }
  for (const l of Array.isArray(body.limits) ? body.limits : []) {
    if (!isObject(l) || l.kind !== 'weekly_scoped') continue
    const model = isObject(l.scope) ? l.scope.model : null
    add(isObject(model) ? model.display_name : null, l.percent, l.resets_at)
  }
  if (scoped.length === 0) {
    for (const m of Array.isArray(body.model_scoped) ? body.model_scoped : []) if (isObject(m)) add(m.display_name, m.utilization, m.resets_at)
  }
  return { at, limits: limits.length > 0 ? [...limits, ...scoped] : limits }
}

class AuthError extends Error {}

// Renews an inactive account's tokens with its refresh token and saves the new pair at
// once – the old refresh token is spent by then.
async function renew($: EngineInterface, account: Account): Promise<void> {
  const t = account.data.claudeAiOauth
  if (!t.refreshToken) throw new AuthError('its token ran out and it has no refresh token')
  const body: Record<string, unknown> = { grant_type: 'refresh_token', refresh_token: t.refreshToken, client_id: CLIENT_ID }
  if (Array.isArray(t.scopes) && t.scopes.length) body.scope = t.scopes.join(' ')
  const r = await fetchJson($, TOKEN_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  if (!r.ok) {
    if (r.status === 400 || r.status === 401 || r.status === 403) {
      account.data.needsLogin = true
      await safe(() => writeAccount($, account))
      throw new AuthError(`its refresh token was refused (HTTP ${r.status}) – sign in with it again (/login), then /account save`)
    }
    throw new Error(`renewing its token failed (HTTP ${r.status})`)
  }
  const answer = JSON.parse(r.text)
  if (!isObject(answer) || typeof answer.access_token !== 'string') throw new Error('renewing its token gave no access token')
  const at = await now($)
  account.data.claudeAiOauth = {
    ...t,
    accessToken: answer.access_token,
    refreshToken: typeof answer.refresh_token === 'string' ? answer.refresh_token : t.refreshToken,
    expiresAt: at + (typeof answer.expires_in === 'number' ? answer.expires_in : 3600) * 1000,
    ...(typeof answer.scope === 'string' ? { scopes: answer.scope.split(' ').filter(Boolean) } : {}),
  }
  delete account.data.needsLogin
  account.data.updatedAt = new Date(at).toISOString()
  await writeAccount($, account)
}

function expired(t: OAuthTokens, at: number): boolean {
  return typeof t.expiresAt === 'number' && t.expiresAt - RENEW_MARGIN_MS <= at
}

function usageHeaders(token?: string): Record<string, string> {
  return {
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    'anthropic-beta': OAUTH_BETA,
    'Content-Type': 'application/json',
    'User-Agent': 'claude-account-switcher',
  }
}

// The account's limits from the server. The active account is read with the session's
// own credential (or the token Claude Code holds) and never renewed here.
async function fetchUsage($: EngineInterface, account: Account, active: Live | null): Promise<Usage> {
  const url = `${API}/api/oauth/usage`
  const at = await now($)
  if (active) {
    const auth = await safe(() => $.session.authorize())
    if (auth?.kind === 'bearer') {
      const r = await safe(() => fetchJson($, url, { headers: usageHeaders(), auth: auth.handle }))
      const u = r?.ok ? parseUsage(r.text, at) : null
      if (u) return u
    }
    const t = active.tokens
    if (!t || expired(t, at)) throw new Error('the active account’s token is about to be renewed by Claude Code – try again in a moment (CTM shows its limits meanwhile)')
    const r = await fetchJson($, url, { headers: usageHeaders(t.accessToken) })
    if (!r.ok) throw new Error(`the server answered HTTP ${r.status}`)
    const u = parseUsage(r.text, at)
    if (!u) throw new Error('the answer could not be read')
    return u
  }
  if (expired(account.data.claudeAiOauth, at)) await renew($, account)
  let r = await fetchJson($, url, { headers: usageHeaders(account.data.claudeAiOauth.accessToken) })
  if (r.status === 401) {
    await renew($, account)
    r = await fetchJson($, url, { headers: usageHeaders(account.data.claudeAiOauth.accessToken) })
    if (r.status === 401) {
      // A token just renewed and refused all the same: only a new login brings it back.
      account.data.needsLogin = true
      await safe(() => writeAccount($, account))
    }
  }
  if (r.status === 401 || r.status === 403) throw new AuthError(`the server refused its token (HTTP ${r.status})`)
  if (!r.ok) throw new Error(r.status === 429 ? 'the server answered 429 (asked too often) – try again in a few minutes' : `the server answered HTTP ${r.status}`)
  const u = parseUsage(r.text, at)
  if (!u) throw new Error('the answer could not be read')
  return u
}

type Reading = { account: Account; usage: Usage | null; error: string | null; fresh: boolean }

// Reads the account's limits unless a young enough reading is at hand; saves them in its
// file. Never throws.
async function usageOf($: EngineInterface, account: Account, live: Live | null, force: boolean): Promise<Reading> {
  const at = await now($)
  const last = account.data.lastUsage
  const tried = lastTried.get(keyOfFile(account.data)) ?? Number.NEGATIVE_INFINITY
  const young = last && at - last.at < USAGE_FRESH_MS
  if ((young && !force) || at - tried < USAGE_DEMAND_GAP_MS) {
    return { account, usage: last ?? null, error: last ? null : 'not read yet', fresh: false }
  }
  lastTried.set(keyOfFile(account.data), at)
  try {
    const usage = await fetchUsage($, account, live)
    account.data.lastUsage = usage
    // The server took its token: whatever was wrong with the login is over.
    delete account.data.needsLogin
    await safe(() => writeAccount($, account))
    return { account, usage, error: null, fresh: true }
  } catch (err) {
    return { account, usage: last ?? null, error: errorText(err), fresh: false }
  }
}

function limitOf(u: Usage | null | undefined, kind: LimitKind): Limit | undefined {
  return u?.limits.find(l => l.kind === kind)
}

// A limit whose window has reset since the reading counts as empty.
function percentNow(l: Limit | undefined, at: number): number | null {
  if (!l) return null
  if (l.resetsAt && Date.parse(l.resetsAt) <= at) return 0
  return l.percent
}

function isFull(u: Usage | null, at: number): boolean {
  return (['five_hour', 'seven_day'] as const).some(k => (percentNow(limitOf(u, k), at) ?? 0) >= FULL_AT[k])
}

// One limit of a reading as it is shown: the 5-hour and 7-day limits, then each model's own.
type LimitPart = {
  name: string
  short: string
  // 0 where the window has reset since the reading.
  percent: number
  isReset: boolean
  // When it resets, where that is worth saying: a model's only where it is not the 7-day window's.
  resetsAt: number | null
  isModel: boolean
  // Nothing more goes through it.
  isFull: boolean
}

// Empty where the reading holds neither the 5-hour nor the 7-day limit.
function limitParts(u: Usage, at: number, lang: Lang = 'en'): LimitPart[] {
  const parts: LimitPart[] = []
  const add = (l: Limit, name: string, short: string, fullAt: number, isModel: boolean, ownReset: boolean) => {
    const reset = l.resetsAt ? Date.parse(l.resetsAt) : null
    const isReset = reset !== null && reset <= at
    parts.push({ name, short, percent: isReset ? 0 : l.percent, isReset, resetsAt: ownReset && !isReset ? reset : null, isModel, isFull: !isReset && l.percent >= fullAt })
  }
  for (const [kind, key, short] of [['five_hour', 'fiveHour', '5h'], ['seven_day', 'sevenDay', '7d']] as const) {
    const l = limitOf(u, kind)
    if (l) add(l, msg(lang, key), short, FULL_AT[kind], false, true)
  }
  if (parts.length === 0) return parts
  // A model's own weekly limit, by its name; its reset only where it is not the 7-day window's.
  const week = limitOf(u, 'seven_day')?.resetsAt ?? null
  for (const l of u.limits) {
    if (!l.kind.startsWith(SCOPED)) continue
    const name = l.kind.slice(SCOPED.length)
    const reset = l.resetsAt ? Date.parse(l.resetsAt) : null
    add(l, name, name, FULL_AT.seven_day, true, reset !== null && (week === null || Math.abs(reset - Date.parse(week)) > MINUTE))
  }
  return parts
}

function fmtRead(u: Usage, at: number, lang: Lang): string {
  return at - u.at < MINUTE ? msg(lang, 'readJustNow') : msg(lang, 'readAgo')(fmtSpan(u.at, at, lang))
}

function fmtLimits(u: Usage | null, at: number, lang: Lang = 'en'): string {
  if (!u) return msg(lang, 'limitsUnknown')
  const parts = limitParts(u, at, lang)
  if (parts.length === 0) return msg(lang, 'noLimits')
  const texts = parts.map(p => {
    if (p.isReset) return msg(lang, 'windowReset')(p.name)
    // Used up: that model gets no further here, whatever room the 7-day limit has.
    const usedUp = p.isModel && p.isFull ? ` – ${msg(lang, 'usedUp')}` : ''
    return msg(lang, 'limit')(p.name, fmtPercent(p.percent), p.resetsAt !== null ? fmtSpan(at, p.resetsAt, lang) : null) + usedUp
  })
  return `${texts.join(' · ')} · ${fmtRead(u, at, lang)}`
}

// The same limits as the pane draws them.
function limitBars(u: Usage | null | undefined, at: number, lang: Lang): LimitBar[] {
  if (!u) return []
  return limitParts(u, at, lang).map(p => ({
    name: p.name,
    short: p.short,
    percent: Math.max(0, Math.min(100, p.percent)),
    text: fmtPercent(p.percent),
    reset: [
      p.isReset ? msg(lang, 'paneWindowReset') : p.resetsAt !== null ? msg(lang, 'paneResets')(fmtSpan(at, p.resetsAt, lang)) : '',
      p.isFull ? msg(lang, p.isModel ? 'usedUp' : 'full') : '',
    ].filter(Boolean).join(' · '),
    tone: p.isFull ? 'full' : p.percent >= HIGH_AT ? 'high' : 'ok',
  }))
}

// Whether the account's weekly limit for the session's own model is used up: a limit under
// a model's name (e.g. "Fable") counts where the session's model id holds that name.
function isModelFull(u: Usage | null, model: string | null, at: number): boolean {
  if (!u || !model) return false
  const id = model.toLowerCase()
  return u.limits.some(l => l.kind.startsWith(SCOPED) && id.includes(l.kind.slice(SCOPED.length).toLowerCase()) && (percentNow(l, at) ?? 0) >= FULL_AT.seven_day)
}

// The account with the most room: neither limit near full, nor the weekly limit of the
// session's model (`model`, its id) where the account has one; the lowest 5-hour use first.
function bestOther(readings: Reading[], activeUuid: string | null, at: number, model: string | null = null): Reading | null {
  const candidates = readings.filter(
    r =>
      keyOfFile(r.account.data) !== activeUuid &&
      r.usage &&
      !isFull(r.usage, at) &&
      !isModelFull(r.usage, model, at) &&
      !r.account.data.needsLogin &&
      levelOf(r.account.data) !== 'block',
  )
  candidates.sort((a, b) => {
    const p = (r: Reading, k: LimitKind) => percentNow(limitOf(r.usage, k), at) ?? 0
    return p(a, 'five_hour') - p(b, 'five_hour') || p(a, 'seven_day') - p(b, 'seven_day')
  })
  return candidates[0] ?? null
}

// ---------------------------------------------------------------- Levels and the settings pane

type Level = AccountRow['level']

function levelOf(a: AccountFile): Level {
  // There is no "ask first" any more: an account the model used to have to ask for is allowed.
  return a.modelBlocked || enforcedBlock(a) ? 'block' : 'allow'
}

// Sets what the model may do for one account; refuses `allow` on the neverSwitch list.
// Answers what changed, in a sentence, or the refusal.
async function setLevel($: EngineInterface, account: Account, level: Level, lang: Lang = 'en'): Promise<{ text: string; refused?: true }> {
  if (level === 'allow' && enforcedBlock(account.data)) return { refused: true, text: msg(lang, 'neverSwitchRefused')(describe(account.data)) }
  delete account.data.autoSwitch
  account.data.modelBlocked = level === 'block'
  await writeAccount($, account)
  return { text: msg(lang, level === 'allow' ? 'nowAllow' : 'nowBlock')(describe(account.data)) }
}

// Enter on a row: switch freely <-> never.
function nextLevel(level: Level): Level {
  return level === 'allow' ? 'block' : 'allow'
}

const PANE = 'account-switcher'
const rows = atom({ plugin: 'account-switcher', key: 'rows' } as const, [] as AccountRow[], { shape: 'rows-5' })
// The account whose page the pane shows; '' the list. `shown` is the same for the hooks that do not draw.
const view = atom({ plugin: 'account-switcher', key: 'view' } as const, '', { shape: 'view-1' })
let shown = ''
// How many accounts the list last drew, for the rows it asks for.
let paneAccounts = 0
const ACCOUNT_PAGE_ROWS = 23
// Wide enough for the list's bars where the pane is docked beside the transcript.
const PANE_COLUMNS = 84
const LIST_MAX_ROWS = 32
const maySwitch = atom({ plugin: 'account-switcher', key: 'maySwitch' } as const, true, { shape: 'may-1' })
const pendingRemove = atom({ plugin: 'account-switcher', key: 'pendingRemove' } as const, '', { shape: 'pending-1' })

// What the pane draws, from the account files (their last readings: no server request).
async function refreshRows($: EngineInterface): Promise<void> {
  const accounts = await listAccounts($)
  await ensureLabels($, accounts)
  const live = await safe(() => readLive($))
  const activeKey = keyOf(live?.oauthAccount ?? null)
  const at = await now($)
  const list: AccountRow[] = accounts.map(a => ({
    key: keyOfFile(a.data),
    name: shortName(a.data),
    // An organization named after the email ("x@y's Organization") says nothing new.
    who: [a.data.email, a.data.email && a.data.organizationName?.startsWith(a.data.email) ? null : a.data.organizationName, a.data.subscriptionType]
      .filter(Boolean)
      .join(' · '),
    level: levelOf(a.data),
    enforced: enforcedBlock(a.data),
    active: keyOfFile(a.data) === activeKey,
    limits:
      (a.data.lastUsage ? fmtLimits(a.data.lastUsage, at, userLang) : msg(userLang, 'limitsNotRead')) +
      (a.data.lastUsage && isFull(a.data.lastUsage, at) ? ` · ${msg(userLang, 'full')}` : ''),
    bars: limitBars(a.data.lastUsage, at, userLang),
    read: a.data.lastUsage ? fmtRead(a.data.lastUsage, at, userLang) : '',
    login: a.data.needsLogin ? 'expired' : keyOfFile(a.data) === activeKey || a.data.lastUsage ? 'ok' : 'unknown',
    note: a.data.note ?? '',
    noteByModel: a.data.noteBy === 'model',
  }))
  await update($, rows, () => list)
  // A login that ran out takes a line of its own in the list.
  paneAccounts = list.length + list.filter(r => r.login === 'expired').length / 3
  const may = await modelMaySwitch($)
  await update($, maySwitch, () => may)
  // An account that is gone has no page.
  if (shown && !list.some(r => r.key === shown)) await showView($, '')
}

// Which page the pane shows: an account's (its key), or '' for the list.
async function showView($: EngineInterface, key: string): Promise<void> {
  shown = key
  await update($, view, () => key)
  await update($, pendingRemove, () => '')
}

// Deletes an account's file; refused for the active one (autoSave would save it again).
async function removeAccount($: EngineInterface, account: Account, lang: Lang = 'en'): Promise<string> {
  const live = await safe(() => readLive($))
  if (live && keyOf(live.oauthAccount) === keyOfFile(account.data) && autoSave) return msg(lang, 'removeActive')(describe(account.data))
  const argv = (await isWindows($)) ? ['cmd', '/c', 'del', '/f', '/q', account.path.replace(/\//g, '\\')] : ['rm', '-f', account.path]
  const r = await $.process.run(argv, { timeoutMs: 5_000 })
  if (r.exitCode !== 0) return msg(lang, 'removeFailed')(account.path, scrub(r.stderr))
  void safe(() => refreshRows($))
  return msg(lang, 'removed')(describe(account.data))
}

// Gives an account a new short name; refused where another carries it.
async function renameAccount($: EngineInterface, account: Account, label: string, lang: Lang = 'en'): Promise<string> {
  const accounts = await listAccounts($)
  const name = label.trim() || null
  const clash = labelClash(accounts, name, keyOfFile(account.data), lang)
  if (clash) return clash
  account.data.label = name ?? autoLabel(accounts, { ...account.data, label: null })
  await writeAccount($, account)
  void safe(() => refreshRows($))
  return msg(lang, 'renamed')(describe(account.data))
}

// Sets an account's note, or removes it where the text is empty.
async function setNote($: EngineInterface, account: Account, text: string, by: 'user' | 'model'): Promise<void> {
  const note = text.trim().replace(/\s*\n\s*/g, ' · ')
  if (note) {
    account.data.note = note
    account.data.noteBy = by
    account.data.noteAt = new Date(await now($)).toISOString()
  } else {
    delete account.data.note
    delete account.data.noteBy
    delete account.data.noteAt
  }
  await writeAccount($, account)
  void safe(() => refreshRows($))
}

// The note as the model reads it, in English, with who wrote it.
function noteForModel(a: AccountFile): string | null {
  return a.note ? `Note (by ${a.noteBy === 'model' ? 'a model' : 'the user'}): ${a.note}` : null
}

// Opens the pane on the list, or on one account's page; false where no surface draws it
// (a headless run).
async function openPane($: EngineInterface, key = ''): Promise<boolean> {
  await showView($, key)
  await refreshRows($)
  return placePane($, key)
}

// Asks for the rows the page needs: the list grows with the accounts, an account's page is
// as tall as its limits, buttons and fields. Each open sets the pane's size anew.
async function placePane($: EngineInterface, key: string): Promise<boolean> {
  const count = paneAccounts
  const wanted = key ? ACCOUNT_PAGE_ROWS : Math.min(LIST_MAX_ROWS, Math.ceil(5 + 3 * Math.max(1, count)))
  const r = await safe(() => $.ui.open({ id: PANE, title: msg(userLang, 'paneTitle'), focus: true, closeOnEscape: true, rows: wanted, columns: PANE_COLUMNS }))
  return r?.isPlaced === true
}

// ---------------------------------------------------------------- Guarding the store

const STORE_DENIED =
  'Account switcher: the account store holds the saved logins (tokens) and the user\'s allow list – you may not ' +
  'read or change it directly. Use mcp__account-switcher__accounts / __switch / __save; the user has /account.'

function norm(p: string): string {
  return trimSlash(p.replace(/\\/g, '/')).toLowerCase()
}

// Where a path really leads (links and .. resolved), or the path as written.
async function realOf($: EngineInterface, p: string): Promise<string> {
  const stat = await safe(() => $.fs.stat(p, { resolve: true }))
  if (stat?.realPath) return stat.realPath
  // Not there yet (a Write): place it by its folder.
  const cut = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'))
  if (cut > 0) {
    const folder = await safe(() => $.fs.stat(p.slice(0, cut), { resolve: true }))
    if (folder?.realPath) return `${folder.realPath}/${p.slice(cut + 1)}`
  }
  return p
}

async function insideStore($: EngineInterface, p: string, dir: string): Promise<boolean> {
  const store = norm(await realOf($, dir))
  const plain = norm(dir)
  for (const candidate of [norm(p), norm(await realOf($, p))]) {
    for (const root of [store, plain]) if (candidate === root || candidate.startsWith(`${root}/`)) return true
  }
  return false
}

function mentionsStore(command: string, dir: string): boolean {
  const c = command.replace(/\\/g, '/').toLowerCase()
  return c.includes('account-switcher/accounts') || c.includes(norm(dir))
}

// ---------------------------------------------------------------- Settings

async function ensureSettings($: EngineInterface): Promise<Settings> {
  if (settings) return settings
  const stored = await safe(() => $.store.get(STORE_SETTINGS))
  settings = isObject(stored) ? { ...(stored as Settings) } : {}
  return settings
}

async function modelMaySwitch($: EngineInterface): Promise<boolean> {
  return (await ensureSettings($)).allowModelSwitch ?? allowModelSwitchDefault
}

async function setModelMaySwitch($: EngineInterface, value: boolean | null): Promise<void> {
  const s = { ...(await ensureSettings($)) }
  if (value === null) delete s.allowModelSwitch
  else s.allowModelSwitch = value
  settings = s
  await safe(() => $.store.set(STORE_SETTINGS, s))
}

// ---------------------------------------------------------------- What the tools answer

// The list of accounts. `forModel`: in English, with what the model may do in its words;
// else in the person's language, with what the model may do in theirs.
async function overview($: EngineInterface, { refresh, forModel = false }: { refresh: boolean; forModel?: boolean }): Promise<string> {
  const lang: Lang = forModel ? 'en' : userLang
  const t = <K extends Parameters<typeof msg>[1]>(key: K) => msg(lang, key)
  let synced: Awaited<ReturnType<typeof syncLive>> | null = null
  let syncError: string | null = null
  try {
    synced = await serial(() => syncLive($))
  } catch (err) {
    syncError = errorText(err)
  }
  const live = synced?.live ?? null
  const activeUuid = keyOf(live?.oauthAccount ?? null)
  const accounts = await listAccounts($)
  await ensureLabels($, accounts)
  const at = await now($)
  const readings: Reading[] = []
  for (const a of accounts) {
    const isActive = keyOfFile(a.data) === activeUuid
    readings.push(await usageOf($, a, isActive ? live : null, refresh))
  }
  const lines: string[] = []
  const active = accounts.find(a => keyOfFile(a.data) === activeUuid)
  lines.push(
    t('header')(
      accounts.length,
      active
        ? describe(active.data)
        : activeUuid
          ? t('activeUnsaved')(str(live?.oauthAccount?.emailAddress) ?? accountUuid(live?.oauthAccount ?? null) ?? '?')
          : t('notSignedIn'),
    ),
  )
  readings.forEach((r, i) => {
    const d = r.account.data
    // Every line starts with a glyph: Claude Code shifts lines that start with spaces.
    const mark = keyOfFile(d) === activeUuid ? '▶' : '○'
    const facts = [d.email, d.displayName, d.organizationName, d.subscriptionType].filter(Boolean).join(' · ')
    const allow = t(levelOf(d) === 'allow' ? 'listMay' : enforcedBlock(d) ? 'listMayNotEnforced' : 'listMayNot')
    lines.push(`${mark} ${i + 1}. ${d.label ? `${d.label} – ` : ''}${facts || d.accountUuid} · ${allow}`)
    let detail = `└ ${fmtLimits(r.usage, at, lang)}`
    if (r.usage && isFull(r.usage, at)) detail += ` · ${t('full')}`
    if (d.needsLogin) detail += ` · ${t('needsLogin')}`
    else if (r.error && r.error !== 'not read yet') detail += ` · ${t('couldNotReadAnew')(r.error)}`
    lines.push(detail)
    const note = forModel ? noteForModel(d) : d.note ? t('noteLine')(d.note, d.noteBy === 'model') : null
    if (note) lines.push(`└ ${note}`)
  })
  if (syncError) lines.push(t('couldNotReadLogin')(syncError))
  const model = (await safe(() => $.session.model())) ?? null
  const best = bestOther(readings, activeUuid, at, typeof model === 'string' ? model : null)
  const may = await modelMaySwitch($)
  lines.push(
    best
      ? t('mostRoom')(readings.indexOf(best) + 1, shortName(best.account.data), fmtLimits(best.usage, at, lang))
      : accounts.length > 1
        ? t('noRoom')
        : t('onlyOne'),
  )
  if (!forModel) {
    lines.push(may ? t('userModelMay')(cooldownMs / MINUTE) : t('userModelMayNot'))
    return lines.join('\n')
  }
  lines.push(
    may
      ? `You may switch on your own to accounts marked "model may switch here" (${T_SWITCH}${cooldownMs > 0 ? `, at most every ${cooldownMs / MINUTE} min` : ''}); ` +
          'to one marked "model may NOT switch here" never (only the user can, with /account switch).'
      : 'The user has NOT allowed you to switch on your own: suggest a switch to them instead (/account switch <name>).',
  )
  if (accounts.some(a => a.data.note)) lines.push(NOTES_RULE)
  return lines.join('\n')
}

// Where this machine keeps what: for /account where, to check a new system by hand.
async function whereReport($: EngineInterface, lang: Lang = 'en'): Promise<string> {
  const t = <K extends Parameters<typeof msg>[1]>(key: K) => msg(lang, key)
  const lines: string[] = []
  const windows = await isWindows($)
  const mac = await isMac($)
  lines.push(t('whereSystem')(windows ? 'Windows' : mac ? 'macOS' : t('whereOther')))
  lines.push(t('whereHome')(await home($)))
  lines.push(t('whereConfig')((await configDir($)) ?? '?'))
  if (mac) lines.push(t('whereKeychain')(await keychainService($), await keychainUser($)))
  lines.push(t('whereCredentials')((await credentialsFile($)) ?? '?', mac))
  lines.push(t('whereRecord')((await globalConfigPath($)) ?? '?'))
  lines.push(t('whereStore')((await storeDir($)) ?? '?'))
  try {
    const live = await readLive($)
    lines.push(
      t('whereLoginIn')(live.backend.kind === 'keychain' ? t('whereKeychainAt')(live.backend.service) : live.backend.path) +
        (live.unreadable ? t('whereBroken') : live.tokens ? '' : t('whereNoTokens')),
    )
    const uuid = keyOf(live.oauthAccount)
    lines.push(
      uuid
        ? t('whereRecordNames')(str(live.oauthAccount?.emailAddress) ?? '?', accountUuid(live.oauthAccount) ?? '?', str(live.oauthAccount?.organizationUuid) ?? '?')
        : t('whereRecordNone'),
    )
    if (live.tokens && uuid) {
      const accounts = await listAccounts($)
      const saved = accounts.find(a => keyOfFile(a.data) === uuid)
      lines.push(
        saved ? t('whereSavedYes')(describe(saved.data), saved.data.updatedAt, saved.path) : t('whereSavedNot')(autoSave),
      )
      lines.push(t('whereInStore')(accounts.length, accounts.map(a => shortName(a.data)).join(', ')))
      const owner = await ownerOf($, live.tokens, uuid, accounts)
      const ownerFile = accounts.find(a => keyOfFile(a.data) === owner)
      lines.push(
        owner === uuid ? t('whereAgree') : t('whereOwner')(ownerFile ? describe(ownerFile.data) : t('whereOtherOwner')(owner ?? '?')),
      )
    }
  } catch (err) {
    lines.push(t('whereCannotRead')(errorText(err)))
  }
  return lines.join('\n')
}

// lang: what the answer and its errors are written in – the model's English, or the person's.
type SwitchBy = { by: 'model' | 'person'; reason?: string; lang?: Lang }

async function switchTo($: EngineInterface, query: string, how: SwitchBy): Promise<string> {
  const lang: Lang = how.lang ?? 'en'
  const t = <K extends Parameters<typeof msg>[1]>(key: K) => msg(lang, key)
  return serial(async () => {
    const { account: current, live } = await syncLive($)
    const fromUuid = keyOf(live.oauthAccount)
    const accounts = await listAccounts($)
    await ensureLabels($, accounts)
    const found = findAccount(accounts, query, lang)
    if ('error' in found) throw new Error(found.error)
    const target = found
    if (keyOfFile(target.data) === fromUuid) return t('already')(describe(target.data))
    // A login with no tokens in it (signed out, or broken) has nothing to lose: switching repairs it.
    if (fromUuid && !current && live.tokens) {
      throw new Error(t('notSavedNoAuto')(str(live.oauthAccount?.emailAddress) ?? fromUuid, T_SAVE))
    }
    // A target whose login no longer works would leave the session signed out: renew and
    // read it first (this also renews a token that ran out, and saves the new pair).
    let reading: Reading | null = null
    try {
      const usage = await fetchUsage($, target, null)
      target.data.lastUsage = usage
      await safe(() => writeAccount($, target))
      reading = { account: target, usage, error: null, fresh: true }
    } catch (err) {
      if (err instanceof AuthError) throw new Error(t('cannotSignIn')(describe(target.data), err.message))
      reading = { account: target, usage: target.data.lastUsage ?? null, error: errorText(err), fresh: false }
      if (expired(target.data.claudeAiOauth, await now($))) {
        throw new Error(t('tokenRanOut')(describe(target.data), errorText(err)))
      }
    }
    // The login: the target's tokens, everything else in the document as it was.
    const previousDoc = live.doc
    const doc = { ...(live.doc ?? {}), claudeAiOauth: target.data.claudeAiOauth }
    try {
      await writeBackend($, live.backend, doc)
    } catch (err) {
      // A write that failed half-way may have left a broken login: put the old one back.
      const restored = previousDoc ? await safe(() => writeBackend($, live.backend, previousDoc).then(() => true)) : false
      throw new Error(t('writeFailed')(errorText(err), Boolean(restored)))
    }
    try {
      const config = await readGlobalConfig($, live.configPath)
      config.oauthAccount = target.data.oauthAccount
      // In the same write as the record: a session that sees the new login finds its answer.
      if (approveMoves) approveMovesIn(config, accounts)
      await $.fs.write(live.configPath, `${JSON.stringify(config, null, 2)}\n`)
    } catch (err) {
      // Put the old login back, or tokens and account record would disagree.
      if (previousDoc) await safe(() => writeBackend($, live.backend, previousDoc))
      throw new Error(t('configFailed')(live.configPath, errorText(err)))
    }
    knownKey = keyOfFile(target.data) // this session's own switch: not one made elsewhere
    const after = await readLive($)
    if (keyOf(after.oauthAccount) !== keyOfFile(target.data) || after.tokens?.accessToken !== target.data.claudeAiOauth.accessToken) {
      throw new Error(t('didNotHold'))
    }
    const at = await now($)
    if (how.by === 'model') lastModelSwitchAt = at
    // A Claude Code session that still held the old record may write it back soon after:
    // look again a few times (syncLive puts the right record back, ensureMoves the entries
    // for the sessions that follow).
    for (const ms of [10_000, 30_000, 60_000, 120_000]) {
      $.clock.after(ms, () => void safe(() => serial(async () => {
        await syncLive($)
        await ensureMoves($)
      })))
    }
    const from = current ? describe(current.data) : t('noSavedAccount')
    toast($, msg(userLang, 'toastSwitched')(shortName(target.data), how.by === 'model'))
    void safe(() => refreshRows($)) // the settings pane, where it is open
    return [
      t('switched')(from, describe(target.data), how.reason ?? null),
      t('itsLimits')(fmtLimits(reading?.usage ?? null, at, lang), reading?.error ?? null),
      ...(target.data.note ? [lang === 'en' && how.by === 'model' ? noteForModel(target.data)! : t('noteLine')(target.data.note, target.data.noteBy === 'model')] : []),
      t('sessionsFollow'),
    ].join('\n')
  })
}

// What the model is told after the person switched in their language: the active account
// and its limits, in English.
async function switchSummary($: EngineInterface): Promise<string> {
  const live = await safe(() => readLive($))
  const key = keyOf(live?.oauthAccount ?? null)
  const account = (await listAccounts($)).find(a => keyOfFile(a.data) === key)
  if (!account) return 'The active account is not in the store.'
  const note = noteForModel(account.data)
  return `Now active: ${describe(account.data)}. Its limits: ${fmtLimits(account.data.lastUsage ?? null, await now($))}.${note ? `\n${note}` : ''}`
}

function tellModel($: EngineInterface, text: string): Promise<unknown> {
  return safe(() => $.session.append({ message: { type: 'user', content: [{ type: 'text', text }] } } as never))
}

function levelForModel(a: AccountFile): string {
  return levelOf(a) === 'block' ? 'you may NOT switch here' : 'you may switch here on your own'
}

// ~/.claude.json names the active account, and every switch writes it – this session's,
// another Claude Code session's, a /login. Looked at by its mtime only; where it changed, the
// login is synced (a stale record written back is set right there) and a new account is
// told to the model, with its limits, its level and its note.
async function watchRecord($: EngineInterface): Promise<void> {
  const path = await globalConfigPath($)
  if (!path) return
  const change = await serial(async () => {
    const stat = await safe(() => $.fs.stat(path))
    if (!stat || stat.mtimeMs === configMtime) return null
    configMtime = stat.mtimeMs
    const synced = await safe(() => syncLive($))
    const live = synced?.live ?? (await safe(() => readLive($)))
    if (!live) return null
    const key = keyOf(live.oauthAccount)
    const before = knownKey
    knownKey = key
    if (before === undefined || key === before || !key) return null
    return { before, key, live }
  })
  if (!change) return
  const accounts = await listAccounts($)
  await ensureLabels($, accounts)
  const from = accounts.find(a => keyOfFile(a.data) === change.before)
  const to = accounts.find(a => keyOfFile(a.data) === change.key)
  const fromText = from ? describe(from.data) : change.before ? 'an account not saved' : 'no account'
  const toText = to ? describe(to.data) : `${str(change.live.oauthAccount?.emailAddress) ?? change.key} (not saved)`
  const lines = [
    `[Account switcher] The active Claude account changed outside this session's own switches (another Claude Code session, a /login, or by hand): from ${fromText} to ${toText}. This session runs on it from its next request on.`,
  ]
  if (to) {
    const reading = await usageOf($, to, change.live, true)
    lines.push(`Its limits: ${fmtLimits(reading.usage, await now($))}${reading.error && reading.error !== 'not read yet' ? ` (could not read anew: ${reading.error})` : ''}.`)
    lines.push(`Your level there: ${levelForModel(to.data)}.`)
    const note = noteForModel(to.data)
    if (note) lines.push(`${note} – ${NOTES_RULE}`)
  }
  await tellModel($, lines.join('\n'))
  toast($, msg(userLang, 'toastElsewhere')(to ? shortName(to.data) : toText))
  void safe(() => refreshRows($))
}

const NOTES_RULE =
  'Notes are the user\'s instructions for that account (e.g. "weekends only", "7-day at most 60%"): follow them when you choose ' +
  'an account or switch – the plugin does not enforce them, you do. A note by a model is one a model left; the user\'s word wins over it.'

const BRIEFING = [
  '# Account switcher',
  'The user keeps several Claude accounts; the account-switcher plugin can switch this session (and every Claude Code session on this machine) between them in seconds, without a restart.',
  `- ${T_ACCOUNTS}: the saved accounts (label, email, name, organization, plan), which is active, and each one's 5-hour and 7-day limits – read from the server without switching; refresh=true reads them anew. A figure under a model's name (e.g. "Fable 36%") is that account's weekly limit for that model alone: when it is what runs out, another account's may still have room – and an account where it says "used up" is no place to carry on with that model, whatever its other limits say.`,
  `- ${T_SWITCH}: switches to another saved account from your next request on (needs "account" and a short "reason"). Only while the user lets you – ${T_ACCOUNTS} says whether. To an account marked "model may switch here" it switches at once, not more often than the cooldown; to one marked "model may NOT switch here" you may not switch at all – do not try, suggest it to the user if it is the only one with room.`,
  `- ${T_SAVE}: saves the account signed in now (normally that happens on its own).`,
  `- ${T_NOTE}: reads or sets an account's note. ${NOTES_RULE} Change a note only when the user asks you to or agrees; they are told when you do.`,
  '- When the active account changes outside your own switches (another Claude Code session, a /login), you are told in a message, with the new account\'s limits, your level there and its note.',
  '- When a limit runs high (CTM\'s blocks show the active account\'s limits; past a pause mark they ask you to pause), check the other accounts first: if one has room and you may switch, switch to it at a clean point and carry on instead of pausing. Prefer the account with the most room that does not reset soon anyway; do not switch back and forth.',
  '- If you may not switch on your own, tell the user which account has room and that /account switch <name> moves there.',
].join('\n')

// ---------------------------------------------------------------- Registration

export const register: Register = (on, options) => {
  allowModelSwitchDefault = options.allowModelSwitch !== false
  cooldownMs = Math.max(0, Number(options.switchCooldownMinutes ?? 5)) * MINUTE
  autoSave = options.autoSave !== false
  approveMoves = options.approveMoves !== false
  configuredStoreDir = String(options.storeDir ?? '').trim()
  configuredKeychain = String(options.keychainService ?? '').trim()
  configuredLanguage = String(options.language ?? 'auto').trim().toLowerCase() || 'auto'
  userLang = 'en'
  // alwaysAsk is the option's name before 0.11, when the model could still ask: its
  // accounts are now ones the model may not switch to (an organization's list stays a limit).
  neverSwitch = [options.neverSwitch, options.alwaysAsk]
    .map(x => String(x ?? ''))
    .join(',')
    .split(/[,;\n]/)
    .map(x => x.trim().toLowerCase())
    .filter(Boolean)
  settings = null
  lastModelSwitchAt = Number.NEGATIVE_INFINITY
  lastTried = new Map()
  syncTimer = null
  watchTimer = null
  knownKey = undefined
  configMtime = -1
  busy = Promise.resolve()

  on('session.start', async ($, e, next) => {
    await $.tool.register({
      name: 'accounts',
      description:
        'Account switcher: lists the saved Claude accounts – label, email, name, organization, plan, which is active – ' +
        'with each one\'s 5-hour and 7-day limits, read from the server without switching (no model request, no tokens), ' +
        'each one\'s note (the user\'s instructions for it), the account with the most room, and whether you may switch on your own. refresh=true reads the limits anew ' +
        '(otherwise a reading up to 3 min old is shown).',
      inputSchema: {
        type: 'object',
        properties: { refresh: { type: 'boolean', description: 'Read every account\'s limits anew from the server.' } },
        additionalProperties: false,
      },
      isDeferred: false,
    })
    await $.tool.register({
      name: 'switch',
      description:
        'Account switcher: switches Claude Code to another saved account, effective from your next request – no restart. ' +
        'The current account\'s login is saved first. Only while the user lets you (see ' +
        `${T_ACCOUNTS}). An account the user has not excluded is switched to at once (at most every ${cooldownMs / MINUTE} min); ` +
        'one they excluded is refused. Use it to go on working when the ' +
        'active account\'s limits run high and another has room. It switches every Claude Code session on this machine.',
      inputSchema: {
        type: 'object',
        properties: {
          account: { type: 'string', description: 'The target: its label, email, name, number in the list, or uuid.' },
          reason: { type: 'string', description: 'Why, in a few words (shown to the user), e.g. "5-hour limit at 92%, work has 10%".' },
        },
        required: ['account', 'reason'],
        additionalProperties: false,
      },
      isDeferred: false,
    })
    await $.tool.register({
      name: 'save',
      description:
        'Account switcher: saves the account Claude Code is signed in with now to the account store (tokens, email, ' +
        'name, organization), optionally with a label. New logins are normally saved on their own.',
      inputSchema: {
        type: 'object',
        properties: { label: { type: 'string', description: 'A short name for it, e.g. "work" or "private".' } },
        additionalProperties: false,
      },
    })
    await $.tool.register({
      name: 'note',
      description:
        'Account switcher: reads or sets the note on a saved account – what the user wants kept in mind for it, e.g. ' +
        '"weekends only" or "7-day at most 60%". Notes are instructions for you, not enforced by the plugin; they show in ' +
        `${T_ACCOUNTS}. Without "text" it reads the note; with "text" it replaces it ("" removes it) – only when the user asks ` +
        'you to or agrees. The user is told when you change one.',
      inputSchema: {
        type: 'object',
        properties: {
          account: { type: 'string', description: 'The account: its label, email, name, number in the list, or uuid.' },
          text: { type: 'string', description: 'The new note; "" removes it. Leave out to read it.' },
        },
        required: ['account'],
        additionalProperties: false,
      },
    })
    await safe(() =>
      $.command.register({
        name: 'account',
        description: 'Claude accounts: /account opens the settings pane · list (as text) · switch <name> · allow|block <name> · note <name> [text] · save [label] · label <name> <label> · remove <name> · auto on|off · where',
        argumentHint: '[list|settings|switch|allow|block|note|save|label|remove|auto|where] …',
      }),
    )
    await ensureSettings($)
    userLang = await resolveLang($)
    await safe(() => serial(() => syncLive($)))
    await safe(() => serial(() => ensureMoves($)))
    syncTimer?.cancel()
    // Claude Code renews the active account's tokens now and then: keep its file current,
    // so a switch away and back again finds a pair that still works.
    syncTimer = $.clock.every(SYNC_EVERY_MS, () => void safe(() => serial(() => syncLive($))))
    // Where it stands now: a later change of ~/.claude.json to another account is a switch
    // made elsewhere.
    knownKey = keyOf((await safe(() => readLive($)))?.oauthAccount ?? null)
    const configPath = await globalConfigPath($)
    configMtime = (configPath ? (await safe(() => $.fs.stat(configPath)))?.mtimeMs : undefined) ?? -1
    watchTimer?.cancel()
    watchTimer = $.clock.every(WATCH_EVERY_MS, () => void safe(() => watchRecord($)))
    return next(e)
  })

  // /login replaces the login where Claude Code keeps it: save the account signed in so far
  // with the tokens it holds now first (they may be newer than its file), and the new one
  // once the login is through. The login dialog may outlast the command's run, so look again
  // a few times after it.
  on('command.run', { command: ['login', 'logout'] }, async ($, e, next) => {
    await safe(() => serial(() => syncLive($)))
    const r = await next(e)
    await safe(() => serial(() => syncLive($)))
    for (const ms of LOGIN_LOOKS_MS) $.clock.after(ms, () => void safe(() => serial(() => syncLive($))))
    return r
  }).catch(($, e, next) => next(e))

  on('session.end', async ($, e, next) => {
    await safe(() => serial(() => syncLive($)))
    if (e.reason !== 'clear') {
      syncTimer?.cancel()
      syncTimer = null
      watchTimer?.cancel()
      watchTimer = null
    }
    return next(e)
  })

  on('prompt.compose', async ($, e, next) => {
    const r = await next(e)
    return { sections: [...r.sections, { id: 'account-switcher:info', text: BRIEFING, scope: 'session' as const }] }
  }).catch(($, e, next) => next(e))

  // ---------------------------------------------------------------- The model's tools

  on('tool.call', { tool: T_ACCOUNTS }, async ($, e) => {
    const refresh = (e as unknown as { refresh?: unknown }).refresh === true
    return { result: await overview($, { refresh, forModel: true }) }
  }).catch(($, e, next) => (next.called ? next(e) : { deny: 'Account switcher: could not read the accounts.' }))

  on('tool.call', { tool: T_SWITCH }, async ($, e) => {
    const input = e as unknown as { account?: unknown; reason?: unknown; agentId?: unknown }
    if (input.agentId) return { deny: 'Account switcher: only the main agent may switch accounts.' }
    if (!(await modelMaySwitch($))) {
      return {
        deny:
          'Account switcher: the user has not allowed you to switch accounts on your own. Tell them which account has room; ' +
          'they switch with /account switch <name> (or allow you with /account auto on).',
      }
    }
    const account = typeof input.account === 'string' ? input.account : ''
    const reason = typeof input.reason === 'string' ? input.reason.trim() : ''
    if (!reason) return { deny: 'Account switcher: give a short "reason" for the switch.' }
    const accounts = await listAccounts($)
    await ensureLabels($, accounts)
    const target = findAccount(accounts, account)
    if ('error' in target) return { deny: `Account switcher: ${target.error}` }
    if (levelOf(target.data) === 'block') {
      return {
        deny:
          `Account switcher: the user has excluded ${describe(target.data)} from switches by you – you may not switch there. ` +
          `Only the user can switch there (/account switch ${shortName(target.data)}). ` +
          'Pick another account, or go on on the current one or pause as CTM asks.',
      }
    }
    const at = await now($)
    if (at - lastModelSwitchAt < cooldownMs) {
      return { deny: `Account switcher: you switched ${fmtSpan(lastModelSwitchAt, at)} ago – wait ${fmtSpan(at, lastModelSwitchAt + cooldownMs)} more (no switching back and forth).` }
    }
    try {
      return { result: await switchTo($, keyOfFile(target.data), { by: 'model', reason }) }
    } catch (err) {
      return { deny: `Account switcher: ${errorText(err)}` }
    }
  }).catch(($, e, next) => (next.called ? next(e) : { deny: 'Account switcher: the switch failed.' }))

  on('tool.call', { tool: T_SAVE }, async ($, e) => {
    const label = (e as unknown as { label?: unknown }).label
    try {
      const r = await serial(() => syncLive($, { create: true, ...(typeof label === 'string' ? { label: label.trim() } : {}) }))
      if (!r.account) return { deny: 'Account switcher: Claude Code is not signed in with a claude.ai account – nothing to save.' }
      return { result: `Saved ${describe(r.account.data)} to ${r.account.path}.` }
    } catch (err) {
      return { deny: `Account switcher: ${errorText(err)}` }
    }
  }).catch(($, e, next) => (next.called ? next(e) : { deny: 'Account switcher: could not save the account.' }))

  on('tool.call', { tool: T_NOTE }, async ($, e) => {
    const input = e as unknown as { account?: unknown; text?: unknown }
    const accounts = await listAccounts($)
    await ensureLabels($, accounts)
    const found = findAccount(accounts, typeof input.account === 'string' ? input.account : '')
    if ('error' in found) return { deny: `Account switcher: ${found.error}` }
    if (typeof input.text !== 'string') {
      return { result: noteForModel(found.data) ? `${describe(found.data)} – ${noteForModel(found.data)}` : `${describe(found.data)} has no note.` }
    }
    await setNote($, found, input.text, 'model')
    toast($, msg(userLang, 'toastNoteByModel')(shortName(found.data), found.data.note ?? null))
    return { result: found.data.note ? `Note on ${describe(found.data)} set: ${found.data.note}` : `Note on ${describe(found.data)} removed.` }
  }).catch(($, e, next) => (next.called ? next(e) : { deny: 'Account switcher: could not read or set the note.' }))

  // ---------------------------------------------------------------- The settings pane

  // Two pages: the list of every account, and one account's page with its limits and settings.
  // A row of the list is one Button, so a click anywhere on it, its number, or Enter opens it.
  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    // Mobile draws no text fields: renaming is /account label there.
    const Input = e.surface === 'mobile' ? null : $.ui.resolve(e).Input
    const list = await read($, rows)
    const viewed = await read($, view)
    const current = list.find(r => r.key === viewed) ?? null
    shown = current?.key ?? ''
    const may = await read($, maySwitch)
    const pending = await read($, pendingRemove)
    const u = <K extends Parameters<typeof msg>[1]>(key: K) => msg(userLang, key)
    const columns = e.props.bodyColumns
    // Docked beside the transcript the pane is narrow: shorter texts, buttons one under the other.
    const narrow = columns < 70
    // Only a terminal has the keys to name.
    const keyed = e.surface === 'terminal'
    const hint = (key: string) => (keyed ? [<Text dimColor>{` (${key})`}</Text>] : [])
    const find = async (key: string) => (await listAccounts($)).find(a => keyOfFile(a.data) === key)
    const say = (text: string) => toast($, `${u('toastHeader')}: ${text}`)
    const focus = (key: string) => void safe(() => $.ui.focus({ requestId: PANE, key }))
    const open = (row: AccountRow) => async () => {
      await showView($, row.key)
      await placePane($, row.key)
      focus(row.active ? 'back' : `switch:${row.key}`)
    }
    const back = async () => {
      const from = shown
      await showView($, '')
      await placePane($, '')
      if (from) focus(from)
    }
    const change = (row: AccountRow) => async () => {
      const account = await find(row.key)
      if (account) {
        const level = nextLevel(levelOf(account.data))
        const r = await setLevel($, account, level, userLang)
        if (r.refused) say(r.text)
        else {
          // The model is told, as after /account allow|block.
          const forModel = msg('en', level === 'allow' ? 'nowAllow' : 'nowBlock')(describe(account.data))
          await tellModel($, `[The user changed this in the account settings pane.] ${forModel}`)
        }
      }
      await refreshRows($)
    }
    const changeAuto = async () => {
      await setModelMaySwitch($, !may)
      const now = await modelMaySwitch($)
      say(u('autoChanged')(now))
      await tellModel($, `[The user changed this in the account settings pane.] ${now ? 'You may now switch accounts on your own when it helps' : 'You may NOT switch accounts on your own any more – suggest switches to the user instead'}.`)
      await refreshRows($)
    }
    const switchHere = (row: AccountRow) => async () => {
      await update($, pendingRemove, () => '')
      try {
        const text = await switchTo($, row.key, { by: 'person' })
        say(u('paneSwitched')(row.name))
        // The model reads it with its next turn, as it does after /account switch.
        await tellModel($, `[The user switched the Claude account in the account settings pane.]\n${text}`)
      } catch (err) {
        say(errorText(err))
      }
      await refreshRows($)
      focus('back')
    }
    const remove = (row: AccountRow) => async () => {
      if (pending !== row.key) return update($, pendingRemove, () => row.key)
      await update($, pendingRemove, () => '')
      const account = await find(row.key)
      say(account ? await removeAccount($, account, userLang) : u('paneGone'))
      await refreshRows($) // the account is gone: back on the list
    }
    const rename = (row: AccountRow) => async (value: string) => {
      const account = await find(row.key)
      say(account ? await renameAccount($, account, value, userLang) : u('paneGone'))
    }
    const editNote = (row: AccountRow) => async (value: string) => {
      const account = await find(row.key)
      if (!account) return say(u('paneGone'))
      await setNote($, account, value, 'user')
      say(u(account.data.note ? 'noteSet' : 'noteRemoved')(describe(account.data)))
      await tellModel($, `[The user changed this in the account settings pane.] ${account.data.note ? `The note on ${describe(account.data)} is now: ${account.data.note}` : `The note on ${describe(account.data)} was removed.`}`)
    }
    const refresh = async () => {
      toast($, u('paneReading'))
      await safe(() => overview($, { refresh: true }))
      await refreshRows($)
      toast($, u('paneRead'))
    }
    const TONE = { ok: 'success', high: 'warning', full: 'error' } as const
    // A limit as a bar of `width` cells: the used part in its tone, the rest dim.
    const bar = (b: LimitBar, width: number) => {
      const used = b.percent <= 0 ? 0 : Math.max(1, Math.min(width, Math.round((b.percent / 100) * width)))
      return [<Text color={TONE[b.tone]}>{'█'.repeat(used)}</Text>, <Text dimColor>{'░'.repeat(width - used)}</Text>]
    }
    const figure = (b: LimitBar) => (b.tone === 'ok' ? <Text>{b.text.padStart(4)}</Text> : <Text color={TONE[b.tone]}>{b.text.padStart(4)}</Text>)
    const refreshButton = (
      <Button key="refresh" hotkey="r" onPress={refresh}>
        {u('paneReadAnew')}
        {...hint('r')}
      </Button>
    )

    // ---- One account's page
    if (current) {
      const row = current
      const nameWidth = Math.max(...row.bars.map(b => b.name.length), 0)
      // The bar takes the room the name, the figure and the longest reset leave, so a line stays one line.
      const resetWidth = Math.max(...row.bars.map(b => (b.reset ? b.reset.length + 2 : 0)), 0)
      const width = Math.max(4, Math.min(20, columns - nameWidth - 2 - 1 - 4 - resetWidth))
      return (
        <Box flexDirection="column">
          <Box flexDirection="row">
            <Button key="back" hotkey="b" {...(row.active ? { autoFocus: true as const } : {})} onPress={back}>
              {`← ${u('paneBack')}`}
              {...hint('b')}
            </Button>
          </Box>
          <Box flexDirection="column" marginTop={1}>
            <Text bold>
              {row.active ? '▶ ' : '○ '}
              {row.name}
              {row.active ? <Text color="success">{`  ${u('paneActive')}`}</Text> : ''}
            </Text>
            <Text dimColor>{row.who}</Text>
            {row.login === 'expired' ? (
              <Text color="error">{u('paneLoginExpiredHelp')}</Text>
            ) : (
              <Text dimColor>{row.login === 'unknown' ? u('paneLoginUnknown') : row.active ? u('paneLoginInUse') : u('paneLoginOk')}</Text>
            )}
          </Box>
          <Box flexDirection="column" marginTop={1}>
            {row.bars.length === 0 && <Text dimColor>{row.limits}</Text>}
            {row.bars.map(b => (
              <Text key={`bar:${b.name}`}>
                {`${b.name.padEnd(nameWidth)}  `}
                {...bar(b, width)}{' '}
                {figure(b)}
                <Text dimColor>{b.reset ? `  ${b.reset}` : ''}</Text>
              </Text>
            ))}
            {row.read && <Text dimColor>{row.read}</Text>}
          </Box>
          {row.note && (
            <Box marginTop={1}>
              {/* Two lines of it: the whole note is in its field below. */}
              <Text wrap="truncate-end" maxLines={2}>
                {u('noteLine')(row.note, row.noteByModel)}
              </Text>
            </Box>
          )}
          <Box flexDirection="row" marginTop={1}>
            {row.active ? (
              <Text dimColor>{u('paneInUse')}</Text>
            ) : (
              <Button key={`switch:${row.key}`} hotkey="s" variant="primary" autoFocus onPress={switchHere(row)}>
                {u('paneSwitchHere')}
                {...hint('s')}
              </Button>
            )}
          </Box>
          <Box flexDirection="row">
            {row.enforced ? (
              <Text dimColor>{`${u('paneMay')(false)} (${u('paneEnforced')})`}</Text>
            ) : (
              <Button key={`level:${row.key}`} hotkey="m" onPress={change(row)}>
                {u('paneMay')(row.level === 'allow')}
                {...hint('m')}
              </Button>
            )}
          </Box>
          {!row.active && (
            <Box flexDirection="row">
              <Button key={`remove:${row.key}`} hotkey="x" onPress={remove(row)} {...(pending === row.key ? { variant: 'primary' as const } : {})}>
                {pending === row.key ? u('paneReallyRemove') : u('paneRemove')}
                {...hint('x')}
              </Button>
            </Box>
          )}
          <Box flexDirection="row">{refreshButton}</Box>
          {Input && (
            <Box flexDirection="column" marginTop={1}>
              <Input key={`label:${row.key}`} label={u('paneName')} value={row.name} submitLabel={u('paneRename')} onSubmit={rename(row)} />
              <Input key={`note:${row.key}`} label={u('paneNote')} value={row.note} submitLabel={u('paneSaveNote')} onSubmit={editNote(row)} />
            </Box>
          )}
          <Box marginTop={1}>
            <Text dimColor>{u(!keyed ? 'paneHelpAccountTouch' : narrow ? 'paneHelpAccountShort' : 'paneHelpAccount')}</Text>
          </Box>
        </Box>
      )
    }

    // ---- The list
    const nameWidth = Math.min(20, Math.max(...list.map(r => r.name.length), 0))
    const width = columns >= 84 ? 8 : columns >= 64 ? 4 : 0
    const first = Math.max(0, list.findIndex(r => r.active))
    return (
      <Box flexDirection="column">
        <Text bold>{u('paneTitle')}</Text>
        <Text dimColor>{u(!keyed ? 'paneHelpTouch' : narrow ? 'paneHelpShort' : 'paneHelp')}</Text>
        {list.length === 0 && <Text dimColor>{u('paneNone')}</Text>}
        {list.map((row, i) => (
          <Box key={`row-${row.key}`} flexDirection="column" marginTop={1}>
            <Button key={row.key} plain {...(i < 9 ? { hotkey: String(i + 1) } : {})} {...(i === first ? { autoFocus: true as const } : {})} onPress={open(row)}>
              {row.active ? '▶ ' : '○ '}
              <Text bold>{row.name.padEnd(nameWidth)}</Text>
              {...row.bars.flatMap(b => [`   ${b.short} `, ...(width ? [...bar(b, width), ' '] : []), figure(b)])}
              {row.bars.length === 0 ? <Text dimColor>{`   ${row.limits}`}</Text> : ''}
            </Button>
            {row.login === 'expired' && (
              <Text color="error" wrap="truncate-end">
                {keyed && i < 9 ? '     ' : '  '}
                {`⚠ ${u('paneLoginExpired')}`}
              </Text>
            )}
            <Text dimColor wrap="truncate-end">
              {keyed && i < 9 ? '     ' : '  '}
              {[row.active ? u('paneActive') : '', row.who, row.level === 'block' ? u('paneMayNo') : '', row.note ? u('noteLine')(row.note, row.noteByModel) : ''].filter(Boolean).join(' · ')}
            </Text>
          </Box>
        ))}
        <Box flexDirection={narrow ? 'column' : 'row'} marginTop={1}>
          {refreshButton}
          {!narrow && <Text> </Text>}
          <Button key="auto" hotkey="a" onPress={changeAuto}>
            {u('paneAuto')(may)}
            {...hint('a')}
          </Button>
        </Box>
      </Box>
    )
  })

  // Esc on an account's page goes back to the list; on the list it closes the pane.
  on('ui.close', async ($, e, next) => {
    if (e.id !== PANE || e.origin.kind !== 'person' || !shown) return next(e)
    const from = shown
    await showView($, '')
    await placePane($, '')
    void safe(() => $.ui.focus({ requestId: PANE, key: from }))
    return { deny: 'account-switcher: back to the list of accounts' }
  })

  // ---------------------------------------------------------------- The store is not the model's

  // The account files hold every saved login, and the allow list beside it: the model reads
  // and changes them only through this plugin. A file tool aimed into the store is refused,
  // and so is a shell command that names it (best effort: a command can name a path in many
  // ways; the file tools are checked by where the path really leads).
  on('tool.call', async ($, e, next) => {
    const dir = await storeDir($)
    if (!dir) return next(e)
    const input = e as unknown as Record<string, unknown>
    const paths = [input.file_path, input.notebook_path, input.path].filter((p): p is string => typeof p === 'string' && p !== '')
    for (const p of paths) if (await insideStore($, p, dir)) return { deny: STORE_DENIED }
    const command = typeof input.command === 'string' ? input.command : ''
    if (command && mentionsStore(command, dir)) return { deny: STORE_DENIED }
    return next(e)
  })

  // ---------------------------------------------------------------- /account

  on('command.run', { command: 'account' }, async ($, e) => {
    const args = e.args.trim()
    const [verb = 'open', ...rest] = args.split(/\s+/).filter(Boolean)
    const tail = rest.join(' ')
    const lang = userLang
    const t = <K extends Parameters<typeof msg>[1]>(key: K) => msg(lang, key)
    const usage = t('usage')
    try {
      switch (verb.toLowerCase()) {
        case 'list':
        case 'ls':
          return { text: await overview($, { refresh: false }) }
        case 'usage':
        case 'limits':
        case 'refresh':
          return { text: await overview($, { refresh: true }) }
        case 'save': {
          const r = await serial(() => syncLive($, { create: true, ...(tail ? { label: tail } : {}) }))
          if (!r.account) return { text: t('nothingToSave') }
          return { text: t(r.created ? 'saved' : 'updated')(describe(r.account.data), r.account.path) }
        }
        case 'switch':
        case 'use': {
          if (!tail) return { text: usage }
          const text = await switchTo($, tail, { by: 'person', lang })
          const forModel = lang === 'en' ? text : await switchSummary($)
          return { text, context: [`The user switched the Claude account with /account.\n${forModel}`] }
        }
        case 'label':
        case 'name': {
          const [who = '', ...labelParts] = rest
          const accounts = await listAccounts($)
          const found = findAccount(accounts, who, lang)
          if ('error' in found) return { text: found.error }
          const label = labelParts.join(' ').trim() || null
          const clash = labelClash(accounts, label, keyOfFile(found.data), lang)
          if (clash) return { text: clash }
          found.data.label = label
          await writeAccount($, found)
          void safe(() => refreshRows($))
          return { text: t(found.data.label ? 'labelled' : 'labelRemoved')(describe(found.data)) }
        }
        case 'note':
        case 'notes': {
          const [who = '', ...noteParts] = rest
          const accounts = await listAccounts($)
          await ensureLabels($, accounts)
          const found = findAccount(accounts, who, lang)
          if ('error' in found) return { text: found.error }
          await setNote($, found, noteParts.join(' '), 'user')
          const forModel = found.data.note ? `the note on ${describe(found.data)} is now: ${found.data.note}` : `the note on ${describe(found.data)} was removed`
          return { text: t(found.data.note ? 'noteSet' : 'noteRemoved')(describe(found.data)), context: [`The user changed this with /account note: ${forModel}. ${NOTES_RULE}`] }
        }
        case 'remove':
        case 'rm':
        case 'forget': {
          const accounts = await listAccounts($)
          const found = findAccount(accounts, tail, lang)
          if ('error' in found) return { text: found.error }
          return { text: await removeAccount($, found, lang) }
        }
        case 'allow':
        case 'block': {
          const accounts = await listAccounts($)
          await ensureLabels($, accounts)
          const found = findAccount(accounts, tail, lang)
          if ('error' in found) return { text: found.error }
          const level = verb.toLowerCase() as Level
          const r = await setLevel($, found, level, lang)
          if (r.refused) return { text: r.text }
          const forModel = msg('en', level === 'allow' ? 'nowAllow' : 'nowBlock')(describe(found.data))
          return { text: r.text, context: [`The user changed this with /account ${verb}: ${forModel}`] }
        }
        // /account alone opens the pane; where nothing can draw it, the list instead.
        case 'open':
          return { text: (await openPane($)) ? t('settingsOpened') : await overview($, { refresh: false }) }
        case 'settings':
        case 'ui': {
          // With a name: that account's page.
          if (!tail) return { text: (await openPane($)) ? t('settingsOpened') : await overview($, { refresh: false }) }
          const accounts = await listAccounts($)
          await ensureLabels($, accounts)
          const found = findAccount(accounts, tail, lang)
          if ('error' in found) return { text: found.error }
          return { text: (await openPane($, keyOfFile(found.data))) ? t('settingsOpenedOn')(shortName(found.data)) : await overview($, { refresh: false }) }
        }
        case 'where':
        case 'doctor':
          return { text: await whereReport($, lang) }
        case 'auto': {
          const v = tail.toLowerCase()
          if (!['on', 'off', 'default'].includes(v)) return { text: `${t('autoState')(await modelMaySwitch($))} ${usage}` }
          await setModelMaySwitch($, v === 'default' ? null : v === 'on')
          const may = await modelMaySwitch($)
          const text = t('autoChanged')(may)
          return { text, context: [`The user changed this with /account auto: ${may ? 'you may now switch accounts on your own when it helps' : 'you may NOT switch accounts on your own any more – suggest switches to the user instead'}.`] }
        }
        default:
          return { text: usage }
      }
    } catch (err) {
      return { text: t('failed')(errorText(err)) }
    }
  })
}
