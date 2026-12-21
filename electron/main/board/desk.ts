import { boardStage, retired, decisionLabel } from '../../../src/shared/disposition';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type {
  Attention,
  DeskAction,
  DeskItem,
  DeskReply,
  DeskSummary,
  DeskReport,
  DeskWorkerStatus,
  Leader,
  LingxiConfig,
} from '../../../src/shared/types';
import type { TaskRunner, TaskTargetOverride, SettleInfo, TaskBoardUpdate } from '../task-runner';
import { STOP_UNCONFIRMED } from '../agent/brain-adapter';
import { parseTemporary } from '../store/temporary-preferences';
import { route } from '../store/evidence';
import {
  verifyArtifacts,
  previewBundle,
  recoverArtifacts,
  primaryFile,
  type PreviewBundle,
  type Artifact,
} from './artifact';

type RecordItem = DeskItem & {
  workspace: string;
  projectId: string;
  instruction: string;
  created: number;
  root: string;
  entries: DeskReport['entries'];
  artifacts: Artifact[];
  referenceId?: string;
  referencePath?: string;
  referenceProject?: string;
  memoryTopic?: string;
  verbatimContent?: string;
  raw: string;
  sourceCardId?: string;
  sourceUpdatedAt?: number;
};
interface Hooks {
  everyday?:(raw:string)=>DeskReply|null;
  config: () => LingxiConfig;
  runner: TaskRunner;
  change: () => void;
  tell: (text: string, speak: boolean) => void;
  board: (u: TaskBoardUpdate) => void;
  arrived: (id: string) => void;
  retire?: (id: string) => void;
  focus?: (id: string) => void;
  choosingTime?: () => boolean;
  open: (id: string) => void;
  preview: (url: PreviewBundle, title: string, thumbnail: boolean, id: string) => Promise<string | undefined>;
  temporaryAdvice?: (project:LingxiConfig['projects'][number])=>string|undefined;
  review: (text: string) => DeskReply | null;
  now?: () => number;
}
const live = (r: DeskItem) => ['starting', 'running', 'approval', 'stale'].includes(r.state);
const answer = (
  message: string,
  ok = true,
  extra?: Partial<Pick<DeskReply, 'dispatched' | 'needsLeader'>>,
): DeskReply => ({ ok, message, ...extra });
const name = (leader?: Leader) => (leader === 'codex' ? 'Codex' : leader === 'agy' ? '反重力' : '待选择');
const strip = (s: string) =>
  s
    .replace(/[\s。，、,！!]/g, '')
    .replace(/^(?:嗯|好)?(?:灵犀|灵溪)?(?:麻烦你|请)?/, '')
    .replace(/[吧啊呀]$/, '');
