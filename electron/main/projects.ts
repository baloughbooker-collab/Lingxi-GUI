import type { LingxiConfig, ProjectWhitelistItem } from '../../src/shared/types';

export function currentProject(cfg: LingxiConfig): ProjectWhitelistItem | null {
  return cfg.projects.find((p) => p.id === cfg.activeProjectId) ?? cfg.projects[0] ?? null;
}

/** 保留白名单顺序，仅当同一处名称被更完整的名称覆盖时改选，如 app 与 app-web。 */
export function namedProject(cfg: LingxiConfig, text: string): ProjectWhitelistItem | null {
  let match: ProjectWhitelistItem | null = null;
  let start = -1;
  for (const project of cfg.projects) {
    if (!project.name) continue;
    const index = text.indexOf(project.name);
    if (index < 0) continue;
    if (match && (index > start || index + project.name.length < start + match.name.length)) continue;
    if (!match || project.name.length > match.name.length) {
      match = project;
      start = index;
    }
  }
  return match;
}
