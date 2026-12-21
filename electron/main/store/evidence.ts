import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import fs from 'node:fs';
import type { LingxiConfig, ProjectWhitelistItem as Project } from '../../../src/shared/types';
import { currentProject } from '../projects';
import { readDecision } from './memory-policy';
import { parseTemporary, subjectFor, until, type Subject } from './temporary-preferences';
type Temp = {
  id:number; at:number; topic:Subject; value:string; expiresAt:number|null; baseId:number;
  original:string; note:string; reason:string; campaign:number; ended:number;
};
import type { LibraryEntry, DeskReply } from '../../../src/shared/types';

type Role = 'user' | 'assistant';
type Evidence = {
  id: number;
  at: number;
  source: string;
  role: Role;
  text: string;
  topic: string;
  status: 'confirmed' | 'revoked' | 'quote';
  session: string;
};
const scope = (p: Project) => JSON.stringify([p.id, path.resolve(p.path).toLowerCase()]);
const clean = (s: string) => s.normalize('NFKC').toLowerCase().trim();
const privateText =
  /(?:api[_ -]?key|token|password|密钥|密码)\s*[:=：]|-----BEGIN [A-Z ]*PRIVATE KEY|sk-[A-Za-z0-9_-]{12}/i;

const stripWake = (s: string) => s.replace(/^(?:灵犀|灵溪|灵夕|零犀|灵西|零息)(?:[，, ]+|(?=帮我|请帮|我想|我在|这次|交给|给我|做个|做一|参考|查一下))/, '');
function mentions(cfg: LingxiConfig, text: string) {
  const hits = cfg.projects
    .flatMap((p) =>
      [p.name, ...p.aliases].filter(Boolean).map((n) => ({ p, n: clean(n), i: clean(text).indexOf(clean(n)) })),
    )
    .filter((m) => m.i >= 0);
  return [
    ...new Set(
      hits
        .filter(
          (a) => !hits.some((b) => b.n.length > a.n.length && b.i <= a.i && b.i + b.n.length >= a.i + a.n.length),
        )
        .map((h) => h.p),
    ),
  ];
}

export function route(cfg: LingxiConfig, raw: string, base?: Project) {
  const ref = /(?:参考|借鉴|复用|照搬|沿用|模仿)([^，。！？,;\n]{1,70})/u.exec(raw);
  const sources = ref
    ? mentions(cfg, ref[1].split(/(?:再|然后|来)?(?:修改|改造|改一下|改新|用于|应用到|做成)/)[0])
    : [];
  const targets = mentions(cfg, stripWake(raw)).filter((p) => !sources.includes(p));
  if (sources.length > 1 || targets.length > 1) throw Error('涉及多个项目，请说清楚只改哪一个、参考哪一个。');
  if (ref && !sources.length && /(?:别的|其他|上一个|旧的?|另一个|以前的)(?:项目|商城|网站|仓库)/.test(ref[1]))
    throw Error('请点明要参考的项目和具体主题。');
  if (sources[0] && /(?:一起改|同时修改|也改|都改|也要改)/.test(raw))
    throw Error('需要分别确认修改范围。请先指定一个要改的项目。');
  const work = targets[0] ?? base ?? currentProject(cfg);
  if (!work || (base && scope(base) !== scope(work))) throw Error('请确认本次工作的项目目录。');
  const reference = sources[0];
  if (reference && (reference === work || path.resolve(reference.path) === path.resolve(work.path)))
    throw Error('请区分参考项目和实际修改的项目。');
  return { work, reference };
}