export function chosen(raw: string, pending = false): Leader | undefined {
  const s = strip(raw).toLowerCase();
  if (
    /不要|别|不选|不用|不让|不能|不交|先不|暂不|取消|还是|或者|推荐|建议|如果|假如|假设|例如|比如|提到|要不要|可以吗|[吗呢?？「」“”"]/.test(
      s,
    ) ||
    (/codex/.test(s) && /反重力|antigravity|agy/.test(s))
  )
    return;
  if (
    pending &&
    !/^(?:(?:我)?(?:这次|这回|本次|这个任务)?(?:就|决定)?(?:交给|让|选|选择|用|指定|换成|换到|改用))?(codex|反重力|antigravity|agy)(?:来|带队|负责|来做|来带队|来负责|接手|来执行|做)?$/.test(
      s,
    )
  )
    return;
  const hit =
    /^(?:我)?(?:这次|这回|本次|这个任务)?(?:就|决定)?(?:交给|让|选|选择|用|指定|换成|换到|改用)(codex|反重力|antigravity|agy)(?=$|来|去|做|改|带队|负责|执行|接手|处理|写|帮|开发|设计|实现|继续|修|建|完成)/.exec(
      s,
    ) ?? (pending ? /^(codex|反重力|antigravity|agy)(?:来|带队|负责|来做)?$/.exec(s) : null);
  return hit ? (hit[1] === 'codex' ? 'codex' : 'agy') : undefined;
}
function priority(text: string): Attention | undefined {
  if (/放(?:在)?看板|只存看板|不用叫我|别打扰|不要提醒|静默|不用提醒|仅看板|不用弹|不要弹|先别弹/.test(text))
    return 'quiet';
  if (/(?:做好|做完|完成|验收通过)(?:后|了|以后|就|请|时)*直接(?:给我)?打开/.test(strip(text))) return 'open';
  if (/取消关注|不用等|不等了/.test(text)) return 'normal';
  if (
    /我(?:在|正|就)?等(?:着|结果|这|它|你|看|完成|做好|[，。 ,]|$)|做[好完].{0,5}(?:叫我|告诉我|给我看|提醒|让我看)|完成.{0,6}(?:给我看|让我看|通知|叫我|提醒|告诉我)|关注这个/.test(
      text,
    )
  )
    return 'watch';
}
function item(r: RecordItem): DeskItem {
  const {
    id,
    projectId,
    project,
    title,
    state,
    leader,
    attention,
    version,
    parentId,
    lastActivityAt,
    message,
    workerStatus,
    preview,
    unsaved,
  } = r;
  return {
    id,
    projectId,
    project,
    title,
    state,
    leader,
    attention,
    version,
    parentId,
    lastActivityAt,
    message,
    workerStatus,
    preview,
    unsaved,
    disposition: r.disposition,
    acceptedParts: r.acceptedParts,
    remaining: r.remaining,
    decisionNote: r.decisionNote,
  };
}
function write(file: string, data: unknown) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data), 'utf8');
  fs.renameSync(tmp, file);
}
export class Desk {
  private dir: string;
  private rows: RecordItem[] = [];
  private popup?: string;
  private reportId?: string;
  private thumbnail?: string;
  private thumbs = new Map<string, Promise<string | undefined>>();
  private thumbTail = Promise.resolve();
  private revision = 0;
  private pinned?: string;
  private quiet = false;
  private timer?: ReturnType<typeof setTimeout>;
  private now: () => number;
  private recent?: { text: string; at: number; id: string };
  constructor(
    dir: string,
    private h: Hooks,
  ) {
    this.now = h.now ?? Date.now;
    this.dir = path.join(dir, 'deliveries');
    fs.mkdirSync(this.dir, { recursive: true });
    for (const file of fs.readdirSync(this.dir)) {
      try {
        if (file === 'preferences.json')
          this.quiet = JSON.parse(fs.readFileSync(path.join(this.dir, file), 'utf8')).quiet === true;
        if (!/^task-[a-f\d-]+\.json$/.test(file)) continue;
        const r: RecordItem = JSON.parse(fs.readFileSync(path.join(this.dir, file), 'utf8'));
        if (r.id + '.json' !== file || !Array.isArray(r.entries) || !Array.isArray(r.artifacts)) throw Error();
        if (r.state === 'failed' && !r.artifacts.length && this.project(r)) {
          const report = r.entries.find((e) => e.stage === '执行报告')?.text;
          if (report) {
            r.artifacts = recoverArtifacts(r.workspace, report);
            r.preview = !!primaryFile(r.artifacts);
          }
        }
        this.rows.push(r);
      } catch {
        h.tell('有一份记录无法打开，已保留原文件。', false);
      }
    }
    this.rows.sort((a, b) => b.created - a.created);
    for (const r of this.rows) {
      if (!live(r) && r.state !== 'queued') continue;
      r.state = 'interrupted';
      r.message = '上次运行已中断，实际结果未知。请先核对文件，未自动重做。';
      this.log(r, '重新启动', r.message);
      this.save(r);
      this.sync(r);
      h.tell(r.project + ' · ' + r.message, false);
    }
  }
  private log(r: RecordItem, stage: string, text: string) {
    r.lastActivityAt = this.now();
    r.entries.push({ stage, text, at: r.lastActivityAt });
  }
  private save(r: RecordItem) {
    try {
      delete r.unsaved;
      write(path.join(this.dir, r.id + '.json'), r);
      return true;
    } catch {
      r.unsaved = true;
      return false;
    }
  }
  private change(r?: RecordItem) {
    if (r) this.save(r);
    this.revision++;
    this.h.change();
  }
  private sync(r: RecordItem) {
    const subState =
      r.state === 'running'
        ? 'executing'
        : r.state === 'verified'
          ? 'verified'
          : r.state === 'failed'
            ? 'escalated'
            : 'queued';
    this.h.board({
      runId: r.id,
      title: r.title,
      status: boardStage(r),
      running: r.state === 'running',
      progress: r.disposition
        ? [decisionLabel(r), r.remaining || r.decisionNote].filter(Boolean).join(' · ')
        : r.message,
      activityAt: r.lastActivityAt,
      workRole: 'leader',
      ...(r.leader ? { executorId: r.leader } : {}),
      subState,
    });
  }
  private show(r?: RecordItem) {
    if (r && r.state !== 'draft') {
      this.pinned = r.id;
      this.h.focus?.(r.id);
    }
    this.popup = r?.id;
    this.thumbnail = undefined;
    this.change();
    if (r?.preview && r.state === 'verified') void this.render(r, true);
  }
  hide() {
    this.reportId = undefined;
    this.show();
  }
  focusReport(id?: string) {
    this.pinned = id;
  }
  currentPreview(id?: string) {
    const target = id ?? this.popup ?? this.reportId ?? this.pinned;
    if (target) return this.rows.find((r) => r.id === target);
    const active = this.h.config().activeProjectId;
    return this.rows.find((r) => r.projectId === active && !retired(r) && !this.newer(r) && !!this.project(r));
  }
  present(id?: string): DeskReply {
    const r = this.currentPreview(id);
    if (!r) return answer(id ? '找不到这份交付，请在工作台选择。' : '当前项目还没有可看的成果。', false);
    if (!r.preview || !this.project(r))
      return answer(
        live(r)
          ? '这一版还在处理，暂时没有可用预览。'
          : r.state === 'draft'
            ? '这项还在等你选主脑。'
            : r.state === 'failed'
              ? '这一版没有可打开的画面，可以说“看报告”查原因。'
              : '没有可直接展示的文件，请在工作台核对交付清单。',
        false,
      );
    let bundle: PreviewBundle;
    try {
      bundle = previewBundle(r.workspace, r.artifacts);
    } catch {
      return answer('交付文件缺失或已变化，未打开，请核对这一版。', false);
    }
    this.pinned = r.id;
    this.h.focus?.(r.id);
    void this.render(r, false, bundle).then((res) => {
      if (!res.ok) this.h.tell(res.message, true);
    });
    return answer(r.state === 'verified' ? '正在打开成品。' : '给你打开试用版，还有检查未通过。');
  }
  visible() {
    return !!this.popup;
  }
  silence() {
    return this.quiet || this.rows.find(live)?.attention === 'quiet';
  }
  isFinished(id: string) {
    const r = this.rows.find((x) => x.id === id);
    return !!r && !live(r) && !['queued', 'draft'].includes(r.state);
  }
  private newer(r: RecordItem) {
    return this.rows.some(
      (v) => v.root === r.root && v.projectId === r.projectId && v.version > r.version && v.state !== 'cancelled',
    );
  }
  snapshot(): DeskSummary {
    const popup = this.rows.find((r) => r.id === this.popup);
    const current = new Map<string, number>();
    for (const r of this.rows)
      if (r.state !== 'cancelled') {
        const key = r.projectId + '|' + r.root;
        current.set(key, Math.max(current.get(key) ?? 0, r.version));
      }
    return {
      items: this.rows.map((r) => ({
        ...item(r),
        superseded: (current.get(r.projectId + '|' + r.root) ?? 0) > r.version,
      })),
      popup: popup ? item(popup) : undefined,
      thumbnail: this.thumbnail,
      reportId: this.reportId,
      revision: this.revision,
      quiet: this.quiet,
    };
  }
  private project(r: RecordItem) {
    const cfg = this.h.config();
    if (
      r.referenceId &&
      !cfg.projects.some((p) => p.id === r.referenceId && p.path === r.referencePath && p.name === r.referenceProject)
    )
      return;
    return cfg.projects.find((p) => p.id === r.projectId && p.path === r.workspace);
  }
  private read(r: RecordItem): DeskReply {
    return {
      ok: true,
      message: '已读取记录',
      report: {
        ...item(r),
        superseded: this.newer(r),
        workspace: r.workspace,
        instruction: r.instruction,
        files: r.artifacts.map((a) => a.name),
        entries: r.entries,
      },
    };
  }
  private async render(r: RecordItem, thumb = false, ready?: PreviewBundle): Promise<DeskReply> {
    if (!r.preview || !this.project(r) || !['verified', 'failed'].includes(r.state))
      return answer('没有可核对的预览，请查看报告和变更清单。', false);
    try {
      const title =
        (r.state === 'verified' ? '成品' : '试用版 · 技术检查未通过') +
        ' · V' +
        r.version +
        ' · ' +
        r.title.slice(0, 60);
      if (thumb) {
        let cached = this.thumbs.get(r.id);
        if (!cached) {
          cached = this.thumbTail.then(async () => {
            if (!this.project(r)) return;
            return this.h.preview(previewBundle(r.workspace, r.artifacts), title, true, r.id);
          });
          this.thumbTail = cached.then(
            () => {},
            () => {},
          );
          if (this.thumbs.size >= 12) this.thumbs.delete(this.thumbs.keys().next().value!);
          this.thumbs.set(r.id, cached);
        }
        const data = await cached;
        if (this.popup === r.id && this.thumbnail !== data) {
          this.thumbnail = data;
          this.change();
        }
        return { ...answer('缩略图'), thumbnail: data };
      }
      await this.h.preview(ready ?? previewBundle(r.workspace, r.artifacts), title, false, r.id);
      if (this.popup === r.id) this.show();
      return answer('已打开本地预览。');
    } catch (e) {
      this.thumbs.delete(r.id);
      return answer('预览未打开。' + String(e), false);
    }
  }
  private arm(delayMs?: number) {
    clearTimeout(this.timer);
    const r = this.rows.find(live);
    if (!r || r.state === 'approval' || r.state === 'stale') return;
    const wait = delayMs ?? Math.max(1, r.lastActivityAt + 120000 - this.now());
    this.timer = setTimeout(() => this.check(), Math.max(1, wait));
    this.timer.unref();
  }
  dispose() {
    clearTimeout(this.timer);
  }
  check() {
    const r = this.rows.find(live);
    if (!r || r.state === 'approval' || r.state === 'stale') return;
    if (this.now() - r.lastActivityAt < 120000) {
      this.arm();
      return;
    }
    const DSH_RUNNING_GRACE_MS = 10 * 60_000;
    if (r.workerStatus?.status === 'completed') {
      r.lastActivityAt = this.now();
      this.arm();
      return;
    }
    if (r.workerStatus?.status === 'running' && this.now() - r.lastActivityAt <= DSH_RUNNING_GRACE_MS) {
      this.arm(Math.max(1, r.lastActivityAt + DSH_RUNNING_GRACE_MS + 1 - this.now()));
      return;
    }
    r.state = 'stale';
    r.message = '两分钟没有新消息，无法确认仍在执行。上次进展为 ' + r.message.slice(0, 100);
    this.sync(r);
    this.change(r);
    if (!this.silence()) this.h.tell(r.project + ' · ' + r.message, true);
  }
  progress(update: TaskBoardUpdate) {
    const r = this.rows.find((r) => r.id === update.runId);
    if (!r || !live(r) || !update.progress || update.status === 'done' || update.status === 'blocked') return;
    r.state = update.execution==='uncertain'?'stale':update.execution==='waiting'?'starting':update.running?'running':'approval';
    r.message = update.progress;
    this.log(r, '进度', r.message);
    this.change(r);
    this.arm();
  }
  verdict() {
    this.check();
    const r = this.rows.find(live) ?? this.rows[0];
    return r
      ? r.project +
          ' · ' +
          name(r.leader) +
          ' · ' +
          (r.disposition ? decisionLabel(r) + ' ' + (r.remaining || r.decisionNote || '') : r.message)
      : '灵犀暂无本地任务记录。';
  }
  private supplement(raw: string) {
    const cfg = this.h.config();
    const order = /(?:第|v)([123456789一二三四五六七八九])(?:版)?/i.exec(raw);
    const version = order ? Number(order[1]) || '零一二三四五六七八九'.indexOf(order[1]) : 0;
    const { work } = route(cfg, raw);
    const hit = this.rows.filter(
      (r) => r.projectId === work.id && (version ? r.version === version : r.state === 'verified' || live(r)),
    );
    const day = /昨天|前天/.exec(raw)?.[0];
    if (day) {
      const then = new Date(this.now());
      then.setDate(then.getDate() - (day === '昨天' ? 1 : 2));
      const matching = hit.filter((r) => new Date(r.lastActivityAt).toDateString() === then.toDateString());
      if (new Set(matching.map((r) => r.root)).size !== 1) throw Error('没有唯一匹配的日期与版本，请在看板里指定。');
      return matching[0];
    }
    const roots = new Set(hit.map((r) => r.root));
    if (!version && hit.some(live) && !/(昨天|上周|前天|之前|上一版)/.test(raw)) return hit.find(live);
    if (roots.size !== 1 || !hit.length) throw Error('请在看板的交付记录里点选要继续的版本。');
    return hit[0];
  }
  resumePath(runId:string|null) {
    const parent=runId && this.rows.find(r=>r.id===runId);
    return parent ? this.project(parent)?.path ?? null : undefined;
  }

