export type TaskAliveState = 'alive' | 'terminated' | 'unknown';
export type GroupBusyState = 'busy' | 'idle' | 'unknown';

export type AgentTaskEvent =
  | { type: 'waiting'; taskId: string; summary: string; uncertain?: boolean }
  | { type: 'accepted'; taskId: string; runId: string; group?: string }
  | { type: 'started'; taskId: string; conversationId?: string; group?: string; mentions?: string[] }
  | { type: 'progress'; taskId: string; summary: string; step?: string; actor?: string }
  /** 需要用户知道、但灵犀没法代办的事：群聊留一行并语音提醒 */
  | { type: 'notice'; taskId: string; text: string }
  | {
      type: 'approval_needed';
      taskId: string;
      approvalId: string;
      riskReason: string;
      actionSummary: string;
    }
  | {
      type: 'completed';
      taskId: string;
      conversationId?: string;
      summary: string;
      actor?: string;
      group?: string;
      changedFiles?: string[];
    }
  | { type: 'failed'; taskId: string; error: string; actor?: string; group?: string };

export interface StartTaskInput {
  leader?: 'agy' | 'codex';
  taskType?: string;
  independentSubSession?: boolean;
  audit?: (entry: { stage: string; text: string; files?: string[]; approved?: boolean }) => void;
  /** 仅供主脑阅读，不传给协作方。 */
  reference?: string;
  signal?: AbortSignal;
  taskId: string;
  projectPath: string;
  instruction: string;
  /** 可选：指定投递的 DSH 群名或群 ID */
  group?: string;
  /** 可选：指定 @ 负责的群成员名单 */
  mentions?: string[];
  /** 可选：向 DSH 群聊派单时的角色（用于自动路由到对应群成员） */
  role?: 'executor' | 'verifier' | 'coordinator' | 'leader';
  resumeConversationId?: string;
}

export interface CodingAgentAdapter {
  readonly id: string;
  readonly displayName: string;
  isAvailable(leader?: StartTaskInput["leader"]): Promise<boolean>;
  startTask(input: StartTaskInput, onEvent: (ev: AgentTaskEvent) => void): Promise<void>;
  respondApproval(taskId: string, approvalId: string, approved: boolean): Promise<void>;
  cancelTask(taskId: string): Promise<void>;
  disposeAll(): Promise<void>;
  isTaskAlive?(taskId: string): Promise<TaskAliveState>;
  isGroupBusy?(group?: string): Promise<GroupBusyState>;
}
