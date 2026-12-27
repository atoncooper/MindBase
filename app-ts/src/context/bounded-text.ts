/** Keep both ends of long output and make the omission explicit. */
export function excerptWithTail(text: string, limit: number): string {
  if (text.length <= limit) return text;
  let head = Math.floor(limit * 0.7);
  let tailStart = text.length - (limit - head);
  if (head > 0 && /[\uD800-\uDBFF]/.test(text[head - 1])) head--;
  if (tailStart < text.length && /[\uDC00-\uDFFF]/.test(text[tailStart])) tailStart++;
  return `${text.slice(0, head)}\n…（中间内容已截断）…\n${text.slice(tailStart)}`;
}
