export const GENERATED_MIRROR_DIRS = [
  'Agent共享/活动记录',
  'Agent共享/个人记忆',
  'Agent共享/项目',
  'Agent共享/Chat Archive',
  'Agent共享/Episodes',
  'Agent共享/Evidence',
] as const;

export const GENERATED_MIRROR_FILES = ['Agent共享/最近动态.md'] as const;

export function isGeneratedMirrorDir(path: string): boolean {
  const normalized = path.replace(/\/+$/, '');
  return GENERATED_MIRROR_DIRS.some(dir => normalized === dir || normalized.startsWith(`${dir}/`));
}

export function isGeneratedMirrorPath(path: string): boolean {
  return (GENERATED_MIRROR_FILES as readonly string[]).includes(path)
    || GENERATED_MIRROR_DIRS.some(dir => path.startsWith(`${dir}/`));
}

export function generatedMirrorSql(column = 'path'): string {
  if (!/^[a-zA-Z_][a-zA-Z0-9_.]*$/.test(column)) {
    throw new Error('Invalid SQL column identifier.');
  }
  const escape = (value: string) => `'${value.replace(/'/g, "''")}'`;
  const clauses = [
    ...GENERATED_MIRROR_FILES.map(file => `${column}=${escape(file)}`),
    ...GENERATED_MIRROR_DIRS.map(dir => `instr(${column}, ${escape(`${dir}/`)})=1`),
  ];
  return `(${clauses.join(' OR ')})`;
}
