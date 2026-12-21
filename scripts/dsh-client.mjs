import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const home = os.homedir()
const app = process.env.APPDATA
function read(file, parse = JSON.parse) {
  try { return parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}
function endpoint() {
  const explicit = process.env.DS_BOT_API_ENDPOINT?.trim()
  if (explicit) return explicit
  const dir = app && read(path.join(app, 'DS Bot', 'locations.json'))?.dataDir
  const roots = [path.join(home, '.dsh'), path.join(home, '.ds-bot')]
  if (typeof dir === 'string' && dir.trim()) roots.unshift(dir.trim())
  for (const root of roots) {
    const url = read(path.join(root, 'bot', 'api-endpoint.json'))?.baseUrl
    if (typeof url === 'string' && url.trim()) return url.trim()
  }
}
export function connect(label) {
  const baseUrl = endpoint()?.replace(/\/+$/, '')
  const token = process.env.DS_BOT_API_TOKEN?.trim() ||
    read(path.join(app || path.join(home, 'AppData', 'Roaming'), 'lingxi-agi', 'ds-bot-token.txt'), s => s.trim())
  if (!baseUrl || !token) {
    console.error(label, 'Missing DS Bot endpoint or ds-bot-token.txt')
    process.exit(2)
  }
  const headers = {Authorization: 'Bearer ' + token}
  async function apiGet(route, signal) {
    const res = await fetch(baseUrl + route, {headers, signal})
    if (!res.ok) throw Error('HTTP ' + res.status + (label === '[dsh-watch]' ? ' on ' + route : ''))
    return res.json()
  }
  return {apiGet, headers, baseUrl}
}