  resumeCard(card:{id:string;runId:string|null;updatedAt:number;dshRunning?:boolean|null},instruction:string,projectPath:string|null) {
    const parent=card.runId ? this.rows.find(r=>r.id===card.runId) : undefined;
    if(card.dshRunning || (parent && (live(parent)||['queued','draft'].includes(parent.state))))
      return answer('原任务尚未结束，未重复派单。',false);
    if(!parent && card.runId?.startsWith('task-')) return answer('找不到原任务记录，未新建无关联任务。',false);
    const project=parent ? this.project(parent) : this.h.config().projects.find(p=>p.path===projectPath);
    if(!project || project.path!==projectPath) return answer('原项目已变化，未执行。',false);
    const existing=this.rows.find(r=>r.sourceCardId===card.id && r.state!=='cancelled' &&
      (r.sourceUpdatedAt===card.updatedAt || live(r)||r.state==='queued'||r.state==='draft'));
    if(existing){
      this.show(existing);
      return answer('已打开这张卡的续做记录，未重复派单。');
    }
    return this.request(instruction,instruction,{},parent?.id,true,undefined,
      {id:card.id,updatedAt:card.updatedAt,projectId:project.id});
  }

  request(
    instruction: string,
    raw: string,
    options: TaskTargetOverride = {},
    parentId?: string,
    handoff = false,
    linkedWorkId?: string,
    source?: {id:string;updatedAt:number;projectId:string},
  ): DeskReply {
    try {
      const daily=!source && this.h.everyday?.(raw);
      if(
        daily &&
        !(daily as { unmatched?: boolean }).unmatched &&
        daily.message !== '这句话还没对应到可以核对的电脑操作，没有执行。'
      )return daily;
      if (!source && parseTemporary(raw)) return this.h.review(raw) ?? answer('临时偏好没有保存。',false);
      instruction = instruction.trim();
      if (!instruction || !raw.trim() || instruction.length > 24000) return answer('请说出具体任务。', false);
      if (
        !source && this.recent &&
        this.recent.text === raw &&
        this.now() - this.recent.at < 3000 &&
        this.rows.some((r) => r.id === this.recent?.id && r.state !== 'cancelled')
      )
        return answer('刚才这条已收到，不重复创建。');
      const parent = parentId
        ? this.rows.find((r) => r.id === parentId)
        : !source && /接着|继续改|再加上|补充一下|追加|上一版|刚才那个/.test(raw)
          ? this.supplement(raw)
          : undefined;
      if (parentId && !parent) throw Error('没找到这一版。');
      const cfg = this.h.config();
      const base = parent ? this.project(parent) : undefined;
      if (parent && ['closed', 'paused'].includes(parent.disposition ?? ''))
        throw Error('请先在工作台的归档记录里重新打开这项任务。');
      if (parent && !base) throw Error('原项目目录已变化，不能接着写。');
      if (
        parent &&
        this.rows.some((r) => r.root === parent.root && r.version > parent.version && r.state !== 'cancelled')
      )
        throw Error('已有更新版本，请从最新版继续。');
      const linked = linkedWorkId
        ? cfg.projects.find((p) => p.id === linkedWorkId && p.id === cfg.activeProjectId)
        : undefined;
      if (linkedWorkId && (!linked || !parent || parent.state !== 'verified' || linked.id === parent.projectId))
        throw Error('请先核对当前工作项目与来源版本。');
      const {work,reference}=source
        ? {work:cfg.projects.find(p=>p.id===source.projectId),reference:undefined}
        : route(cfg, raw, linked ?? base);
      if(!work) return answer('未找到续做项目。',false);
      const normProject = (s: string) => s.trim().toLowerCase().replace(/[\s_-]+/g, '-');
      if (
        options.workProject &&
        ![work.id, work.name, ...work.aliases].some((c) => normProject(c) === normProject(options.workProject!))
      ) {
        const candidates = cfg.projects.map((p) => p.name || p.id).filter(Boolean).join('、');
        throw Error(
          candidates
            ? `请核对实际要改的项目（可选：${candidates}）。`
            : '请核对实际要改的项目。',
        );
      }
      if (
        options.referenceProject &&
        (!reference || ![reference.id, reference.name, ...reference.aliases].includes(options.referenceProject))
      )
        throw Error('请明确参考来源。');
      const topic =
        options.memoryTopic ??
        (reference ? raw.match(/(?:参考|借鉴|复用|沿用|照搬|模仿).*?的([^，。,！？\n]{1,40})/)?.[1] : undefined);
      if (reference && (!topic || !raw.includes(topic))) throw Error('请具体说明要参考的主题。');
      const id = 'task-' + randomUUID();
      const leader = linked || source
        ? undefined
        : (chosen(raw) ??
          (parent && !handoff && !/换人|换成|换到|改用|交接|重新选/.test(raw) ? parent.leader : undefined));
      const r: RecordItem = {
        id,
        projectId: work.id,
        project: work.name,
        workspace: work.path,
        sourceCardId:source?.id,
        sourceUpdatedAt:source?.updatedAt,
        instruction,
        raw,
        referenceId: reference?.id,
        referencePath: reference?.path,
        referenceProject: reference?.name,
        memoryTopic: topic,
        verbatimContent: options.verbatimContent,
        created: this.now(),
        lastActivityAt: this.now(),
        root: parent?.root ?? id,
        parentId: parent?.id,
        version: (parent?.version ?? 0) + 1,
        entries: [],
        artifacts: [],
        state: 'draft',
        title: instruction.slice(0, 80),
        attention: priority(raw) ?? 'normal',
        message: '等你选主脑，尚未执行。',
      };
      this.log(r,source?'续做来源':'你的原话',source?'看板卡 '+source.id+' · '+raw:raw);
      if (linked && parent)
        this.log(
          r,
          '同一目标',
          parent.project + ' · V' + parent.version + ' 已通过技术检查。仅关联编号，不带入另一项目的正文。',
        );
      if (reference) this.log(r, '引用范围', reference.name + ' · ' + topic + '（只读）');
      if (!this.save(r)) return answer('草稿保存失败，尚未执行，请检查本地目录。', false);
      this.rows.unshift(r);
      if (!source && parent && parent.projectId === r.projectId && !live(parent)) this.h.retire?.(parent.id);
      this.recent = { text: raw, at: this.now(), id };
      if (leader) return this.choose(r, leader);
      this.show(r);
      return answer('收到。这次让 Codex 还是反重力带队？', true, { dispatched: false, needsLeader: true });
    } catch (e) {
      return answer(e instanceof Error ? e.message : String(e), false);
    }
  }
  private choose(r: RecordItem, leader: Leader) {
    if (r.state !== 'draft' || (leader !== 'agy' && leader !== 'codex') || !this.project(r))
      return answer('这条选择已失效，请核对任务。', false);
    if (this.popup === r.id) this.popup = undefined;
    r.leader = leader;
    r.state = 'queued';
    r.message = '已选 ' + name(leader) + '，等待前一项结束。';
    this.log(r, '负责人', name(leader));
    if (!this.save(r)) {
      r.state = 'draft';
      delete r.leader;
      r.message = '选择未保存，请重试。';
      this.show(r);
      return answer(r.message, false);
    }
    this.next();
    return answer('收到，' + name(leader) + (r.state === 'queued' ? ' 已排队。' : ' 正在准备。'), true, {
      dispatched: true,
      needsLeader: false,
    });
  }
  private next() {
    if (this.rows.some(live)) {
      this.change();
      return;
    }
    const r = this.rows
      .slice()
      .reverse()
      .find((r) => r.state === 'queued');
    if (!r) {
      this.change();
      return;
    }
    const parent = this.rows.find((x) => x.id === r.parentId);
    if (parent && (live(parent) || parent.state === 'queued')) {
      this.change();
      return;
    }
    r.state = 'starting';
    r.message = '已选 ' + name(r.leader) + '，正在准备。';
    this.change(r);
    this.arm();
    setImmediate(() => {
      if (r.state !== 'starting') return;
      if (
        r.unsaved ||
        !this.project(r) ||
        (parent && (!this.project(parent) || (parent.state !== 'verified' && r.created <= parent.lastActivityAt)))
      ) {
        this.finish(r, 'failed', '前一版未验收、记录未保存或项目目录已变化，请核对后继续。');
        return;
      }
      const context =
        parent && parent.projectId !== r.projectId
          ? '上一个工作区交付 V' +
            parent.version +
            ' 已通过技术检查。本次仅在新工作目录按本次指令工作，禁止读取其他目录。'
          : parent
            ? [
                '只在本次目标目录工作。上一版 V' + parent.version + ' · ' + parent.id + ' · ' + parent.state,
                parent.instruction.slice(0, 600),
                parent.disposition
                  ? [decisionLabel(parent), parent.decisionNote].filter(Boolean).join(' · ')
                  : parent.message,
                parent.acceptedParts?.length ? '用户已确认的部分：' + parent.acceptedParts.join('、') : '',
                parent.remaining ? '仍需处理：' + parent.remaining : '',
                parent.artifacts
                  .map((a) => a.name)
                  .join(',')
                  .slice(0, 600),
                parent.entries
                  .filter((e) => e.stage === '验收' || e.stage === '执行报告')
                  .map((e) => e.text.slice(-500))
                  .join('\n'),
              ].join('\n')
            : undefined;
      this.h.runner.assign(
        r.instruction,
        (json) => {
          if (!live(r)) return;
          const receipt = JSON.parse(json);
          if (!receipt.ok) {
            this.finish(r, 'failed', receipt.error || '未能启动');
            return;
          }
          if (receipt.status === 'awaiting_approval') {
            r.state = 'approval';
            r.message = '等待你确认操作。';
            this.sync(r);
            this.change(r);
            this.arm();
          }
        },
        {
          taskId: r.id,
          raw: r.raw,
          leader: r.leader,
          workProject: r.projectId,
          referenceProject: r.referenceProject,
          memoryTopic: r.memoryTopic,
          verbatimContent: r.verbatimContent,
          context,
          valid: () => live(r) && !!this.project(r),
          audit: (e) => {
            if (!live(r)) return;
            if (e.stage === 'DSH状态') {
              try {
                const ws = JSON.parse(e.text) as DeskWorkerStatus;
                if (ws && typeof ws.status === 'string') {
                  r.workerStatus = {
                    group: String(ws.group || 'DSH'),
                    mention: String(ws.mention || '灵犀主程'),
                    runId: ws.runId ? String(ws.runId) : undefined,
                    status: ws.status,
                  };
                  r.lastActivityAt = this.now();
                  this.change(r);
                  this.arm();
                  return;
                }
              } catch {}
            }
            this.log(r, e.stage, e.text);
            if (e.stage === '验收' && !e.approved && e.files?.length) {
              try {
                r.artifacts = verifyArtifacts(r.workspace, e.files);
              } catch {
                r.artifacts = [];
              }
            }
            if (e.approved) {
              if (!e.files?.length && /(做|开发|修改|写|实现|制作|设计|生成|新建|改造)/.test(r.instruction))
                throw Error('未提供可核对的产物路径，暂未通过验收。');
              r.artifacts = verifyArtifacts(r.workspace, e.files ?? []);
              r.preview = r.artifacts.some((a) => a.mime);
            }
            this.change(r);
            this.arm();
          },
        },
      );
    });
  }
  settled(info: SettleInfo) {
    const r = this.rows.find((r) => r.id === info.taskId);
    if (!r || !live(r)) return;
    // 保持在途，后续手动入队也不能越过未确认停止的进程树。
    if (info.outcome === 'failed' && info.result.startsWith(STOP_UNCONFIRMED)) {
      this.progress({runId: r.id, execution: 'uncertain', progress: info.result, running: false});
      if (!this.silence()) this.h.tell(info.result, true);
      return;
    }
    this.finish(r, info.outcome === 'completed' ? 'verified' : info.outcome, info.result);
  }
  private finish(r: RecordItem, state: 'verified' | 'failed' | 'cancelled', result: string) {
    r.state = state;
    const implemented = r.entries.some((e) => e.stage === '执行报告');
    if (state === 'verified' && !r.entries.some((e) => e.stage === '验收')) {
      state = 'failed';
      r.state = state;
      result = '没有本次验收记录，请先核对。';
    }
    if (state === 'failed' && implemented && this.project(r)) {
      if (!r.artifacts.length)
        r.artifacts = recoverArtifacts(r.workspace, r.entries.find((e) => e.stage === '执行报告')!.text);
      r.preview = !!primaryFile(r.artifacts);
    }
    const headline = result.split(/[。\n]/)[0].replace(/(?:，)?(?:现)?通知用户.*$/, '');
    const brief = headline.length > 45 ? headline.slice(0, 44) + '…' : headline;
    r.message =
      state === 'verified'
        ? '技术检查通过，等你验收 · ' + (brief || '可查看报告')
        : state === 'failed'
          ? (implemented ? '已有执行报告，待核实 · ' : '未通过 · ') + result.slice(0, 90)
          : '已取消 · ' + result.slice(0, 70);
    this.log(r, '结论', result);
    this.change(r);
    this.sync(r);
    this.arm();
    if (state !== 'cancelled' && !this.newer(r)) {
      if (!this.popup && !this.reportId) this.pinned = r.id;
      this.h.arrived(r.id);
      if (r.unsaved) this.h.tell('结果只留在本次会话里。请在交付记录中重试保存。', false);
      if (!this.quiet && r.attention !== 'quiet') {
        const why=result.replace(/[“「][^”」]*[”」]/g,'本次要求').replace(/\s+/g,' ').trim();
        const detail=why.length<=52&&!/[“「]/.test(why)?why:'说“打开详情”可以查看失败原因。';
        this.h.tell(state==='failed'
          ? name(r.leader)+(r.preview?' 已有试用版，验收还没通过。':' 的任务没通过检查。')+detail
          : name(r.leader)+' · '+r.message.split(/[。\n]/)[0].slice(0,65),true);
        if (
          (r.attention === 'watch' || r.attention === 'open' || state === 'failed') &&
          !this.popup &&
          !this.h.choosingTime?.()
        ) {
          this.show(r);
          if (state === 'verified' && r.preview && r.attention === 'open') void this.render(r);
        }
      }
    }
    setImmediate(() => this.next());
  }
  control(raw: string): DeskReply | null {
    const s = strip(raw);
    const draft = this.rows.find((r) => r.state === 'draft' && r.id === this.popup);
    if (draft) {
      const leader = chosen(raw, true);
      if (leader) return this.choose(draft, leader);
      if (/^(?:听听建议|给我建议|你推荐谁|你觉得选谁|听建议|(?:这次|这个任务)?(?:你觉得)?谁带队(?:比较合适|合适)?)[?？]?$/.test(s)) return this.advice(draft);
      if (/^(?:稍后再选|晚点选|先不选|等会再选)$/.test(s)) {
        this.show();
        return answer('保留了草稿。');
      }
    }
    if (/^(?:继续选|选择主脑|打开草稿)$/.test(s)) {
      const drafts = this.rows.filter((r) => r.state === 'draft');
      if (drafts.length !== 1) return answer('请在看板里点选一条草稿。', false);
      this.show(drafts[0]);
      return answer('这次谁带队？');
    }
    if (/^(?:打开|开启|进入|关闭|退出)免打扰$/.test(s)) return this.setQuiet(!/关闭|退出/.test(s));
    const current = draft ?? this.rows.find(live);
    if (current && /^(?:把)?(?:取消|停止|中止)(?:当前|这个|刚才的|正在执行的)?(?:任务|编程任务|工作)$/.test(s)) {
      const target=this.rows.find(live) ?? current;
      void this.action({ type: 'cancel', id: target.id });
      return answer('已发出停止请求，请核对已产生的改动。');
    }
    if (current && s.length < 30 && !/修改|做一个|创建|帮我写|设计|实现|提醒我看|写一|重构|做个/.test(s)) {
      const attention = priority(raw);
      if (attention) {
        current.attention = attention;
        this.change(current);
        return answer(
          attention === 'quiet'
            ? '只留在看板。'
            : attention === 'normal'
              ? '已取消关注。'
              : '记下了，验收后优先告诉你。',
        );
      }
    }
    if (
      /^(?:现在|目前|这个任务|任务|项目)?(?:进度怎么样|进展怎么样|做完了吗|做到哪了|什么进度|有进展吗|进度如何)[?？]?$/.test(
        s,
      )
    )
      return answer(this.verdict());
    return null;
  }
  private advice(r: RecordItem) {
    const project=this.project(r);
    const hint=project && this.h.temporaryAdvice?.(project);
    if (hint) return answer(hint);
    return answer(
      (/界面|视觉|前端|首页|设计/.test(r.instruction)
        ? '按你的偏好，界面设计可考虑反重力。'
        : '按你的偏好，代码实现可考虑 Codex。') + '我不知道本次优惠和剩余额度，由你选。',
    );
  }
  private setQuiet(value: boolean) {
    try {
      write(path.join(this.dir, 'preferences.json'), { quiet: value });
    } catch {
      return answer('免打扰设置未保存。', false);
    }
    this.quiet = value;
    if (value) this.popup = undefined;
    this.change();
    return answer(value ? '免打扰已开启。' : '免打扰已关闭。');
  }
  private decide(r: RecordItem, a: DeskAction): DeskReply {
    if (a.expectedAt !== r.lastActivityAt || this.newer(r))
      return answer('版本或状态已变化，请从最新记录处理。', false);
    if (!['verified', 'failed', 'interrupted'].includes(r.state))
      return answer('任务还未结束，请先等待或取消执行。', false);
    const note = a.text?.trim() || '';
    const remaining = typeof a.remaining === 'string' ? a.remaining.trim() : '';
    if (note.length > 1200 || remaining.length > 1600) return answer('说明过长，请简短说明。', false);
    if (
      a.parts !== undefined &&
      (!Array.isArray(a.parts) || a.parts.length > 100 || a.parts.some((s) => typeof s !== 'string' || s.length > 600))
    )
      return answer('分项格式不正确。', false);
    const parts = [...new Set(a.parts?.map((s) => s.trim()).filter(Boolean))];
    const next = { ...r, entries: r.entries.slice(), decisionNote: note };
    const locked = ['closed', 'paused', 'accepted'].includes(r.disposition ?? '');
    if (locked !== (a.decision === 'reopen')) return answer('此状态不能直接处理，请重新打开或刷新。', false);
    let msg: string;
    switch (a.decision) {
      case 'accept':
        if (r.state !== 'verified' && (!note || !r.entries.some((e) => e.stage === '执行报告')))
          return answer('技术检查未通过，请先核对交付并说明你实际接受的范围。', false);
        if (r.remaining && !note) return answer('还有待办项，请说明剩余工作已如何处理。', false);
        if (!this.project(r)) return answer('请核对项目目录，暂不能验收。', false);
        try {
          if (r.preview) previewBundle(r.workspace, r.artifacts);
          else if (r.artifacts.length) {
            const current = verifyArtifacts(
              r.workspace,
              r.artifacts.map((f) => f.name),
            );
            if (r.artifacts.some((f) => !current.some((g) => f.name === g.name && f.sha256 === g.sha256)))
              throw Error();
          }
        } catch {
          return answer('交付文件已变化，需重新核对后再验收。', false);
        }
        next.disposition = 'accepted';
        next.remaining = undefined;
        msg = '已由你确认验收';
        break;
      case 'partial':
        if (!parts.length || !remaining) return answer('请分别填写已认可的部分和剩余工作。', false);
        next.acceptedParts = parts;
        next.remaining = remaining;
        next.disposition = 'partial';
        msg = '已保存分项验收';
        break;
      case 'pause':
        next.disposition = 'paused';
        msg = '已暂停跟进';
        break;
      case 'close':
        next.disposition = 'closed';
        msg = '已结束并归档，未计作验收通过';
        break;
      case 'reopen':
        next.disposition = next.remaining ? 'partial' : undefined;
        msg = '已重新打开，尚未派单';
        break;
      default:
        return answer('请选择处理方式。', false);
    }
    this.log(
      next,
      '本人决定',
      [msg, parts.length ? '已认可 ' + parts.join('、') : '', next.remaining ? '待处理 ' + next.remaining : '', note]
        .filter(Boolean)
        .join('\n'),
    );
    next.lastActivityAt = Math.max(r.lastActivityAt + 1, next.lastActivityAt);
    if (!this.save(next)) return answer('本次决定未保存，请重试。', false);
    Object.assign(r, next);
    if (this.popup === r.id) {
      this.popup = undefined;
      this.thumbnail = undefined;
    }
    if (retired(r) || r.disposition === 'accepted') {
      if (this.pinned === r.id) this.pinned = undefined;
      this.h.retire?.(r.id);
    }
    this.sync(r);
    this.change();
    return answer(msg + '。');
  }
  async action(a: DeskAction): Promise<DeskReply> {
    const text = a.text?.trim() ?? '';
    const r = this.rows.find((r) => r.id === a.id);
    switch (a.type) {
      case 'quiet':
        return this.setQuiet(!this.quiet);
      case 'command':
        return (
          this.h.everyday?.(text) ?? this.control(text) ?? this.h.review(text) ?? answer('没有识别到看板操作。要交代工作，请点「新任务」。', false)
        );
      case 'submit':
        return this.request(text, text);
      case 'dismiss':
        this.reportId = undefined;
        if (a.id === 'report') this.change();
        if (!a.id || this.popup === a.id) this.show();
        return answer('已收起。');
    }
    if (!r) return answer('找不到这项记录。', false);
    switch (a.type) {
      case 'decide':
        return this.decide(r, a);
      case 'retry-save':
        this.change(r);
        return r.unsaved ? answer('保存失败。', false) : answer('记录已保存。');
      case 'read':
        return this.read(r);
      case 'advice':
        return this.advice(r);
      case 'link-work':
        if (!a.workId) return answer('请选择关联的工作项目。', false);
        return this.request(text, text, {}, r.id, true, a.workId);
      case 'continue':
      case 'handoff':
        return this.request(text, text, {}, r.id, a.type === 'handoff');
      case 'show':
        this.show(r);
        return answer('已展开。');
      case 'choose':
        return this.popup === r.id && a.leader ? this.choose(r, a.leader) : answer('这张选择卡已失效。', false);
      case 'report':
        this.popup = undefined;
        this.pinned = r.id;
        this.reportId = r.id;
        this.h.open(r.id);
        this.change();
        return answer('已定位报告。');
      case 'later':
        if (this.popup !== r.id) return answer('卡片已变化。', false);
        if (r.state === 'draft') {
          this.show();
          return answer('已留在草稿。');
        }
        return this.h.review('先收起来') ?? answer('已收起。');
      case 'thumbnail':
        return this.render(r, true);
      case 'preview':
        this.pinned = r.id;
        this.h.focus?.(r.id);
        return this.render(r);
      case 'watch':
        r.attention = r.attention === 'watch' || r.attention === 'open' ? 'normal' : 'watch';
        this.change(r);
        return answer(r.attention === 'watch' ? '已关注。' : '已取消关注。');
      case 'cancel':
        if (live(r) && this.h.runner.getTask()?.taskId === r.id) {
          if (!this.h.runner.cancel()) return answer('任务状态已变化，请查看最新回执。',false);
          return answer(r.message);
        }
        else if (live(r) || ['queued', 'draft'].includes(r.state)) this.finish(r, 'cancelled', '已取消');
        else return answer('任务已结束。', false);
        if (r.id === this.popup) this.show();
        return answer('已取消。');
      default:
        return answer('操作无效。', false);
    }
  }
}
