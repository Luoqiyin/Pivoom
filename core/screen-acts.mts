// What a member does in a browser or on the screen, one line each: a call may hold a whole row of them.
import { words, type Language } from './language.mts'

type Fields = Record<string, unknown>
export type RawAct = { name: string; input: Fields }
export type Act = 'open' | 'picture' | 'click' | 'type' | 'key' | 'scroll' | 'wait' | 'hover' | 'drag' | 'script' | 'read' | 'find' | 'fill' | 'console' | 'network' | 'resize' | 'upload'

const SCREEN = /browser|chrome|computer|playwright/i
const KEPT = ['action', 'url', 'text', 'duration', 'width', 'height', 'query', 'name']
const isObject = (value: unknown): value is Fields => typeof value === 'object' && value !== null && !Array.isArray(value)
const small = (input: Fields): Fields => Object.fromEntries(KEPT.flatMap((key): [string, string | number][] => {
  const value = input[key]
  return typeof value === 'number' ? [[key, value]] : typeof value === 'string' ? [[key, value.slice(0, 200)]] : []
}))

const BY_NAME: Record<string, Act> = { navigate: 'open', preview_start: 'open', open_application: 'open', screenshot: 'picture', zoom: 'picture', left_click: 'click', right_click: 'click', double_click: 'click', triple_click: 'click',
  type: 'type', key: 'key', scroll: 'scroll', scroll_to: 'scroll', wait: 'wait', hover: 'hover', mouse_move: 'hover', left_click_drag: 'drag', javascript_tool: 'script', read_page: 'read', get_page_text: 'read',
  find: 'find', form_input: 'fill', read_console_messages: 'console', read_network_requests: 'network', resize_window: 'resize', file_upload: 'upload' }
const own = (key: unknown) => typeof key === 'string' && Object.hasOwn(BY_NAME, key) ? BY_NAME[key]! : null

/** The calls in this one that are about a page or the screen; none when it is another tool. */
export function rawActs(tool: string, input: Fields): RawAct[] {
  const parts = tool.split('__')
  if (parts.length < 2 || !SCREEN.test(parts.slice(0, -1).join('_'))) return []
  const list = Array.isArray(input.actions) ? input.actions.filter(isObject) : null
  if (!list) return [{ name: parts.at(-1)!, input: small(input) }]
  return list.slice(0, 60).map((one) => typeof one.name === 'string' && isObject(one.input) ? { name: one.name, input: small(one.input) } : { name: 'computer', input: small(one) })
}

/** Said in the user's language. What is not known by name is left out, not guessed. */
export function actLines(acts: readonly RawAct[], language: Language): string[] {
  const said = words(language).acts
  return acts.flatMap(({ name, input }) => {
    const act = own(name) ?? own(input?.action)
    if (!act) return []
    const { url, text, duration, width, height, query } = input
    const what = act === 'open' ? (typeof url === 'string' ? /^[a-z]+:\/\/(?:[^/@?#]*@)?([^/:?#]+)/i.exec(url)?.[1] ?? (/^(?:back|forward)$/.test(url) ? url : /^[\w.-]+/.exec(url)?.[0]) : typeof input.name === 'string' ? input.name : undefined)
      : act === 'wait' ? (typeof duration === 'number' ? said.seconds(duration) : undefined)
      : act === 'resize' ? (typeof width === 'number' && typeof height === 'number' ? width + ' × ' + height : undefined)
      : act === 'type' || act === 'key' ? text : act === 'find' ? query : undefined
    return [said.names[act] + (typeof what === 'string' && what ? ' ' + Array.from(what.replace(/\s+/g, ' ')).slice(0, 80).join('') : '')]
  })
}
