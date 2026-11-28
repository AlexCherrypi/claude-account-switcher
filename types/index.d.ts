// One limit of an account as the pane draws it: a bar, the figure, and when it resets.
export type LimitBar = {
  // "5-hour", "7-day", or a model's name ("Fable").
  name: string
  // "5h", "7d", or the model's name: what the list has room for.
  short: string
  // 0-100; 0 where the window has reset since the reading.
  percent: number
  // The figure as read: "14%".
  text: string
  // "resets in 4 h 48 min", "window reset since the reading", or '' where unknown.
  reset: string
  // full: nothing more goes through this limit.
  tone: 'ok' | 'high' | 'full'
}

// What the account pane draws: one row per saved account.
// level: what the model may do – switch on its own or not at all.
export type AccountRow = {
  key: string
  name: string
  who: string
  level: 'allow' | 'block'
  // The neverSwitch option pins it to block.
  enforced: boolean
  active: boolean
  // The limits in a sentence, as /account list says them.
  limits: string
  // The limits one by one; empty where they were never read.
  bars: LimitBar[]
  // "read 3 min ago"; '' where they were never read.
  read: string
  // expired: its refresh token was refused, the user must sign in with it again.
  // ok: the server took its token at the last reading (or the session runs on it). unknown: never read.
  login: 'ok' | 'expired' | 'unknown'
  // The account's note ('' none) and whether a model wrote it.
  note: string
  noteByModel: boolean
}

declare module 'claude-code' {
  interface PluginState {
    'account-switcher': {
      rows: Shaped<AccountRow[]>
      // The account whose page the pane shows; '' the list of all accounts.
      view: Shaped<string>
      // Whether the model may switch accounts on its own (/account auto).
      maySwitch: Shaped<boolean>
      // The account whose Remove was pressed once and waits for the second press; '' none.
      pendingRemove: Shaped<string>
    }
  }
}
