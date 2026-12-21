import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app, safeStorage } from 'electron';
import type { LingxiConfig, ProjectWhitelistItem } from '../../../src/shared/types';
import { VOICE_LIMIT, normalizeVoiceTokenLimit } from '../voice/voice-budget';

function createDefaultConfig(): LingxiConfig {
  return {
    dashscopeApiKey: process.env.DASHSCOPE_API_KEY ?? '',
    dashscopeWorkspaceId: process.env.DASHSCOPE_WORKSPACE_ID ?? '',
    realtimeEndpoint: process.env.DASHSCOPE_REALTIME_URL ?? '',
    realtimeModel: process.env.DASHSCOPE_REALTIME_MODEL ?? 'qwen3.8-omni-flash-realtime',
    voice: process.env.DASHSCOPE_VOICE ?? 'Tina',
    wakeWordHotkey: 'Alt+Shift+Space',
    silenceTimeoutSec: 25,
    autoLaunch: false,
    taskVoiceFeedback: true,
    voiceTokenLimit: VOICE_LIMIT,
    textTestEndpoint: 'http://127.0.0.1:3425/v1/chat/completions',
    textTestModel: 'auto/glm-5.3-flash',
    textTestApiKey: '',
    workspaceRoot: os.homedir(),
    // 白名单默认为空：项目目录是每台机器自己的事，新用户在设置面板里添加
    activeProjectId: '',
    projects: [],
  };
}

/**
 * 项目白名单落盘/读取前的整型：字段补齐、路径必须为绝对路径、按 id 去重。
 * 不在这里校验目录是否存在——目录可能暂时被移走或还没建好，把既有条目悄悄丢掉反而危险；
 * 「添加目录」时的存在性校验由主进程 IPC 负责，能给用户明确的错误提示。
 */
export function normalizeProjects(projects: unknown): ProjectWhitelistItem[] {
  if (!Array.isArray(projects)) return [];
  const seen = new Set<string>();
  const out: ProjectWhitelistItem[] = [];
  for (const raw of projects as Array<Record<string, unknown>>) {
    const projectPath = typeof raw?.path === 'string' ? raw.path.trim() : '';
    if (!projectPath || !path.isAbsolute(projectPath)) continue;
    const name =
      typeof raw?.name === 'string' && raw.name.trim() ? raw.name.trim() : path.basename(projectPath) || projectPath;
    let id = typeof raw?.id === 'string' && raw.id.trim() ? raw.id.trim() : name.toLowerCase();
    while (seen.has(id)) id = `${id}-${seen.size + 1}`;
    seen.add(id);
    const aliases = Array.isArray(raw?.aliases)
      ? (raw.aliases as unknown[]).map((a) => String(a).trim()).filter(Boolean)
      : [];
    const defaultAgent =
      typeof raw?.defaultAgent === 'string' && raw.defaultAgent
        ? (raw.defaultAgent as ProjectWhitelistItem['defaultAgent'])
        : 'agy';
    out.push({
      id,
      name,
      aliases,
      path: projectPath,
      defaultAgent,
      ...(typeof raw?.lastConversationId === 'string' && raw.lastConversationId
        ? { lastConversationId: raw.lastConversationId }
        : {}),
    });
  }
  return out;
}

let dotEnvLoaded = false;

/**
 * 应用根目录存在 .env 时，把 KEY=VALUE 注入 process.env（已存在的环境变量优先）。
 * 只在首次 load() 时读取一次；文件缺失或解析失败则静默回退。
 */
function loadDotEnvFile(): void {
  if (dotEnvLoaded) return;
  dotEnvLoaded = true;
  try {
    const envPath = path.join(app.getAppPath(), '.env');
    if (!fs.existsSync(envPath)) return;
    const lines = fs.readFileSync(envPath, 'utf-8').split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim().replace(/^export\s+/, '');
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || process.env[key] !== undefined) continue;
      let value = line.slice(eq + 1).trim();
      if (
        value.length >= 2 &&
        ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
      ) {
        value = value.slice(1, -1);
      }
      process.env[key] = value;
    }
  } catch {
    // .env 不可读时沿用系统环境变量
  }
}

interface StoredConfigFile extends Omit<LingxiConfig, 'dashscopeApiKey'> {
  dashscopeApiKeyEncrypted?: string;
  dashscopeApiKeyPlain?: string;
}

export class ConfigStore {
  private readonly dataDir: string;
  private readonly configPath: string;
  private diskCopy: string | undefined;
  private unreadable = false;
  private encrypted?: string;
  private cached: LingxiConfig | null = null;

  constructor(customDataDir?: string) {
    this.dataDir = customDataDir ?? path.join(app.getPath('appData'), 'lingxi-agi');
    this.configPath = path.join(this.dataDir, 'config.json');
  }

  getDataDir(): string {
    return this.dataDir;
  }