// 原文是追加记录。确认与撤销必须来自用户明说，旧摘要和模型建议都不参与覆盖。
export class EvidenceStore {
  private db: DatabaseSync;
  constructor(dir: string, private clock:()=>number=Date.now) {
    fs.mkdirSync(dir, { recursive: true });
    this.db = new DatabaseSync(path.join(dir, 'evidence.sqlite'));
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS temporary_preferences(id INTEGER PRIMARY KEY, project TEXT, topic TEXT, value TEXT, at INTEGER, expiresAt INTEGER, campaign INTEGER, original TEXT, note TEXT, baseId INTEGER, ended INTEGER DEFAULT 0, reason TEXT DEFAULT '');" +
        "CREATE INDEX IF NOT EXISTS by_temporary ON temporary_preferences(project,topic,expiresAt IS NULL,id DESC);" +
        'CREATE TABLE IF NOT EXISTS quotes(id INTEGER PRIMARY KEY, project TEXT, session TEXT, source TEXT UNIQUE, at INTEGER, role TEXT, text TEXT, topic TEXT, status TEXT);' +
        'CREATE INDEX IF NOT EXISTS by_project ON quotes(project,id); CREATE INDEX IF NOT EXISTS by_rule ON quotes(project,topic,id);' +
        "CREATE INDEX IF NOT EXISTS rule_changes ON quotes(project,topic,at DESC,id DESC) WHERE role='user' AND status IN ('confirmed','revoked');" +
        "CREATE VIRTUAL TABLE IF NOT EXISTS terms USING fts5(tokens,tokenize='unicode61');" +
        'CREATE TABLE IF NOT EXISTS links(dest TEXT, src TEXT, topic TEXT, PRIMARY KEY(dest,src,topic));',
    );
  }
  close() {
    this.db.close();
  }
  add(p: Project, session: string, source: string, role: Role, text: string, at = this.clock()) {
    if (!text.trim() || privateText.test(text)) return;
    let rule = role === 'user' ? readDecision(text) : undefined;
    if (rule?.replacePrevious) {
      // The last user turn in this same conversation must still be the active decision.
      const previous = this.db.prepare("SELECT id,at FROM quotes WHERE project=? AND session=? AND role='user' ORDER BY at DESC,id DESC LIMIT 1")
        .get(scope(p),session);
      const active = this.currentDecision(p,rule.topic);
      const intervening=previous && this.db.prepare('SELECT 1 FROM temporary_preferences WHERE project=? AND at>=? AND at<=? LIMIT 1')
        .get(scope(p),previous.at,at);
      if (intervening || !session || !previous || active?.status !== 'confirmed' || previous.id !== active.id || active.at > at) rule = undefined;
    }
    const topic = rule?.topic ?? '';
    const status = rule?.status ?? 'quote';
    this.db.exec('BEGIN');
    try {
      const r = this.db
        .prepare(
          'INSERT OR IGNORE INTO quotes(project,session,source,at,role,text,topic,status) VALUES(?,?,?,?,?,?,?,?)',
        )
        .run(scope(p), session, source, at, role, text, topic, status);
      if (r.changes)
        this.db.prepare('INSERT INTO terms(rowid,tokens) VALUES(?,?)').run(r.lastInsertRowid, this.tokens(text));
      this.db.exec('COMMIT');
      return !!r.changes && status !== 'quote';
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
  // Read the latest explicit change for this exact project/topic. Do not rewrite legacy quotes.
  private *changes(p: Project, topic?: string) {
    const sql = "SELECT * FROM quotes WHERE project=? AND role='user' AND status IN ('confirmed','revoked')" +
      (topic ? ' AND topic=?' : '') + ' ORDER BY at DESC, id DESC';
    const stmt = this.db.prepare(sql);
    for (const raw of stmt.iterate(scope(p), ...(topic ? [clean(topic)] : []))) {
      const row = raw as Evidence;
      const rule = readDecision(row.text);
      if (!rule || rule.topic !== row.topic || rule.status !== row.status || !Number.isFinite(row.at) || row.at <= 0) continue;
      yield { ...row, value: rule.value };
    }
  }
  currentDecision(p: Project, topic: string) {
    if (!clean(topic)) return;
    for (const row of this.changes(p, topic)) return row;
  }
  private lastPreferenceChange(p:Project,topic:Subject) {
    const alias=topic==='沟通风格'?'沟通':topic==='汇报'?'项目汇报':undefined;
    const current=this.currentDecision(p,topic);
    const related=alias && this.currentDecision(p,alias);
    if (related && (!current || related.at>current.at || (related.at===current.at && related.id>current.id))) return related;
    return current;
  }
  // A pending promotion must not displace a dated preference. Keep each original, but
  // only consult the latest version in each slot. Ending it never revives an older one.
  private temporary(p:Project, now=this.clock()) {
    const rows = this.db.prepare(
      'SELECT * FROM temporary_preferences WHERE project=? AND id IN (' +
      'SELECT MAX(id) FROM temporary_preferences WHERE project=? GROUP BY topic,expiresAt IS NULL) ORDER BY id DESC'
    ).all(scope(p),scope(p)) as Temp[];
    return rows.filter(row=>row.reason!=='已更新').map(row => {
      const cutoff = this.lastPreferenceChange(p,row.topic);
      const state = row.ended ? 'ended' :
        cutoff && (cutoff.at > row.at || (cutoff.at === row.at && cutoff.id !== row.baseId)) ? 'superseded' :
        row.expiresAt === null ? 'pending' : row.expiresAt <= now ? 'expired' : 'active';
      return {...row,state} as const;
    });
  }
  temporaryRows(p:Project): LibraryEntry[] {
    return this.temporary(p).map(r => ({
      kind:'decision',project:p.name,title:r.topic,pinned:false,time:r.at,original:r.original,
      text:r.topic==='主脑建议' ? '优先建议 '+r.value+'，由你决定谁带队。' : r.value,
      temporary:{id:r.id, state:r.state, expiresAt:r.expiresAt, note:r.note, reason:r.reason},
    }));
  }
  temporaryAdvice(p:Project) {
    const r = this.temporary(p).find(x => x.topic==='主脑建议' && x.state==='active');
    if (r?.expiresAt) return '按你在'+p.name+'的临时偏好，建议 '+r.value+'。有效到'+until(r.expiresAt)+'，由你选。';
  }
  endTemporary(p:Project,id:number, note='在工作台提前结束'):DeskReply {
    const row=this.temporary(p).find(r=>r.id===id && (r.state==='active'||r.state==='pending'));
    if (!row) return {ok:false,message:'这条偏好已变化，请查看最新状态。'};
    const result=this.db.prepare('UPDATE temporary_preferences SET ended=1,reason=? WHERE id=? AND project=? AND ended=0')
      .run(note,id,scope(p));
    if (!result.changes) return {ok:false,message:'偏好没有变更。'};
    return {ok:true,message:'已结束'+p.name+'的临时「'+row.topic+'」。'};
  }
  temporaryCommand(p:Project,raw:string):DeskReply|null {
    const at=this.clock();
    const cmd=parseTemporary(raw,at);
    if (!cmd) return null;
    const fail=(message:string)=>({ok:false,message});
    if (cmd.action==='invalid') return fail('没有更改。请核对日期和偏好的主脑。');
    const live=this.temporary(p,at).filter(r=>r.state==='active'||r.state==='pending');
    if (cmd.action==='list') {
      const entries=live.map(r => r.topic+'，'+r.value+(r.expiresAt?'，到'+until(r.expiresAt):'，期限待定，未生效'));
      return {ok:true,message:p.name+(entries.length?'。'+entries.join('。'):'没有生效或待定的临时偏好。')};
    }
    if (cmd.action==='end') {
      const matches=live.filter(r=>(!cmd.topic || r.topic===cmd.topic) && (!cmd.value || r.value===cmd.value) && (!cmd.campaign || r.campaign) && (!cmd.expiresAt || cmd.expiresAt===r.expiresAt));
      if (!matches.length) return fail('当前项目没有对应的临时偏好。');
      if (matches.length!==1) return fail('有多条符合，请在灵犀记忆里点选要结束的那条。');
      return this.endTemporary(p,matches[0].id,raw);
    }
    if (cmd.action!=='set' && cmd.action!=='date') return null;
    const targets = cmd.action==='date' ? live.filter(r=>r.campaign && (!cmd.value || cmd.value===r.value)) : [];
    if (targets.length>1) return fail('有多个活动，请说明是哪位主脑的活动。');
    const prior=cmd.action==='date' ? targets.find(r=>r.state===(cmd.correction?'active':'pending')) : undefined;
    if (cmd.action==='date' && !prior) return fail('没有更改。请一起说出截止日期和偏好。');
    const topic=cmd.action==='set'?cmd.topic:prior!.topic;
    const value=cmd.action==='set'?cmd.value:prior!.value;
    const campaign=cmd.action==='date' || cmd.campaign;
    const expiresAt=cmd.expiresAt;
    const base=this.lastPreferenceChange(p,topic);
    const key=scope(p);
    if ((base && base.at>at) || live.some(r=>r.topic===topic && r.at>at)) return fail('已经有更新的约定，没有覆盖。');
    this.db.exec('BEGIN');
    try {
      if (expiresAt!==null && (prior?.state==='pending' || !prior)) {
        this.db.prepare("UPDATE temporary_preferences SET ended=1,reason='已更新' WHERE project=? AND topic=? AND expiresAt IS NULL AND ended=0")
          .run(key,topic);
      }
      this.db.prepare('INSERT INTO temporary_preferences(project,topic,value,at,expiresAt,campaign,original,note,baseId) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(key,topic,value,at,expiresAt,Number(campaign),prior?.original??raw,prior?raw:'',base?.id??0);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    if (expiresAt===null) return {ok:true,message:'已记下'+p.name+'的 '+value+' 偏好，期限待定，暂不影响建议。'+
      (campaign?'可以补一句“活动到周五”。':'可以说“这周多用'+value+'”。')};
    return {ok:true,message:p.name+'，'+(topic==='主脑建议'?'优先建议 '+value+'，仍由你选':value)+'，有效到'+until(expiresAt)+'。'};
  }
  // Only small communication preferences belong in the next voice session.
  communicationRules(p: Project) {
    const result: Record<string,string> = {};
    for (const topic of ['汇报','项目汇报','播报','沟通','沟通风格','语言']) {
      const current = this.currentDecision(p,topic);
      if (!current) continue;
      if (current.status === 'revoked') result[topic] = '已撤销，不沿用旧要求';
      else if (current.value.length <= 60) result[topic] = current.value;
    }
    for (const row of this.temporary(p)) {
      if (row.state!=='active' || row.topic==='主脑建议') continue;
      if (row.topic==='沟通风格') delete result['沟通'];
      if (row.topic==='汇报') delete result['项目汇报'];
      result[row.topic]=row.value;
    }
    return result;
  }
  decisionRows(p: Project): LibraryEntry[] {
    const byTopic = new Map<string, LibraryEntry>();
    for (const row of this.changes(p)) {
      const latest = byTopic.get(row.topic);
      if (latest) {
        if (latest.history!.length < 3) latest.history!.push({ time: row.at, text: row.text });
        continue;
      }
      byTopic.set(row.topic, {
        kind:'decision', project:p.name, title:row.topic,
        text: row.status === 'revoked' ? '这条约定已撤销，之前的版本也不再生效。' : row.value,
        pinned:false, time:row.at, decision:row.status === 'revoked' ? 'revoked' : 'confirmed',
        original:row.text, history:[],
      });
    }
    return [...byTopic.values()];
  }
  private tokens(s: string) {
    return clean(s)
      .replace(/(\p{Script=Han})/gu, ' $1 ')
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim();
  }
  private find(p: Project, topic: string, cross: boolean, question: string) {
    const key = scope(p);
    const subject=subjectFor(topic);
    const preference=!cross && subject && this.temporary(p).find(r=>r.topic===subject && r.state==='active');
    if (preference && preference.expiresAt && !/当时|为什么|之前|历史|原因/.test(question)) {
      return [{id:preference.id,source:'temporary-'+preference.id,role:'user' as const,project:p.name,
        at:preference.at,status:'temporary' as const,expiresAt:preference.expiresAt,
        text:preference.original+(preference.note?'。'+preference.note:'')+'（仅本项目临时偏好，到'+until(preference.expiresAt)+'，不授权操作）',
        around:[],referenceOnly:true}];
    }
    const rule = this.currentDecision(p, topic) ??
      (subject && subject!=='主脑建议' && !cross ? this.lastPreferenceChange(p,subject) : undefined);
    const token = this.tokens(topic);
    if (!token) return [];
    const rows = rule ? [] : this.db
      .prepare(
        'SELECT q.* FROM terms JOIN quotes q ON q.id=terms.rowid WHERE terms MATCH ? AND q.project=? ORDER BY q.id DESC LIMIT 12',
      )
      .all('"' + token + '"', key) as Evidence[];
    const found = rows.filter(
      (r) =>
        clean(r.text) !== clean(question) &&
        !/^(?:灵犀[，, ]*)?(?:查原话|查一下原话|查询原话|允许关联|取消关联)/.test(r.text) &&
        clean(r.text).includes(topic) &&
        !(r.role === 'user' && /(?:[?？]|谁确认的|还算数吗|为什么这么决定)[。\s]*$/.test(r.text.trim())),
    );
    const candidates = rule ? [rule] : found;
    const excerpt = (a: Evidence) => {
      const start = Math.max(0, clean(a.text).indexOf(topic) - 60);
      return {
        id: a.id,
        source: a.source,
        at: a.at,
        role: a.role,
        text: a.text.slice(start, start + 240),
        status: a.id === rule?.id ? a.status : 'quote' as const,
      };
    };
    return candidates.slice(0, 2).map((r) => {
      const around =
        cross || (rule && !/当时|为什么|之前|历史|原因/.test(question))
          ? []
          : (this.db
              .prepare('SELECT * FROM quotes WHERE project=? AND session=? AND id IN (?,?) ORDER BY id')
              .all(key, r.session, r.id - 1, r.id + 1) as Evidence[]);
      return { ...excerpt(r), project: p.name, ...(cross ? { referenceOnly: true } : {}), around: around.map(excerpt) };
    });
  }
  original(p: Project,topic: string) {
    const word=clean(topic);
    if(!word || word.length>48 || !this.tokens(word))throw Error('请给出一两个关键词。');
    const notes=this.temporary(p).filter(r=>r.topic===subjectFor(word) || clean(r.original).includes(word) || clean(r.note).includes(word))
      .map(r=>'临时偏好（'+({active:'生效中',pending:'期限待定',ended:'已结束',expired:'已到期',superseded:'已替代'})[r.state]+'）「'+r.original+'」'+(r.note?' 补充「'+r.note+'」':''));
    const result=this.find(p,word,false,'查原话 '+word);
    if(notes.length && result[0]?.status==='temporary') return notes.join('\n');
    return [...notes,...result.map(({id,role,at,status,text})=>'#'+id+' · '+new Date(at).toLocaleDateString('zh-CN')+' · '+
      (role==='user'?'你':'灵犀')+(status==='confirmed'?'（已确认）':status==='revoked'?'（已撤销）':'')+'「'+text+'」')].join('\n');
  }
  link(dest: Project, src: Project, topic: string, remove = false) {
    if (!this.tokens(topic) || topic.length > 48 || scope(dest) === scope(src))
      throw Error('请指定两个不同的项目和具体主题');
    this.db
      .prepare(
        remove ? 'DELETE FROM links WHERE dest=? AND src=? AND topic=?' : 'INSERT OR IGNORE INTO links VALUES(?,?,?)',
      )
      .run(scope(dest), scope(src), clean(topic));
  }
  recall(cfg: LingxiConfig, work: Project, topic: string, raw: string, reference?: string) {
    topic = clean(topic);
    if (!this.tokens(topic) || topic.length > 48) throw Error('请指定要查的主题');
    if (!cfg.projects.some((p) => scope(p) === scope(work))) throw Error('当前项目不在白名单');
    const local = this.find(work, topic, false, raw);
    const explicit = mentions(cfg, stripWake(raw)).filter((p) => scope(p) !== scope(work));
    if (
      reference &&
      (!/参考|借鉴|复用|沿用|模仿|照搬|回忆|查|当时|以前|之前|为什么|谁确认/.test(raw) || !clean(raw).includes(topic))
    )
      throw Error('请说出来源和要查的主题');
    if (
      reference &&
      reference !== '*' &&
      (explicit.length !== 1 ||
        ![explicit[0].name, explicit[0].id, ...explicit[0].aliases].map(clean).includes(clean(reference)))
    )
      throw Error('来源不明确，请指明唯一的参考项目');
    if (reference === '*' && !/跨项目|所有项目|其他项目|哪个项目/.test(raw)) throw Error('没有明确要求跨项目查询');
    if (local[0]?.status==='temporary') return {matches:local};
    if (!reference && local.length) return { matches: local };
    if (local[0]?.status === 'confirmed' || local[0]?.status === 'revoked') return { matches: local.slice(0, 1) };
    const sources = reference
      ? reference === '*'
        ? cfg.projects
        : explicit
      : cfg.projects.filter(
          (p) =>
            clean(raw).includes(topic) &&
            this.db
              .prepare('SELECT 1 FROM links WHERE dest=? AND src=? AND topic=?')
              .get(scope(work), scope(p), topic),
        );
    const groups = sources.map((p) => this.find(p, topic, true, raw)).filter((g) => g.length);
    if (groups.length > 1) return { matches: [], clarify: groups.map((g) => g[0].project) };
    return { matches: groups[0] ?? [] };
  }
}
