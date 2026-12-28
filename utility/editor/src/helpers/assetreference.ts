export type PathRewriteRule = {
  oldPath: string;
  newPath: string;
  isDirectory: boolean;
};

export function rewritePathString(value: string, rules: PathRewriteRule[]): string {
  for (const rule of rules) {
    if (rule.isDirectory) {
      if (value === rule.oldPath) {
        return rule.newPath;
      }
      if (value.startsWith(`${rule.oldPath}/`)) {
        return `${rule.newPath}${value.slice(rule.oldPath.length)}`;
      }
    } else if (value === rule.oldPath) {
      return rule.newPath;
    }
  }
  return value;
}