  load(): LingxiConfig {
    if (this.cached) {
      return this.cached;
    }

    loadDotEnvFile();
    fs.mkdirSync(this.dataDir, { recursive: true });
    const defaults = createDefaultConfig();

    if (!fs.existsSync(this.configPath)) {
      this.cached = defaults;
      this.save(defaults);
      return defaults;
    }

    try {
      this.diskCopy = fs.readFileSync(this.configPath, 'utf-8');
      const raw = JSON.parse(this.diskCopy) as Partial<StoredConfigFile>;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('配置格式错误');
      this.encrypted = raw.dashscopeApiKeyEncrypted;
      const apiKey = this.decryptApiKey(raw) || process.env.DASHSCOPE_API_KEY || '';
      const {
        dashscopeApiKeyEncrypted: _enc,
        dashscopeApiKeyPlain: _plain,
        ...cleanRaw
      } = raw;
      const model = cleanRaw.realtimeModel ?? defaults.realtimeModel;
      const rawVoice = cleanRaw.voice ?? defaults.voice;
      const normalizedVoice =
        model.includes('qwen3.8-omni') && rawVoice === 'longanqian_v3.1' ? 'Tina' : rawVoice;

      const merged: LingxiConfig = {
        ...defaults,
        ...cleanRaw,
        dashscopeApiKey: apiKey,
        realtimeModel: model,
        voice: normalizedVoice,
        voiceTokenLimit: normalizeVoiceTokenLimit(cleanRaw.voiceTokenLimit),
        wakeWordHotkey: cleanRaw.wakeWordHotkey || defaults.wakeWordHotkey,
        projects: normalizeProjects(
          Array.isArray(cleanRaw.projects) && cleanRaw.projects.length > 0
            ? cleanRaw.projects
            : defaults.projects,
        ),
      };
      this.cached = merged;
      // Alt+Space 被 Windows 系统菜单占用：旧配置若仍是它则迁移到新默认值并立即回写磁盘
      if (merged.wakeWordHotkey === 'Alt+Space') this.save({ wakeWordHotkey: defaults.wakeWordHotkey });
      return this.cached;
    } catch {
      if (this.cached) return this.cached; // 迁移回写失败，保留已读取的设置
      this.unreadable = true;
      this.cached = defaults;
      return defaults;
    }
  }

  save(partial: Partial<LingxiConfig>): LingxiConfig {
    const current = this.cached ?? this.load();
    if (this.unreadable) throw Error('配置读取失败，已保留原文件。请修复配置后重启灵犀。');
    const defined: Partial<LingxiConfig> = {};
    for (const [key, value] of Object.entries(partial)) {
      if (value !== undefined) {
        (defined as Record<string, unknown>)[key] = value;
      }
    }
    const next: LingxiConfig = {
      ...current,
      ...defined,
      voiceTokenLimit: normalizeVoiceTokenLimit(
        defined.voiceTokenLimit !== undefined ? defined.voiceTokenLimit : current.voiceTokenLimit,
      ),
      projects: normalizeProjects(defined.projects ?? current.projects),
    };
    // 当前项目被移出白名单后落到第一个，保证 activeProjectId 永远指向白名单内的条目
    if (next.activeProjectId && !next.projects.some((p) => p.id === next.activeProjectId)) {
      next.activeProjectId = next.projects[0]?.id ?? '';
    }

    fs.mkdirSync(this.dataDir, { recursive: true });

    const {
      dashscopeApiKey,
      dashscopeApiKeyEncrypted: _enc,
      dashscopeApiKeyPlain: _plain,
      ...rest
    } = next as LingxiConfig & StoredConfigFile;
    const toDisk: StoredConfigFile = { ...rest };
    if (this.encrypted && defined.dashscopeApiKey !== '' && next.dashscopeApiKey === current.dashscopeApiKey) {
      toDisk.dashscopeApiKeyEncrypted = this.encrypted;
    } else if (dashscopeApiKey) {
      if (safeStorage.isEncryptionAvailable()) {
        toDisk.dashscopeApiKeyEncrypted = safeStorage.encryptString(dashscopeApiKey).toString('base64');
      } else {
        toDisk.dashscopeApiKeyPlain = dashscopeApiKey;
      }
    }

    const content = JSON.stringify(toDisk, null, 2);
    const temp = this.configPath + '.' + process.pid + '.tmp';
    try {
      fs.writeFileSync(temp, content, { mode: 0o600 });
      const disk = fs.existsSync(this.configPath) ? fs.readFileSync(this.configPath, 'utf8') : undefined;
      if (disk !== this.diskCopy) throw Error('配置已在其他窗口更改，请重启灵犀后再保存。');
      fs.renameSync(temp, this.configPath);
    } finally {
      fs.rmSync(temp, { force: true });
    }
    this.diskCopy = content;
    this.encrypted = toDisk.dashscopeApiKeyEncrypted;
    this.cached = next;
    return next;
  }

  private decryptApiKey(raw: Partial<StoredConfigFile>): string {
    if (raw.dashscopeApiKeyEncrypted && safeStorage.isEncryptionAvailable()) {
      try {
        return safeStorage.decryptString(Buffer.from(raw.dashscopeApiKeyEncrypted, 'base64'));
      } catch {
        return '';
      }
    }
    return raw.dashscopeApiKeyPlain ?? '';
  }
}
