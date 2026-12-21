import type { LibraryEntry, ProjectWhitelistItem } from '../../../src/shared/types';
import { projectKey, repoKeyFor, type MemoryStore } from './memory-store';

const labels = new Map(Object.entries({
  user_name: '称呼', tone_style: '交流偏好', primary_stack: '技术偏好',
  coding_rules: '开发约定', project_note: '项目备注', last_task: '上次进展', legacy_profile: '个人档案',
}));

/** Old entries used a display name or a folder name. Only resolve unambiguous aliases. */
export function memoryLibrary(
  store: Pick<MemoryStore, 'readMemoryV2' | 'readRecentSessions'>,
  projects: ProjectWhitelistItem[],
): LibraryEntry[] {
  const names = new Map<string, Set<ProjectWhitelistItem>>();
  for (const p of projects) {
    for (const alias of [projectKey(p.path), p.name.toLowerCase(), repoKeyFor(p.path)]) {
      const owners = names.get(alias) ?? new Set<ProjectWhitelistItem>();
      owners.add(p);
      names.set(alias, owners);
    }
  }
  const owner = (key: string) => {
    const matches = names.get(key.toLowerCase());
    return matches?.size === 1 ? [...matches][0].name : '归属待确认';
  };
  const data = store.readMemoryV2();
  const rows: LibraryEntry[] = [];
  const append = (entries: typeof data.global, kind: 'personal' | 'project', project: string) => {
    for (const item of entries) {
      const title = kind === 'personal' && item.key === 'project_note' ? '个人备注' : labels.get(item.key) ?? '备注';
      rows.push({ kind, title, project, text: item.value, pinned: item.pinned, time: item.updatedAt });
    }
  };
  append(data.global, 'personal', '');
  for (const [key, entries] of Object.entries(data.repos)) append(entries, 'project', owner(key));
  for (const record of store.readRecentSessions(512)) {
    const ref = typeof record.repo === 'string' && record.repo ? record.repo : record.project;
    rows.push({
      kind: 'summary', title: '会话摘要', project: owner(ref), text: record.summary,
      pinned: false, time: Date.parse(record.timestamp) || 0,
    });
  }
  return rows.sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.time - a.time);
}
