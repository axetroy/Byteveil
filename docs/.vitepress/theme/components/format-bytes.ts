/**
 * 字节数的易读单位：`512 B` / `87.2 KB` / `1.4 MB`。
 *
 * 保留一位小数是为了观察体积变化（产物普遍在几十 KB 量级，整数会把差异抹平）。
 */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}
