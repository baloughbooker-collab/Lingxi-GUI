/**
 * 零 Token 群/Bot 新消息守望器：本地回环监听 DS Bot 群消息与指定 Bot 历史，
 * 平时消耗 0 LLM Token；仅当出现新消息且当前说话轮次静止时输出摘要并 exit(0)，自动唤醒总控。
 *
 * 用法：
 *   node scripts/dsh-watch-group.mjs [--group=灵犀AGI开发组] [--bots=灵犀主程,灵犀质检] [--interval=3000] [--timeout=3600]
 */
import {connect, sleep} from './dsh-client.mjs'

const arg = (key, fallback) => process.argv.slice(2).find(s => s.startsWith(key))?.slice(key.length) ?? fallback
const wanted = arg('--group=', '灵犀AGI开发组')
const names = arg('--bots=', '灵犀主程,灵犀质检').split(',').map(s => s.trim()).filter(Boolean)
const intervalMs = Math.max(1000, Number(arg('--interval=', 3000)) || 3000)
const timeoutSec = Math.max(5, Number(arg('--timeout=', 3600)) || 3600)
const {apiGet} = connect('[dsh-watch]')
const find = (items, key) => items?.find(x => x.id === key || x.name === key)
const peak = (rows, key) => rows.reduce((max, x) => typeof x[key] === 'number' && x[key] > max ? x[key] : max, 0)
const summary = item => String(item.text || '').slice(0, 200)
const messages = (kind, id, n) => apiGet('/v1/' + kind + '/' + encodeURIComponent(id) + '/messages?limit=' + n)

async function main() {
  const [groups, bots] = await Promise.all([apiGet('/v1/groups'), apiGet('/v1/bots')])
  const group = find(groups.groups, wanted) || null
  const targets = names.map(name => find(bots.bots, name)).filter(Boolean)
  if (!group && !targets.length) {
    console.error('[dsh-watch] No matching group or bots found')
    process.exit(2)
  }
  const history = group ? (await messages('groups', group.id, 15)).items ?? [] : []
  const seen = new Set(history.map(m => m.id).filter(Boolean))
  const since = peak(history, 'time'), seq = new Map()
  for (const bot of targets) seq.set(bot.id, peak((await messages('bots', bot.id, 10)).items ?? [], 'seq'))
  if (process.argv.includes('--dry-baseline')) {
    console.log('[dsh-watch] BASELINE_OK:', JSON.stringify({
      group: group && {id: group.id, name: group.name, seen: seen.size},
      bots: targets.map(({id, name}) => ({id, name, seq: seq.get(id)}))
    }))
    return
  }
  const deadline = Date.now() + timeoutSec * 1000
  while (Date.now() < deadline) {
    await sleep(intervalMs)
    const groupItems = [], botItems = []
    let busy = false
    if (group) try {
      const page = await messages('groups', group.id, 10)
      busy = !!(page.running || page.speaking)
      for (const m of page.items ?? []) {
        if (!['user', 'bot'].includes(m.kind) || seen.has(m.id) || typeof m.time === 'number' && m.time <= since) continue
        groupItems.push({id: m.id, name: m.name || m.kind, time: m.time, text: summary(m)})
      }
    } catch { /* Retry a transient read on the next poll. */ }
    for (const bot of targets) try {
      const page = await messages('bots', bot.id, 8)
      for (const m of page.items ?? []) {
        if (m.kind !== 'bot' || typeof m.seq === 'number' && m.seq <= seq.get(bot.id)) continue
        botItems.push({bot: bot.name, seq: m.seq, time: m.time, text: summary(m)})
      }
    } catch { /* Other bots remain readable. */ }
    if (!busy && (groupItems.length || botItems.length)) {
      await sleep(1200)
      console.log('[dsh-watch] NEW_MESSAGES:', JSON.stringify({
        event: 'new_messages', group: group ? group.name : null, groupItems, botItems
      }))
      return
    }
  }
  console.log('[dsh-watch] IDLE_TIMEOUT:', JSON.stringify({event: 'idle_timeout', timeoutSec}))
}
main().then(() => process.exit(0)).catch(err => {
  console.error('[dsh-watch] ERR:', err instanceof Error ? err.message : String(err))
  process.exit(1)
})
