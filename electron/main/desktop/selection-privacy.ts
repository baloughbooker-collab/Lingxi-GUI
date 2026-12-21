// 仅拦截明确硬凭据证据（私钥 / API Key / Bearer Token / 明确密码赋值）；普通文档中的“id/账号/密码规则”说明字眼绝不误杀。
const HARD_SECRET = /-----BEGIN [A-Z ]*PRIVATE KEY-----|sk-[A-Za-z0-9._-]{20,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|Bearer\s+[A-Za-z0-9._-]{16,}|(?:密码|password|passwd|pwd)\s*[:=：]\s*[A-Za-z0-9!@#$%^&*_.-]{6,}/i;

export function isPrivateSelection(text: string): boolean {
  const normalized = text.normalize('NFKC').replace(/\p{Cf}/gu, '');
  return HARD_SECRET.test(normalized);
}
