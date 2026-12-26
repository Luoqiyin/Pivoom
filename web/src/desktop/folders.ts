// The folder of a goal, a project or a task: opened from its card, and put away once it is over.
// The page only names the folder; the shell opens nothing outside the archive and asks before it puts anything away.
import type { DesktopBridge } from '../../../shared/index.mts'
import { openSettings, say } from './app.ts'
import { button, el, type Child } from './dom.ts'
import { icon, iconButton } from './icons.ts'
import { t } from '../i18n/index.ts'

type Kept = { folder?: string; folder_spare?: boolean }
const archive = () => (window as unknown as { desktop: DesktopBridge }).desktop.archive
const WHY = ['not_found', 'in_use']
const why = (code: string) => t('board.folder.why.' + (WHY.includes(code) ? code : 'other'))

export async function openFolder(folder?: string) {
  const done = await archive()!.open(folder)
  if (!done.ok) say(why(done.error))
}
export const folderButton = (item: Kept, key: string): Child => (item.folder && archive()
  ? iconButton('folder', t('board.folder.open'), () => openFolder(item.folder), 'desk-icon', { data: { key: 'fold-open:' + key } }) : null)

/** Only for what is over: whatever is under way keeps its folder. */
export const awayButton = (item: Kept, key: string, after: () => unknown): Child => (item.folder && item.folder_spare && archive()
  ? iconButton('trash', t('board.folder.trash'), async () => {
    const done = await archive()!.trash(item.folder!)
    if (done.ok) { say(t('board.folder.trashed')); after() } else if (done.error !== 'cancelled') say(why(done.error))
  }, 'desk-icon', { data: { key: 'fold-away:' + key } }) : null)

export const folderNotice = (warnings: readonly string[] | undefined): Child => (warnings?.length
  ? el('p', { className: 'desk-wb-stand desk-wb-stand--warn desk-wb-unwritten', role: 'status', title: warnings.slice(0, 5).join('\n') }, t('board.folder.unwritten'), ' ',
    button(t('board.folder.look'), () => openSettings({ page: 'safety', focus: 'data.archive' }), 'desk-act', { lead: icon('folder', 14), data: { key: 'fold-look' } })) : null)
