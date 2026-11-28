/**
 * 控制台账户密码策略（与 app-admin 后端 `ValidatePasswordPolicy` 一致）：
 * - 长度 10..72 字节（bcrypt 输入上限 72 bytes）；
 * - 至少覆盖 4 类字符（大写 / 小写 / 数字 / 符号）中的 3 类；
 * - 不能与用户名相同（忽略大小写）。
 *
 * 创建（直接设密码）、激活设置密码、重置密码共用同一策略；自助改密仍沿用
 * 旧 `>=8` 规则，不在本文件约束。
 */

export const PASSWORD_MIN_BYTES = 10;
export const PASSWORD_MAX_BYTES = 72;
export const PASSWORD_HINT =
  "10-72 字节，且包含大写字母、小写字母、数字、符号中的至少 3 类；不能与用户名相同";

/** UTF-8 字节长度（后端按字节校验 bcrypt 上限，中文 1 字 = 3 字节）。 */
export function utf8ByteLength(value: string): number {
  if (typeof TextEncoder !== "undefined") return new TextEncoder().encode(value).length;
  // 兜底（旧环境）：按 UTF-8 手工累加。
  let bytes = 0;
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 0x7f) bytes += 1;
    else if (code <= 0x7ff) bytes += 2;
    else if (code <= 0xffff) bytes += 3;
    else bytes += 4;
  }
  return bytes;
}

/** 统计密码覆盖的字符类别数（大写 / 小写 / 数字 / 符号）。 */
export function passwordClassCount(password: string): number {
  let count = 0;
  if (/[a-z]/.test(password)) count += 1;
  if (/[A-Z]/.test(password)) count += 1;
  if (/[0-9]/.test(password)) count += 1;
  if (/[^A-Za-z0-9]/.test(password)) count += 1;
  return count;
}

/** 返回策略错误文案；合规返回 null。 */
export function passwordPolicyError(password: string, username?: string): string | null {
  if (!password) return "请输入密码";
  const bytes = utf8ByteLength(password);
  if (bytes < PASSWORD_MIN_BYTES || bytes > PASSWORD_MAX_BYTES) {
    return `密码长度需为 ${PASSWORD_MIN_BYTES}-${PASSWORD_MAX_BYTES} 字节`;
  }
  if (username && password.trim().toLowerCase() === username.trim().toLowerCase()) {
    return "密码不能与用户名相同";
  }
  if (passwordClassCount(password) < 3) {
    return "密码需包含大写字母、小写字母、数字、符号中的至少 3 类";
  }
  return null;
}

/** 用户名可以是固定值，也可以是 getter（表单里随输入变化）。 */
export type PasswordPolicyUsername = string | (() => string | undefined) | undefined;

/** antd Form 校验器工厂：可传入用户名以校验「密码 != 用户名」。 */
export function passwordPolicyValidator(username?: PasswordPolicyUsername) {
  return (_: unknown, value: string | undefined): Promise<void> => {
    const name = typeof username === "function" ? username() : username;
    const error = passwordPolicyError(value ?? "", name);
    return error ? Promise.reject(new Error(error)) : Promise.resolve();
  };
}

/** 兼容旧调用：不带用户名的策略校验器。 */
export const passwordValidator = passwordPolicyValidator();
