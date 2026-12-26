// Loaded into the DSH process Pivoom starts, with --patch, and nowhere else. DSH writes a conversation's own sandbox
// and approval choice into its record, where start settings cannot reach it, so one made elsewhere could write without
// asking. Here the choice Pivoom made for this member holds for every conversation this process runs, in memory only:
// nothing is written to the record, and opened in DSH again the conversation is as the user left it.
export const name = 'pivoom-permission'
export const inject = ['sandboxPolicy', 'approval']

export function apply(ctx) {
  const mode = process.env.PIVOOM_DSH_SANDBOX
  if (mode !== 'read-only' && mode !== 'danger-full-access') throw Error('pivoom_permission_mode_missing')
  const { sandboxPolicy, approval } = ctx
  if (typeof sandboxPolicy?.overrideOf !== 'function' || typeof approval?.overrideOf !== 'function') throw Error('pivoom_permission_unsupported')
  sandboxPolicy.overrideOf = () => mode
  approval.overrideOf = () => 'ask'
  // Not taken on trust: what DSH will really use is read back, and Pivoom runs nothing until it has heard this.
  if (sandboxPolicy.resolve({ session: { id: '', header: {} } }).mode !== mode || approval.effectivePolicy({}) !== 'ask') throw Error('pivoom_permission_unsupported')
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'pivoom/permission', params: { sandbox: mode, approval: 'ask' } }) + '\n')
}
