/** 提取模型消息内容中的文本块（字符串内容与文本块数组共用同一口径）。 */
export function contentText(content: unknown, separator = ""): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block: any) => block?.type === "text")
    .map((block: any) => block.text)
    .join(separator);
}
